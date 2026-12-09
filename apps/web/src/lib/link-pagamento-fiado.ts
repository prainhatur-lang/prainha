// Link de pagamento do FIADO — dono 09/12/2026: "quando a nota não for paga,
// estiver no fiado, mudar a cor para vermelho e uma opção de enviar um link
// para pagamento ... a gente pode enviar um link para a empresa pagar".
//
// - Pedido que foi pro fiado (pedido.codigo_cliente_fiado_externo) e cujo
//   cliente ainda deve (cliente.saldo_atual_conta_corrente > 0) = NÃO PAGO.
//   Link desse pedido já pago também tira o vermelho (a baixa pode estar na
//   fila da loja).
// - O link é o mesmo /cobranca/<token> do cartão, com Pix (aceita_pix).
// - Pago (Pix ou cartão), a baixa entra SOZINHA no fiado: fiado_lancamento
//   tipo 'pagamento', que o vendas-local aplica na conta corrente da loja.

import { db, schema } from '@concilia/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { situacaoLinkPagamento, type SituacaoLink } from '@/lib/link-pagamento';

/** FORMASPAGAMENTO do PDV usadas na baixa automática. */
export const FORMA_FIADO_PIX = 21; // Pix Online
export const FORMA_FIADO_CARTAO = 15; // Cielo Online

export type FiadoDoPedido = {
  clienteCodigo: number;
  clienteNome: string | null;
  /** Saldo devedor do cliente hoje (todas as contas dele, não só este pedido). */
  saldoCliente: number;
  /** Ainda não pago: cliente deve e nenhum link deste pedido foi pago. */
  emAberto: boolean;
  link: { id: string; situacao: SituacaoLink; token: string; valor: number } | null;
};

const chave = (filialId: string, codigo: number | string) => `${filialId}:${Number(codigo)}`;

/**
 * Fiado de uma lista de pedidos (filial + pedido.codigo_externo). Devolve só
 * os que foram pro fiado; chave `${filialId}:${codigoExterno}`.
 */
export async function fiadoDosPedidos(
  pedidos: Array<{ filialId: string; codigoExterno: number | string }>,
): Promise<Map<string, FiadoDoPedido>> {
  const out = new Map<string, FiadoDoPedido>();
  const lista = pedidos.filter((p) => p.filialId && Number.isFinite(Number(p.codigoExterno)));
  if (!lista.length) return out;
  const filiais = [...new Set(lista.map((p) => p.filialId))];
  const codigos = [...new Set(lista.map((p) => Number(p.codigoExterno)))];

  const rows = (await db.execute(sql`
    SELECT p.filial_id::text AS filial_id, p.codigo_externo, p.codigo_cliente_fiado_externo AS cli,
           c.nome AS cliente_nome, COALESCE(c.saldo_atual_conta_corrente, 0)::text AS saldo
      FROM pedido p
      LEFT JOIN cliente c ON c.filial_id = p.filial_id AND c.codigo_externo = p.codigo_cliente_fiado_externo
     WHERE p.filial_id::text = ANY(${`{${filiais.join(',')}}`}::text[])
       AND p.codigo_externo = ANY(${`{${codigos.join(',')}}`}::int[])
       AND p.codigo_cliente_fiado_externo IS NOT NULL
  `)) as unknown as Array<{ filial_id: string; codigo_externo: number; cli: number; cliente_nome: string | null; saldo: string }>;
  if (!rows.length) return out;

  const links = (await db.execute(sql`
    SELECT DISTINCT ON (filial_id, pedido_codigo_externo)
           id::text, filial_id::text AS filial_id, pedido_codigo_externo, token, status, expira_em, tentativas,
           valor::text AS valor
      FROM link_pagamento
     WHERE filial_id::text = ANY(${`{${filiais.join(',')}}`}::text[])
       AND pedido_codigo_externo = ANY(${`{${codigos.join(',')}}`}::int[])
       AND status <> 'cancelado'
     ORDER BY filial_id, pedido_codigo_externo, (status = 'pago') DESC, criado_em DESC
  `)) as unknown as Array<{
    id: string; filial_id: string; pedido_codigo_externo: number; token: string; status: string;
    expira_em: string | Date; tentativas: number; valor: string;
  }>;
  const linkPor = new Map(links.map((l) => [chave(l.filial_id, l.pedido_codigo_externo), l]));

  for (const r of rows) {
    const k = chave(r.filial_id, r.codigo_externo);
    const l = linkPor.get(k);
    const situacao = l
      ? situacaoLinkPagamento({ status: l.status, expiraEm: new Date(l.expira_em), tentativas: Number(l.tentativas) })
      : null;
    const saldo = Number(r.saldo) || 0;
    out.set(k, {
      clienteCodigo: Number(r.cli),
      clienteNome: r.cliente_nome,
      saldoCliente: saldo,
      emAberto: saldo > 0.005 && situacao !== 'pago',
      link: l && situacao ? { id: l.id, situacao, token: l.token, valor: Number(l.valor) } : null,
    });
  }
  return out;
}

