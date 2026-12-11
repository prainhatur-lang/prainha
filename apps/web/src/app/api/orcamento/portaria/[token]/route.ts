// Portaria do evento por adesão (dono, 11/12/2026): o caixa toca no nome de
// quem chega e dá baixa — a mesma inscrição não entra duas vezes.
//
// GET  — lista do evento (nome, final do celular, CPF mascarado, entrou/não).
// POST { inscricaoId, acao: 'entrar' | 'desfazer', obs? }
//
// Sem login: vale pelo token da portaria, diferente do link de inscrição e do
// painel da responsável. Não devolve CPF inteiro nem telefone.

import { NextResponse } from 'next/server';
import { db, schema } from '@concilia/db';
import { eq } from 'drizzle-orm';
import { darEntrada, desfazerEntrada, listaPortaria, reconciliarInscricoes } from '@/lib/orcamento-adesao';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

async function evento(token: string) {
  if (!token || token.length < 20) return null;
  const [o] = await db
    .select({ id: schema.orcamentoEvento.id, adesao: schema.orcamentoEvento.adesao })
    .from(schema.orcamentoEvento)
    .where(eq(schema.orcamentoEvento.adesaoPortariaToken, token))
    .limit(1);
  return o && o.adesao ? o : null;
}

export async function GET(_req: Request, props: { params: Promise<{ token: string }> }) {
  const { token } = await props.params;
  const o = await evento(token);
  if (!o) return NextResponse.json({ error: 'Link inválido.' }, { status: 404 });
  await reconciliarInscricoes(o.id);
  return NextResponse.json({ linhas: await listaPortaria(o.id) }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(req: Request, props: { params: Promise<{ token: string }> }) {
  const { token } = await props.params;
  const o = await evento(token);
  if (!o) return NextResponse.json({ error: 'Link inválido.' }, { status: 404 });
  const b = (await req.json().catch(() => null)) as { inscricaoId?: unknown; acao?: unknown; obs?: unknown } | null;
  const inscricaoId = typeof b?.inscricaoId === 'string' && /^[0-9a-f-]{36}$/i.test(b.inscricaoId) ? b.inscricaoId : null;
  if (!inscricaoId) return NextResponse.json({ error: 'Inscrição inválida.' }, { status: 400 });

  if (b?.acao === 'desfazer') {
    await desfazerEntrada(o.id, inscricaoId);
  } else if (b?.acao === 'entrar') {
    const obs = typeof b.obs === 'string' && b.obs.trim() ? b.obs.trim() : null;
    const r = await darEntrada(o.id, inscricaoId, obs);
    if (!r.ok) {
      return NextResponse.json({ ...r, linhas: await listaPortaria(o.id) }, { status: 409 });
    }
  } else {
    return NextResponse.json({ error: 'Ação inválida.' }, { status: 400 });
  }
  return NextResponse.json({ ok: true, linhas: await listaPortaria(o.id) });
}
