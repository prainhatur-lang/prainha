// Ponto fora da escala (02/12/2026) — o gerente libera ou recusa pelo LINK
// que chegou no WhatsApp (/op/ponto-liberar/<token>). Sem login: o token da
// pendência (32 hex, só vai pros gerentes da casa) é a autorização, igual ao
// botão do WhatsApp.
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { decidirPendencia } from '@/lib/rh/ponto-escala';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const Body = z.object({
  token: z.string().regex(/^[0-9a-f]{32}$/),
  decisao: z.enum(['liberado', 'recusado']),
  nome: z.string().trim().min(2).max(120),
});

export async function POST(request: Request) {
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ ok: false, erro: 'Informe seu nome e a decisão.' }, { status: 400 });
  const { token, decisao, nome } = parsed.data;
  const r = await decidirPendencia({ token }, decisao, { nome, via: 'link' });
  if (!r.ok) return NextResponse.json({ ok: false, erro: r.erro, status: r.pend?.status ?? null }, { status: 409 });
  return NextResponse.json({
    ok: true,
    status: r.pend.status,
    decididoNome: r.pend.decididoNome,
    decididoEm: r.pend.decididoEm,
  });
}
