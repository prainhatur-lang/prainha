// PATCH  /api/financeiro/contas/[id] — altera uma conta a pagar MANUAL
// DELETE /api/financeiro/contas/[id] — exclui (soft delete) uma conta MANUAL
//
// Só origem='MANUAL': conta do Consumer o sync sobrescreveria (altera no PDV),
// a da folha é snapshot imutável (reabre a folha), a de NFe se gerencia pela
// nota de origem. O status (paga/parcial) NÃO se edita aqui — vem das baixas;
// mudar o valor recalcula se a conta está quitada.

import { NextResponse } from 'next/server';
import { ebLiberadaNoFinanceiro } from '@/lib/eb/acesso-financeiro';
import { z } from 'zod';
import { and, asc, eq, sql } from 'drizzle-orm';
import { contasEmMaos, contasEmPix } from '@/lib/rh/pagamento-decimo-travas';
import { estornarPagamentoDoPortador } from '@/lib/portador';
import { db, schema } from '@concilia/db';
import { exigirPermApi } from '@/lib/exigir-perm';
import { lerMotivo, registrarExclusao, resumoConta } from '@/lib/registro-exclusao';
import { garantirFornecedorNaFilial } from '@/lib/fornecedor-unico';
import { consumerParado } from '@/lib/consumer-contas';

export const dynamic = 'force-dynamic';

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const Body = z.object({
  descricao: z.string().trim().min(2).max(500),
  valor: z.number().positive(),
  dataVencimento: z.string().regex(YMD),
  dataLancamento: z.string().regex(YMD).optional(),
  fornecedorId: z.string().uuid().nullable().optional(),
  categoriaId: z.string().uuid().nullable().optional(),
  observacao: z.string().trim().max(1000).nullable().optional(),
  // Como se paga (dono 25/11/2026). Ausente = não mexe na forma da conta.
  formaPagamento: z.enum(['boleto', 'pix', 'qr']).optional(),
});

/** Conta de 13º da rotina do 13º (codigo d13:/d13e:) — não vem de folha fechada. */
function contaDecimoSemFolha(origem: string | null, codigoReferencia: string | null): boolean {
  return origem === 'FOLHA' && /^d13e?:/.test(codigoReferencia ?? '');
}

async function travaExcluirDecimo(contaId: string, filialId: string, paga: boolean): Promise<string | null> {
  if (paga) return 'conta com pagamento registrado: estorne o pagamento antes de excluir';
  const [baixa] = await db
    .select({ id: schema.contaPagarBaixa.id })
    .from(schema.contaPagarBaixa)
    .where(eq(schema.contaPagarBaixa.contaPagarId, contaId))
    .limit(1);
  if (baixa) return 'conta com pagamento registrado: estorne o pagamento antes de excluir';
  if ((await contasEmPix(filialId, [contaId])).size) return 'esta conta tem Pix esperando o banco: espere a resposta antes de excluir';
  if ((await contasEmMaos([contaId])).size) return 'esta conta está marcada pra pagar EM MÃOS: desfaça a marca em 13º → Pagamentos antes de excluir';
  const noLote = (await db.execute(sql`
    SELECT l.status FROM folha_arquivo_lote l, jsonb_array_elements(l.itens) e
     WHERE l.status IN ('GERADO','ENVIADO') AND e->>'contaId' = ${contaId} LIMIT 1
  `)) as unknown as Array<{ status: string }>;
  if (noLote.length) {
    return noLote[0]!.status === 'ENVIADO'
      ? 'esta conta está no arquivo de 13º ENVIADO ao Inter: não exclua, o banco vai pagar'
      : 'esta conta está num arquivo de 13º já gerado: descarte o arquivo em 13º → Pagamentos antes de excluir';
  }
  return null;
}

