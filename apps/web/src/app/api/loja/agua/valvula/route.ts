// VÁLVULAS DO BARRILETE (Prainha Bar) — o servidor da loja conduz a troca e usa
// esta rota pra falar com a Tuya (as chaves ficam aqui na nuvem). Três ações:
// ler, abrir e fechar, nas duas válvulas e em mais nada (e 'rede', que só
// entrega à loja o MAC e a chave local das duas, pra ela falar pela rede dela). A regra "nunca as duas
// fechadas" é conferida de novo aqui, com leitura na hora (lib/agua-valvula).
// Auth: HMAC das rotas /api/loja (PAGAR_MESA_SECRET) sobre
// [f, 'agua-valvula:<acao>:<valvula>', e], validade curta. Só a filial do Bar.
import { NextResponse } from 'next/server';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

const FILIAL_PRAINHA_BAR = '7c5c66ce-cceb-4e89-9c6d-d0785255c4f9';

const Body = z.object({
  f: z.string().regex(/^[0-9a-f-]{36}$/i),
  e: z.number().int(),
  s: z.string(),
  acao: z.enum(['ler', 'abrir', 'fechar', 'rede', 'rede-bombas']),
  valvula: z.union([z.literal(1), z.literal(2)]),
});

function confere(partes: string[], sig: string): boolean {
  const seg = process.env.PAGAR_MESA_SECRET;
  if (!seg || seg.length < 16) return false;
  const esperada = createHmac('sha256', seg).update(partes.join('|')).digest('hex');
  const a = Buffer.from(esperada, 'utf8');
  const b = Buffer.from(String(sig || ''), 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function POST(request: Request) {
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ ok: false, erro: 'corpo inválido' }, { status: 400 });
  const { f, e, s, acao, valvula } = parsed.data;
  const agora = Date.now();
  if (
    e * 1000 < agora ||
    e * 1000 > agora + 5 * 60_000 ||
    !confere([f, `agua-valvula:${acao}:${valvula}`, String(e)], s)
  ) {
    return NextResponse.json({ ok: false, erro: 'assinatura inválida' }, { status: 403 });
  }
  const soEssa = process.env.AGUA_FILIAL_ID || FILIAL_PRAINHA_BAR;
  if (soEssa.toLowerCase() !== f.toLowerCase()) {
    return NextResponse.json({ ok: false, erro: 'as válvulas da água são de outra casa' }, { status: 403 });
  }
  try {
    const { lerValvulas, comandarValvula, redeDasValvulas, redeDasBombas } = await import('@/lib/agua-valvula');
    // rede-bombas: o mesmo, pros disjuntores das bombas (a loja só LÊ; nada aqui comanda)
    if (acao === 'rede-bombas') return NextResponse.json({ ok: true, bombas: await redeDasBombas() });
    // rede: o que a loja precisa pra falar com as válvulas pela rede dela (só leitura)
    if (acao === 'rede') return NextResponse.json({ ok: true, valvulas: await redeDasValvulas() });
    const r = acao === 'ler' ? await lerValvulas() : await comandarValvula(acao, valvula);
    if (acao !== 'ler') console.log('[agua] válvula', acao, valvula, r.ok ? 'ok' : r.erro);
    return NextResponse.json(r);
  } catch (err) {
    console.error('[agua] válvula falhou', err instanceof Error ? err.message : err);
    return NextResponse.json({ ok: false, erro: 'falha ao falar com a Tuya' }, { status: 502 });
  }
}
