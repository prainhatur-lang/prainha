// Link de pagamento de um pedido que foi pro FIADO — dono 09/12/2026 ("uma
// opção de enviar um link para pagamento ... a gente pode enviar um link para
// a empresa pagar").
//
// POST { filialId, pedidoCodigoExterno, valor? }
//   → devolve o link aberto deste pedido (se já tem) ou cria um novo, com Pix
//     e cartão. Valor padrão: o total do pedido, limitado ao que o cliente
//     ainda deve. Pago, a baixa entra sozinha no fiado (lib/link-pagamento-fiado).
//
// Mesmas permissões do link de pagamento avulso.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { and, desc, eq, sql } from 'drizzle-orm';
import { db, schema } from '@concilia/db';
import { exigirAlgumaPermApi } from '@/lib/exigir-perm';
import { ebLiberadaNoFinanceiro } from '@/lib/eb/acesso-financeiro';
import { LINK_PG_VALIDADE_PADRAO_H, novoTokenLinkPagamento, situacaoLinkPagamento } from '@/lib/link-pagamento';

export const dynamic = 'force-dynamic';

const PERMS = ['conta_receber.create', 'reserva.update', 'orcamento.update'];
const BASE_URL =
  (process.env.NEXT_PUBLIC_APP_URL || '').trim().replace(/\\n/g, '').replace(/\/+$/, '') ||
  'https://app.prainhabar.com';

const Body = z.object({
  filialId: z.string().uuid(),
  pedidoCodigoExterno: z.coerce.number().int().positive(),
  valor: z.coerce.number().positive().max(500_000).optional(),
});

async function temAcesso(userId: string, filialId: string): Promise<boolean> {
  const [acesso] = await db
    .select({ filialId: schema.usuarioFilial.filialId })
    .from(schema.usuarioFilial)
    .where(and(eq(schema.usuarioFilial.usuarioId, userId), eq(schema.usuarioFilial.filialId, filialId)))
    .limit(1);
  return !!acesso || (await ebLiberadaNoFinanceiro(userId, filialId));
}

function soDigitos(s: string | null | undefined): string {
  return String(s ?? '').replace(/\D/g, '');
}

