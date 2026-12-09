// Ciência do contracheque (dono 09/12/2026) — PÚBLICA: quem chama é a pessoa
// pelo link /contracheque/<token>, sem login. A defesa é o token.
// POST { token, ciencia: true } → grava data, IP, aparelho e o texto aceito.
// Quem já confirmou não grava de novo (devolve a data da primeira vez).

import { NextResponse } from 'next/server';
import { db, schema } from '@concilia/db';
import { and, eq, isNull } from 'drizzle-orm';
import { brl } from '@/lib/format';
import { ipDoPedido } from '@/lib/rh/assinatura';
import { nomeCompetencia, type FotoContracheque } from '@/lib/rh/contracheque-mes';
import { limparTokenContracheque } from '@/lib/rh/contracheque-envio';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as { token?: string; ciencia?: boolean } | null;
  const token = limparTokenContracheque(body?.token ?? '');
  if (!body?.ciencia || token.length < 20 || token.length > 64) {
    return NextResponse.json({ error: 'pedido inválido' }, { status: 400 });
  }
  const T = schema.contrachequeEnvio;
  const [e] = await db.select({ id: T.id, calculo: T.calculo, cienciaEm: T.cienciaEm }).from(T).where(eq(T.token, token));
  if (!e) return NextResponse.json({ error: 'link não encontrado' }, { status: 404 });
  if (e.cienciaEm) return NextResponse.json({ cienciaEm: e.cienciaEm.toISOString() });

  const f = e.calculo as FotoContracheque;
  const texto =
    `${f.nome} confirmou o recebimento do contracheque de ${nomeCompetencia(f.competencia)} da ${f.empresa}` +
    ` (proventos ${brl(f.calc.proventos)}, descontos ${brl(f.calc.descontos)}, líquido ${brl(f.calc.liquido)})` +
    ` e das horas registradas no ponto (${f.calc.diasComPonto} dias).`;
  const agora = new Date();
  const [r] = await db
    .update(T)
    .set({
      cienciaEm: agora,
      cienciaIp: ipDoPedido(req),
      cienciaAparelho: (req.headers.get('user-agent') ?? '').slice(0, 500) || null,
      textoCiencia: texto,
      atualizadoEm: agora,
    })
    .where(and(eq(T.id, e.id), isNull(T.cienciaEm)))
    .returning({ cienciaEm: T.cienciaEm });
  return NextResponse.json({ cienciaEm: (r?.cienciaEm ?? agora).toISOString() });
}
