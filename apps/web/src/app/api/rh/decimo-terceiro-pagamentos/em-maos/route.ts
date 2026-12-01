// POST /api/rh/decimo-terceiro-pagamentos/em-maos { contaId, marcar }
// Marca que a pessoa recebe o 13º EM MÃOS: ela sai do Pix e do arquivo de folha.
// Não dá baixa — a entrega se registra na tela da conta, com o caixa de onde saiu.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { and, eq, isNull } from 'drizzle-orm';
import { db, schema } from '@concilia/db';
import { exigirPermApi } from '@/lib/exigir-perm';
import { filiaisDoFinanceiro } from '@/lib/eb/acesso-financeiro';
import { contasEmPix, loteAtivo, travarPagamentos } from '@/lib/rh/pagamento-decimo-travas';

export const dynamic = 'force-dynamic';

const Body = z.object({ contaId: z.string().uuid(), marcar: z.boolean() });

export async function POST(req: Request) {
  const { user, error } = await exigirPermApi('conta_pagar.marcar_pago');
  if (error) return error;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'pedido inválido' }, { status: 400 });
  const { contaId, marcar } = parsed.data;

  const cp = schema.contaPagar;
  const [conta] = await db.select({ filialId: cp.filialId, ref: cp.codigoReferencia }).from(cp).where(eq(cp.id, contaId)).limit(1);
  const m = /^d13e?:(\d+):([12]):.*:\d{11}$/.exec(conta?.ref ?? '');
  if (!conta || !m) return NextResponse.json({ error: 'conta de 13º não encontrada' }, { status: 404 });
  const filiais = await filiaisDoFinanceiro(user.id);
  if (!filiais.some((f) => f.id === conta.filialId)) return NextResponse.json({ error: 'sem acesso a esta empresa' }, { status: 403 });

  const falha = await db.transaction(async (tx): Promise<string | null> => {
    await travarPagamentos(conta.filialId, tx);
    if (!marcar) {
      await tx.delete(schema.pagamentoEmMaos).where(eq(schema.pagamentoEmMaos.contaPagarId, contaId));
      return null;
    }
    const [aberta] = await tx
      .select({ id: cp.id })
      .from(cp)
      .where(and(eq(cp.id, contaId), isNull(cp.dataPagamento), isNull(cp.dataDelete)))
      .limit(1);
    if (!aberta) return 'Esta conta já foi paga.';
    if ((await contasEmPix(conta.filialId, [contaId], tx)).size) return 'Já tem Pix desta pessoa esperando o banco.';
    const lote = await loteAtivo(conta.filialId, Number(m[1]), Number(m[2]), tx);
    if (lote?.abertos.has(contaId)) return 'Esta pessoa está no arquivo de folha. Descarte o arquivo antes.';
    await tx
      .insert(schema.pagamentoEmMaos)
      .values({ contaPagarId: contaId, filialId: conta.filialId, usuarioId: user.id, usuarioEmail: user.email ?? null })
      .onConflictDoNothing();
    return null;
  });
  if (falha) return NextResponse.json({ error: falha }, { status: 409 });
  return NextResponse.json({ ok: true });
}