export async function POST(req: Request) {
  const { user, error } = await exigirAlgumaPermApi(PERMS);
  if (error) return error;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'dados inválidos' }, { status: 400 });
  const { filialId, pedidoCodigoExterno } = parsed.data;
  if (!(await temAcesso(user.id, filialId)))
    return NextResponse.json({ error: 'sem acesso à filial' }, { status: 403 });

  const [p] = await db
    .select({
      numero: schema.pedido.numero,
      valorTotal: schema.pedido.valorTotal,
      cli: schema.pedido.codigoClienteFiadoExterno,
      dataFechamento: schema.pedido.dataFechamento,
    })
    .from(schema.pedido)
    .where(and(eq(schema.pedido.filialId, filialId), eq(schema.pedido.codigoExterno, pedidoCodigoExterno)))
    .limit(1);
  if (!p) return NextResponse.json({ error: 'pedido não encontrado' }, { status: 404 });
  if (p.cli == null) return NextResponse.json({ error: 'este pedido não foi pro fiado' }, { status: 400 });

  const [c] = await db
    .select({
      nome: schema.cliente.nome,
      telefone: schema.cliente.telefone,
      celular: schema.cliente.celular,
      saldo: schema.cliente.saldoAtualContaCorrente,
    })
    .from(schema.cliente)
    .where(and(eq(schema.cliente.filialId, filialId), eq(schema.cliente.codigoExterno, p.cli)))
    .limit(1);

  const [f] = await db
    .select({ nome: schema.filial.nome })
    .from(schema.filial)
    .where(eq(schema.filial.id, filialId))
    .limit(1);

  // Link deste pedido que ainda serve: o aberto mais novo. Pago = já quitado.
  const existentes = await db
    .select()
    .from(schema.linkPagamento)
    .where(
      and(
        eq(schema.linkPagamento.filialId, filialId),
        eq(schema.linkPagamento.pedidoCodigoExterno, pedidoCodigoExterno),
        sql`${schema.linkPagamento.status} <> 'cancelado'`,
      ),
    )
    .orderBy(desc(schema.linkPagamento.criadoEm));
  const pago = existentes.find((l) => situacaoLinkPagamento(l) === 'pago');
  if (pago)
    return NextResponse.json(
      { error: `este pedido já foi pago pelo link LP${pago.numero}`, url: `${BASE_URL}/cobranca/${pago.token}` },
      { status: 409 },
    );
  const emConferencia = existentes.find((l) => ['processando', 'verificar'].includes(situacaoLinkPagamento(l)));
  if (emConferencia)
    return NextResponse.json(
      { error: `o link LP${emConferencia.numero} tem um pagamento em conferência — confira antes de mandar outro` },
      { status: 409 },
    );

  const totalPedido = Number(p.valorTotal ?? 0);
  const saldo = Number(c?.saldo ?? 0);
  const padrao = saldo > 0.005 && saldo < totalPedido ? saldo : totalPedido;
  const valor = Math.round((parsed.data.valor ?? padrao) * 100) / 100;
  if (!(valor >= 1)) return NextResponse.json({ error: 'valor inválido' }, { status: 400 });

  const aberto = existentes.find((l) => situacaoLinkPagamento(l) === 'aberto');
  if (aberto && Math.abs(Number(aberto.valor) - valor) < 0.005) {
    return NextResponse.json({ ok: true, reaproveitado: true, ...resposta(aberto, c) });
  }
  // Valor mudou: o aberto antigo sai, pra não haver dois links do mesmo pedido.
  if (aberto) {
    await db
      .update(schema.linkPagamento)
      .set({ status: 'cancelado', canceladoEm: new Date(), canceladoPor: `${user.email ?? user.id} (novo valor)` })
      .where(and(eq(schema.linkPagamento.id, aberto.id), eq(schema.linkPagamento.status, 'aberto')));
  }

  const descricao = `Conta ${p.numero ? `nº ${p.numero}` : `pedido ${pedidoCodigoExterno}`}${f?.nome ? ` — ${f.nome}` : ''}`;
  const [novo] = await db
    .insert(schema.linkPagamento)
    .values({
      filialId,
      token: novoTokenLinkPagamento(),
      descricao: descricao.slice(0, 300),
      clienteNome: c?.nome?.slice(0, 160) ?? null,
      clienteTelefone: (c?.celular || c?.telefone || null)?.slice(0, 30) ?? null,
      valor: valor.toFixed(2),
      expiraEm: new Date(Date.now() + LINK_PG_VALIDADE_PADRAO_H * 3600_000),
      criadoPor: user.email ?? user.id,
      pedidoCodigoExterno,
      clienteCodigoExterno: p.cli,
      aceitaPix: true,
    })
    .returning();
  return NextResponse.json({ ok: true, reaproveitado: false, ...resposta(novo, c) });
}

function resposta(
  l: typeof schema.linkPagamento.$inferSelect,
  c: { celular: string | null; telefone: string | null } | undefined,
) {
  const fone = soDigitos(l.clienteTelefone || c?.celular || c?.telefone);
  return {
    id: l.id,
    numero: l.numero,
    url: `${BASE_URL}/cobranca/${l.token}`,
    valor: Number(l.valor),
    descricao: l.descricao,
    clienteNome: l.clienteNome,
    // wa.me precisa do 55 + DDD; telefone fixo também vai (o WhatsApp avisa se não tiver)
    whatsapp: fone.length >= 10 ? (fone.startsWith('55') && fone.length >= 12 ? fone : `55${fone}`) : null,
    expiraEm: l.expiraEm.toISOString(),
  };
}
