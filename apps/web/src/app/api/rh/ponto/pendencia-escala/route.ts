// Ponto fora da escala (02/12/2026) — liberar/recusar pela tela /rh/ponto.
// Precisa de ponto.corrigir e acesso à casa da pendência.
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { exigirPermApi } from '@/lib/exigir-perm';
import { filiaisDoUsuario } from '@/lib/filiais';
import { decidirPendencia, lerPendencia } from '@/lib/rh/ponto-escala';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const Body = z.object({
  id: z.string().uuid(),
  decisao: z.enum(['liberado', 'recusado']),
});

export async function POST(request: Request) {
  const auth = await exigirPermApi('ponto.corrigir');
  if (auth.error) return auth.error;
  const user = auth.user;
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ ok: false, erro: 'corpo inválido' }, { status: 400 });
  const { id, decisao } = parsed.data;

  const pend = await lerPendencia({ id });
  if (!pend) return NextResponse.json({ ok: false, erro: 'Pendência não encontrada.' }, { status: 404 });
  const filiais = await filiaisDoUsuario(user.id);
  if (!filiais.some((f) => f.id === pend.filialId)) {
    return NextResponse.json({ ok: false, erro: 'sem acesso a esta casa' }, { status: 403 });
  }
  const nome = (user.user_metadata?.nome as string | undefined) || user.email || null;
  const r = await decidirPendencia({ id }, decisao, { nome, por: user.id, via: 'painel' });
  if (!r.ok) return NextResponse.json({ ok: false, erro: r.erro }, { status: 409 });
  return NextResponse.json({ ok: true, status: r.pend.status });
}
