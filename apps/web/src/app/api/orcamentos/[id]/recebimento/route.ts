// Recebimento lançado à mão no orçamento de evento (dono 03/12/2026: "a moça
// pagou 3000 em dinheiro, como ajustar no sistema?"). A entrada por Pix e o link
// de cartão dão baixa sozinhos; o que entra por fora (dinheiro em espécie, Pix
// ou transferência direto na conta) é lançado aqui e abate do "Falta receber".
//  POST   — { valor, forma?, recebidoEm?, comQuem?, observacao? } → lança.
//  DELETE — { recebimentoId, motivo } → marca excluído (não apaga), com motivo.
// As duas devolvem os recebimentos atualizados do orçamento.

import { NextResponse } from 'next/server';
import { db, schema } from '@concilia/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { exigirPermApi } from '@/lib/exigir-perm';
import { filiaisDoUsuario } from '@/lib/filiais';
import { hojeBr } from '@/lib/datas';
import { brl } from '@/lib/format';
import { recebimentosDoOrcamento, registrarCartaoNoOrcamento } from '@/lib/orcamentos-server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const FORMAS = new Set(['dinheiro', 'pix', 'transferencia']);

const txt = (v: unknown, max: number) =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;

async function carregarOrcamento(userId: string, id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [o] = await db
    .select()
    .from(schema.orcamentoEvento)
    .where(eq(schema.orcamentoEvento.id, id))
    .limit(1);
  if (!o) return null;
  const filiais = await filiaisDoUsuario(userId);
  if (!filiais.some((f) => f.id === o.filialId)) return null;
  return o;
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { user, error } = await exigirPermApi('orcamento.update');
  if (error) return error;
  const { id } = await params;
  const o = await carregarOrcamento(user.id, id);
  if (!o) return NextResponse.json({ error: 'orçamento não encontrado' }, { status: 404 });

  const b = await request.json().catch(() => null);
  const valor = typeof b?.valor === 'number' && Number.isFinite(b.valor) ? Math.round(b.valor * 100) / 100 : 0;
  if (valor <= 0) return NextResponse.json({ error: 'informe o valor recebido' }, { status: 400 });

  const forma = typeof b?.forma === 'string' && FORMAS.has(b.forma) ? b.forma : 'dinheiro';
  const hoje = hojeBr();
  const recebidoEm = typeof b?.recebidoEm === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.recebidoEm) ? b.recebidoEm : hoje;
  if (recebidoEm > hoje) {
    return NextResponse.json({ error: 'a data do recebimento não pode ser no futuro' }, { status: 400 });
  }

  // Mesma trava do link de cartão: não entra mais do que falta receber.
  const antes = await recebimentosDoOrcamento(o);
  if (antes.saldo != null && valor > antes.saldo + 0.004) {
    return NextResponse.json(
      {
        error:
          antes.saldo <= 0
            ? 'este evento já está quitado'
            : `o valor passa do que falta receber (${brl(antes.saldo)})`,
      },
      { status: 400 },
    );
  }

  await db.insert(schema.orcamentoRecebimento).values({
    filialId: o.filialId,
    orcamentoId: o.id,
    forma,
    valor: valor.toFixed(2),
    recebidoEm,
    comQuem: txt(b?.comQuem, 120),
    observacao: txt(b?.observacao, 500),
    criadoPor: user.email ?? null,
  });

  // Pagar vale como aceite, igual ao Pix da entrada e ao cartão.
  await registrarCartaoNoOrcamento(o.id);

  return NextResponse.json({ ok: true, recebimentos: await recebimentosDoOrcamento(o) });
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { user, error } = await exigirPermApi('orcamento.update');
  if (error) return error;
  const { id } = await params;
  const o = await carregarOrcamento(user.id, id);
  if (!o) return NextResponse.json({ error: 'orçamento não encontrado' }, { status: 404 });

  const b = await request.json().catch(() => null);
  const recebimentoId = typeof b?.recebimentoId === 'string' && /^[0-9a-f-]{36}$/i.test(b.recebimentoId) ? b.recebimentoId : null;
  const motivo = txt(b?.motivo, 500);
  if (!recebimentoId) return NextResponse.json({ error: 'recebimento não informado' }, { status: 400 });
  if (!motivo) return NextResponse.json({ error: 'diga o motivo da exclusão' }, { status: 400 });

  const apagados = await db
    .update(schema.orcamentoRecebimento)
    .set({ excluidoEm: sql`now()`, excluidoPor: user.email ?? null, excluidoMotivo: motivo })
    .where(
      and(
        eq(schema.orcamentoRecebimento.id, recebimentoId),
        eq(schema.orcamentoRecebimento.orcamentoId, o.id),
        isNull(schema.orcamentoRecebimento.excluidoEm),
      ),
    )
    .returning({ id: schema.orcamentoRecebimento.id });
  if (apagados.length === 0) {
    return NextResponse.json({ error: 'recebimento não encontrado' }, { status: 404 });
  }

  return NextResponse.json({ ok: true, recebimentos: await recebimentosDoOrcamento(o) });
}