/**
 * Link pago → baixa no fiado. Idempotente: trava o link e só insere se ainda
 * não tem fiado_lancamento_id. Devolve o id da baixa (ou null se o link não é
 * de fiado).
 */
export async function baixarFiadoDoLink(linkId: string, forma: 'pix' | 'cartao'): Promise<string | null> {
  return db.transaction(async (tx) => {
    const r = (await tx.execute(sql`
      SELECT id, filial_id, pedido_codigo_externo, cliente_codigo_externo, cliente_nome, valor::text AS valor,
             numero, fiado_lancamento_id, status
        FROM link_pagamento WHERE id = ${linkId} FOR UPDATE
    `)) as unknown as Array<{
      id: string; filial_id: string; pedido_codigo_externo: number | null; cliente_codigo_externo: number | null;
      cliente_nome: string | null; valor: string; numero: number; fiado_lancamento_id: string | null; status: string;
    }>;
    const l = r[0];
    if (!l || l.status !== 'pago' || l.cliente_codigo_externo == null) return null;
    if (l.fiado_lancamento_id) return l.fiado_lancamento_id;

    const formaCodigo = forma === 'pix' ? FORMA_FIADO_PIX : FORMA_FIADO_CARTAO;
    const [f] = await tx
      .select({ descricao: schema.formaPagamentoConsumer.descricao })
      .from(schema.formaPagamentoConsumer)
      .where(eq(schema.formaPagamentoConsumer.codigo, formaCodigo))
      .limit(1);
    const formaNome = f?.descricao ?? (forma === 'pix' ? 'PIX ONLINE' : 'CIELO ONLINE');
    const obs = [
      `Pago pelo link de pagamento LP${l.numero}`,
      l.pedido_codigo_externo != null ? `pedido ${l.pedido_codigo_externo}` : null,
      forma === 'pix' ? 'Pix' : 'cartão',
    ]
      .filter(Boolean)
      .join(' · ')
      .slice(0, 200);
    const [novo] = await tx
      .insert(schema.fiadoLancamento)
      .values({
        filialId: l.filial_id,
        clienteCodigoExterno: l.cliente_codigo_externo,
        clienteNome: l.cliente_nome,
        tipo: 'pagamento',
        valor: Number(l.valor).toFixed(2),
        formaCodigo,
        formaNome,
        condicao: 'avista',
        criadoPor: 'link de pagamento',
        observacao: obs,
      })
      .returning({ id: schema.fiadoLancamento.id });
    await tx
      .update(schema.linkPagamento)
      .set({ fiadoLancamentoId: novo.id })
      .where(and(eq(schema.linkPagamento.id, l.id), isNull(schema.linkPagamento.fiadoLancamentoId)));
    return novo.id;
  });
}