async function carregarContaManual(id: string, userId: string, paraExcluir = false) {
  const [conta] = await db
    .select({
      id: schema.contaPagar.id,
      filialId: schema.contaPagar.filialId,
      origem: schema.contaPagar.origem,
      dataPagamento: schema.contaPagar.dataPagamento,
      dataDelete: schema.contaPagar.dataDelete,
      codigoReferencia: schema.contaPagar.codigoReferencia,
    })
    .from(schema.contaPagar)
    .where(eq(schema.contaPagar.id, id))
    .limit(1);
  if (!conta || conta.dataDelete) {
    return { erro: NextResponse.json({ error: 'conta não encontrada' }, { status: 404 }) };
  }
  // Previsão do Consumer em casa que saiu do Consumer (29/10/2026): o sync não
  // volta mais, então a conta ainda em aberto pode ser excluída aqui (ex.: foi
  // paga por outro lançamento). Só excluir — alterar continua bloqueado.
  const consumerExcluivel =
    paraExcluir &&
    conta.origem === 'CONSUMER' &&
    !conta.dataPagamento &&
    (await consumerParado(conta.filialId));
  if (consumerExcluivel) {
    const [baixa] = await db
      .select({ id: schema.contaPagarBaixa.id })
      .from(schema.contaPagarBaixa)
      .where(eq(schema.contaPagarBaixa.contaPagarId, conta.id))
      .limit(1);
    if (baixa) {
      return {
        erro: NextResponse.json(
          { error: 'conta com pagamento registrado: estorne o pagamento antes de excluir' },
          { status: 409 },
        ),
      };
    }
  } else if (paraExcluir && contaDecimoSemFolha(conta.origem, conta.codigoReferencia)) {
    // 13º lançado pela rotina do 13º (dono 08/12/2026, "como excluir?"): não
    // nasce de folha fechada, então não há folha pra reabrir. Sem pagamento,
    // sem Pix esperando, sem arquivo do Inter e sem "em mãos", pode sair aqui
    // (ex.: quem saiu e recebeu o 13º dentro da rescisão).
    const trava = await travaExcluirDecimo(conta.id, conta.filialId, !!conta.dataPagamento);
    if (trava) return { erro: NextResponse.json({ error: trava }, { status: 409 }) };
  } else if (conta.origem !== 'MANUAL') {
    const motivo =
      conta.origem === 'CONSUMER'
        ? 'conta do PDV: altere no PDV da loja (o sync sobrescreveria)'
        : conta.origem === 'FOLHA'
          ? 'conta gerada pelo fechamento da folha: reabra a folha pra mexer'
          : 'conta nascida de nota fiscal: gerencie pela nota de origem';
    return { erro: NextResponse.json({ error: motivo }, { status: 400 }) };
  }
  const [acesso] = await db
    .select({ filialId: schema.usuarioFilial.filialId })
    .from(schema.usuarioFilial)
    .where(
      and(
        eq(schema.usuarioFilial.usuarioId, userId),
        eq(schema.usuarioFilial.filialId, conta.filialId),
      ),
    )
    .limit(1);
  if (!acesso && !(await ebLiberadaNoFinanceiro(userId, conta.filialId))) return { erro: NextResponse.json({ error: 'sem acesso à filial' }, { status: 403 }) };
  return { conta };
}

export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { user, error } = await exigirPermApi('conta_pagar.update');
  if (error) return error;
  const { id } = await ctx.params;

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'body invalido', details: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const b = parsed.data;

  const r = await carregarContaManual(id, user.id);
  if (r.erro) return r.erro;
  const conta = r.conta!;

  if (b.categoriaId) {
    const [cat] = await db
      .select({ id: schema.categoriaConta.id })
      .from(schema.categoriaConta)
      .where(
        and(eq(schema.categoriaConta.id, b.categoriaId), eq(schema.categoriaConta.filialId, conta.filialId)),
      )
      .limit(1);
    if (!cat) return NextResponse.json({ error: 'categoria não é da filial' }, { status: 400 });
  }
  let fornecedorId = b.fornecedorId ?? null;
  if (b.fornecedorId) {
    const [forn] = await db
      .select({ id: schema.fornecedor.id })
      .from(schema.fornecedor)
      .where(and(eq(schema.fornecedor.id, b.fornecedorId), eq(schema.fornecedor.filialId, conta.filialId)))
      .limit(1);
    if (!forn) {
      // Cadastro único: fornecedor de outra casa da organização → cria/acha a
      // linha desta casa e lança nela (sem pôr na lista de compras).
      try {
        fornecedorId = await garantirFornecedorNaFilial(b.fornecedorId, conta.filialId, db, { ativarCompras: false });
      } catch {
        return NextResponse.json({ error: 'fornecedor não é da filial' }, { status: 400 });
      }
    }
  }

  // Pix só sai na chave do cadastro: sem fornecedor ou sem chave, não marca Pix.
  if (b.formaPagamento === 'pix') {
    if (!fornecedorId) {
      return NextResponse.json({ error: 'Pix: escolha o fornecedor — a chave Pix fica no cadastro dele.' }, { status: 400 });
    }
    const [fp] = await db
      .select({ chavePix: schema.fornecedor.chavePix })
      .from(schema.fornecedor)
      .where(eq(schema.fornecedor.id, fornecedorId))
      .limit(1);
    if (!fp?.chavePix?.trim()) {
      return NextResponse.json(
        { error: 'Pix: o fornecedor não tem chave Pix no cadastro. Informe a chave que ele passou e salve de novo.' },
        { status: 400 },
      );
    }
  }

  // Valor não pode ficar menor que o já pago (senão o histórico vira mentira)
  const baixas = await db
    .select({
      data: schema.contaPagarBaixa.data,
      valor: schema.contaPagarBaixa.valor,
      juros: schema.contaPagarBaixa.juros,
    })
    .from(schema.contaPagarBaixa)
    .where(eq(schema.contaPagarBaixa.contaPagarId, id))
    .orderBy(asc(schema.contaPagarBaixa.data));
  const pago = baixas.reduce((s, x) => s + Number(x.valor), 0);
  const jurosPagos = baixas.reduce((s, x) => s + Number(x.juros ?? 0), 0);
  if (b.valor < pago - 0.005) {
    return NextResponse.json(
      { error: `valor menor que o principal já pago (R$ ${pago.toFixed(2)}) — estorne baixas antes` },
      { status: 400 },
    );
  }
  const quitada = pago >= b.valor - 0.005 && baixas.length > 0;

  await db
    .update(schema.contaPagar)
    .set({
      descricao: b.descricao,
      valor: b.valor.toFixed(2),
      dataVencimento: b.dataVencimento,
      competencia: b.dataVencimento.slice(0, 7),
      fornecedorId,
      categoriaId: b.categoriaId ?? null,
      observacao: b.observacao ?? null,
      ...(b.formaPagamento ? { formaPagamento: b.formaPagamento } : {}),
      ...(b.dataLancamento
        ? { dataCadastro: new Date(`${b.dataLancamento}T12:00:00-03:00`) }
        : {}),
      valorPago: pago + jurosPagos > 0 ? (pago + jurosPagos).toFixed(2) : null,
      jurosMulta: jurosPagos > 0 ? jurosPagos.toFixed(2) : null,
      dataPagamento: quitada ? baixas[baixas.length - 1]!.data : null,
    })
    .where(eq(schema.contaPagar.id, id));

  return NextResponse.json({ ok: true });
}

