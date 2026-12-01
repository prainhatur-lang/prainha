// POST /api/rh/decimo-terceiro-pagamentos/confirmar-lote
// Validação do dono (30/11/2026: "tem que ter a minha validação" / "Sim, faz o
// botão"): o lote de folha do Inter saiu do banco, então as pessoas do arquivo
// ganham a baixa. O banco paga todos num débito só ("FOLHA DE PAGAMENTO"), sem
// nome — por isso a baixa é de uma vez, e só com a prova do extrato:
//   - o débito de folha tem que estar no extrato da empresa, naquele dia;
//   - o valor do débito tem que ser igual ao total em aberto de quem vai no arquivo.
// Sem isso recusa. Não faz Pix, não envia nada ao banco: só registra o que o
// extrato já mostra. Cada baixa pode ser estornada na tela da conta, como qualquer outra.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db, schema } from '@concilia/db';
import { exigirPermApi } from '@/lib/exigir-perm';
import { filiaisDoFinanceiro } from '@/lib/eb/acesso-financeiro';
import { recalcularAgregado } from '@/lib/conta-pagar-baixa';
import { PAGADOR_FOLHA } from '@/lib/rh/arquivo-pagamento-folha';
import { contasEmPix, travarPagamentos } from '@/lib/rh/pagamento-decimo-travas';
import { relatorioPagamentoDecimo } from '@/lib/rh/decimo-terceiro-pagamentos';

export const dynamic = 'force-dynamic';

const Body = z.object({
  ano: z.number().int().min(2026),
  parcela: z.union([z.literal(1), z.literal(2)]),
  empresa: z.enum(['EB', 'PRAINHA']),
  /** dia do débito de folha no extrato */
  data: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

const r2 = (n: number) => Math.round(n * 100) / 100;
const reais = (n: number) => n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export async function POST(req: Request) {
  const { user, error } = await exigirPermApi('conta_pagar.marcar_pago');
  if (error) return error;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'pedido inválido' }, { status: 400 });
  const { ano, parcela, empresa, data } = parsed.data;

  // Só enxerga (e baixa) as contas das casas do usuário — a empresa que paga entre elas.
  // Casas do usuário e, só pro Admin, a E.B. e a Lelis (ficam fora de usuario_filial).
  const filiais = await filiaisDoFinanceiro(user.id);
  const r = await relatorioPagamentoDecimo(ano, parcela, filiais.map((f) => f.id));
  const e = r.empresas.find((x) => x.empresaFolha === empresa);
  if (!e) return NextResponse.json({ error: 'sem acesso à empresa que paga, ou sem 13º lançado nela' }, { status: 403 });

  // Com arquivo registrado, só quem está NELE; sem registro, quem vai no arquivo e está em aberto (como era).
  const lote = e.lote;
  const noLote = e.pessoas.filter((p) => (lote ? lote.abertos.has(p.id) : p.caminho === 'arquivo') && !p.pagoEm && !p.emPix && !p.emMaos);
  if (noLote.length === 0) return NextResponse.json({ error: 'ninguém do arquivo está em aberto — o lote já foi validado' }, { status: 409 });
  const parcial = noLote.filter((p) => p.baixas.length > 0);
  if (parcial.length > 0) {
    return NextResponse.json(
      { error: `já tem pagamento parcial em: ${parcial.map((p) => p.favorecido).join(', ')}. Acerte essas contas antes de validar o lote.` },
      { status: 409 },
    );
  }
  const total = r2(noLote.reduce((t, p) => t + p.valor, 0));
  if (lote && lote.itens.some((i) => noLote.some((p) => p.id === i.contaId && r2(p.valor) !== r2(i.valor)))) {
    return NextResponse.json({ error: 'o valor de uma conta mudou depois que o arquivo foi gerado. Confira antes de validar.' }, { status: 409 });
  }
  const debito = e.debitosFolha.find((d) => d.data === data && d.bateComLote);
  if (!debito) {
    return NextResponse.json(
      {
        error: `não achei no extrato da ${PAGADOR_FOLHA[empresa].curto} um débito de folha em ${data.split('-').reverse().join('/')} de R$ ${reais(total)} (o total do arquivo${lote ? ' registrado' : ' em aberto'}). Sem o débito no extrato não dou baixa.`,
      },
      { status: 409 },
    );
  }

  const obs = `Lote de folha do Inter (13º ${parcela}ª parcela ${ano}) — débito de ${data.split('-').reverse().join('/')} R$ ${reais(debito.valor)} no extrato da ${PAGADOR_FOLHA[empresa].curto}, ${noLote.length} pessoas; validado por ${user.email ?? user.id}`;
  let baixadas = 0;
  try {
   await db.transaction(async (tx) => {
    await travarPagamentos(e.filialId, tx);
    if ((await contasEmPix(e.filialId, noLote.map((p) => p.id), tx)).size) throw new Error('alguém do arquivo entrou num Pix enquanto validava — atualize a tela e confira');
    if (lote) {
      const [l] = await tx
        .update(schema.folhaArquivoLote)
        .set({ status: 'PAGO', atualizadoEm: new Date(), atualizadoPor: user.email ?? user.id })
        .where(and(eq(schema.folhaArquivoLote.id, lote.id), inArray(schema.folhaArquivoLote.status, ['GERADO', 'ENVIADO'])))
        .returning({ id: schema.folhaArquivoLote.id });
      if (!l) throw new Error('o arquivo mudou enquanto validava — atualize a tela e confira');
    }
    for (const p of noLote) {
      // De novo dentro da transação: só a conta que continua em aberto (dois cliques não pagam duas vezes).
      const [aberta] = await tx
        .select({ id: schema.contaPagar.id })
        .from(schema.contaPagar)
        .where(and(eq(schema.contaPagar.id, p.id), isNull(schema.contaPagar.dataPagamento), isNull(schema.contaPagar.dataDelete)))
        .for('update')
        .limit(1);
      if (!aberta) throw new Error(`a conta de ${p.favorecido} mudou enquanto validava — atualize a tela e confira`);
      const [ja] = await tx
        .select({ id: schema.contaPagarBaixa.id })
        .from(schema.contaPagarBaixa)
        .where(eq(schema.contaPagarBaixa.contaPagarId, p.id))
        .limit(1);
      if (ja) throw new Error(`a conta de ${p.favorecido} recebeu uma baixa enquanto validava — atualize a tela e confira`);
      await tx.insert(schema.contaPagarBaixa).values({
        filialId: p.filialId,
        contaPagarId: p.id,
        data,
        valor: p.valor.toFixed(2),
        observacao: obs,
        criadoPor: user.id,
      });
      await recalcularAgregado(p.id, p.valor, tx);
      baixadas++;
    }
   });
  } catch (err) {
    // a transação desfaz tudo: ou o lote inteiro ganha baixa, ou ninguém
    return NextResponse.json({ error: (err as Error).message }, { status: 409 });
  }
  return NextResponse.json({ ok: true, baixadas, total });
}