/**
 * Confere na operadora o Pix gerado neste link. Pago → link 'pago' + baixa no
 * fiado. Vale também para link vencido: o cliente pode ter pago o QR depois
 * do prazo, e o dinheiro entrou. Devolve true se o link está pago.
 */
export async function confirmarPixDoLink(linkId: string): Promise<boolean> {
  const [l] = await db
    .select({
      id: schema.linkPagamento.id,
      filialId: schema.linkPagamento.filialId,
      status: schema.linkPagamento.status,
      numero: schema.linkPagamento.numero,
      pixPaymentId: schema.linkPagamento.pixPaymentId,
      fiadoLancamentoId: schema.linkPagamento.fiadoLancamentoId,
    })
    .from(schema.linkPagamento)
    .where(eq(schema.linkPagamento.id, linkId))
    .limit(1);
  if (!l) return false;
  if (l.status === 'pago') {
    if (!l.fiadoLancamentoId) await baixarFiadoDoLink(l.id, 'pix').catch(() => null);
    return true;
  }
  if (!l.pixPaymentId) return false;
  const { queryPayment } = await import('@/lib/pagamento-online');
  const q = await queryPayment(l.pixPaymentId, l.filialId);
  if (q.status !== 'pago') return false;

  const [marcado] = await db
    .update(schema.linkPagamento)
    .set({ status: 'pago', pagoEm: new Date(), paymentId: l.pixPaymentId, tipoPagamento: 'Pix', erro: null })
    .where(and(eq(schema.linkPagamento.id, l.id), eq(schema.linkPagamento.status, 'aberto')))
    .returning({ id: schema.linkPagamento.id });
  if (!marcado) {
    // Pix pago com o link fora de 'aberto' (cartão em andamento/conferência,
    // cancelado): não baixa sozinho — fica o erro pra casa conferir.
    await db
      .update(schema.linkPagamento)
      .set({ erro: `Pix ${l.pixPaymentId} PAGO com o link em '${l.status}' — conferir (possível pagamento em dobro)` })
      .where(eq(schema.linkPagamento.id, l.id));
    console.error('Link de pagamento', l.numero, '— Pix pago com o link em', l.status);
    return false;
  }
  await baixarFiadoDoLink(l.id, 'pix');
  return true;
}

/** Cron: Pix gerados nos links do fiado ainda sem pagamento (últimos 4 dias). */
export async function conferirPixLinksFiadoAbertos(limite = 20): Promise<{ conferidos: number; pagos: number; erros: string[] }> {
  const abertos = await db
    .select({ id: schema.linkPagamento.id })
    .from(schema.linkPagamento)
    .where(
      and(
        eq(schema.linkPagamento.status, 'aberto'),
        sql`${schema.linkPagamento.pixPaymentId} IS NOT NULL`,
        sql`${schema.linkPagamento.criadoEm} > now() - interval '4 days'`,
      ),
    )
    .limit(limite);
  let pagos = 0;
  const erros: string[] = [];
  for (const a of abertos) {
    try {
      if (await confirmarPixDoLink(a.id)) pagos++;
    } catch (e) {
      erros.push(e instanceof Error ? e.message : String(e));
    }
  }
  // Pago sem baixa (falha no meio): tenta de novo.
  const semBaixa = await db
    .select({ id: schema.linkPagamento.id, tipo: schema.linkPagamento.tipoPagamento })
    .from(schema.linkPagamento)
    .where(
      and(
        eq(schema.linkPagamento.status, 'pago'),
        sql`${schema.linkPagamento.clienteCodigoExterno} IS NOT NULL`,
        isNull(schema.linkPagamento.fiadoLancamentoId),
      ),
    )
    .limit(limite);
  for (const s of semBaixa) {
    try {
      await baixarFiadoDoLink(s.id, s.tipo === 'Pix' ? 'pix' : 'cartao');
    } catch (e) {
      erros.push(e instanceof Error ? e.message : String(e));
    }
  }
  return { conferidos: abertos.length, pagos, erros };
}