export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { user, error } = await exigirPermApi('conta_pagar.delete');
  if (error) return error;
  const { id } = await ctx.params;

  const r = await carregarContaManual(id, user.id, true);
  if (r.erro) return r.erro;

  // Borderô da folha (22/10/2026): conta que está num borderô não sai sozinha,
  // e a conta do intermediário só sai pelo "Desfazer borderô" da folha.
  const [bord] = await db
    .select({ borderoId: schema.contaPagar.borderoId, origem: schema.contaPagar.origem })
    .from(schema.contaPagar)
    .where(eq(schema.contaPagar.id, id))
    .limit(1);
  if (bord?.borderoId || bord?.origem === 'BORDERO') {
    return NextResponse.json(
      {
        error:
          'Esta conta faz parte de um borderô da folha. Desfaça o borderô na tela da folha (enquanto o Pix do intermediário não foi baixado) antes de excluir.',
      },
      { status: 409 },
    );
  }

  // Registro de quem excluiu (20/10/2026) — antes de apagar; se falhar, não apaga.
  const motivo = await lerMotivo(req);
  const [linha] = await db
    .select({ conta: schema.contaPagar, fornecedor: schema.fornecedor.nome })
    .from(schema.contaPagar)
    .leftJoin(schema.fornecedor, eq(schema.fornecedor.id, schema.contaPagar.fornecedorId))
    .where(eq(schema.contaPagar.id, id))
    .limit(1);
  try {
    await registrarExclusao({
      tabela: 'conta_pagar',
      registroId: id,
      filialId: linha?.conta.filialId ?? null,
      usuarioId: user.id,
      motivo,
      resumo: linha
        ? resumoConta(linha.fornecedor ?? linha.conta.descricao, linha.conta.dataVencimento, linha.conta.valor)
        : null,
      dados: linha?.conta ?? null,
    });
  } catch (e) {
    return NextResponse.json(
      { error: `não consegui registrar a exclusão, nada foi apagado (${(e as Error).message})` },
      { status: 500 },
    );
  }

  // Soft delete — a linha (e o histórico de baixas) fica pra auditoria,
  // mas some das listas, dos totais e do DRE.
  await db
    .update(schema.contaPagar)
    .set({ dataDelete: new Date() })
    .where(eq(schema.contaPagar.id, id));

  // Conta paga em dinheiro de um portador (25/11/2026): excluída a conta, a
  // saída sai do saldo dele — senão o cofre fica devendo um pagamento que sumiu.
  if (linha?.conta.filialId) {
    const baixasDaConta = await db
      .select({ id: schema.contaPagarBaixa.id })
      .from(schema.contaPagarBaixa)
      .where(eq(schema.contaPagarBaixa.contaPagarId, id));
    for (const bx of baixasDaConta) await estornarPagamentoDoPortador(linha.conta.filialId, bx.id, user.id);
  }

  return NextResponse.json({ ok: true });
}
