// Feriado trabalhado (tela /rh/feriados, dono 08/12/2026):
//   marcar     escolhe o dia da folga (vira folga na escala do mês)
//   desmarcar  tira a folga: o dia volta a ser de trabalho e a linha volta a pendente
//   cancelar   não trabalhou de fato / ponto errado (cancelar=false reabre)
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { db, schema } from '@concilia/db';
import { eq } from 'drizzle-orm';
import { negarSemPerm } from '@/lib/exigir-perm';
import { filiaisDoUsuario } from '@/lib/filiais';
import { cancelarFeriado, desmarcarFolgaDoFeriado, marcarFolgaDoFeriado } from '@/lib/rh/feriado-trabalhado';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const Body = z.discriminatedUnion('acao', [
  z.object({ acao: z.literal('marcar'), id: z.string().uuid(), dia: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
  z.object({ acao: z.literal('desmarcar'), id: z.string().uuid() }),
  z.object({
    acao: z.literal('cancelar'),
    id: z.string().uuid(),
    cancelar: z.boolean(),
    motivo: z.string().trim().max(300).nullable().optional(),
  }),
]);

export async function POST(req: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: 'dados inválidos', details: parsed.error.flatten() }, { status: 400 });
  }
  const d = parsed.data;
  const semPerm = await negarSemPerm(user.id, 'funcionario.update');
  if (semPerm) return semPerm;

  const [linha] = await db
    .select({ filialId: schema.feriadoTrabalhado.filialId })
    .from(schema.feriadoTrabalhado)
    .where(eq(schema.feriadoTrabalhado.id, d.id))
    .limit(1);
  if (!linha) return NextResponse.json({ error: 'linha não encontrada' }, { status: 404 });
  const filiais = await filiaisDoUsuario(user.id);
  if (!filiais.some((f) => f.id === linha.filialId)) {
    return NextResponse.json({ error: 'sem acesso a essa casa' }, { status: 403 });
  }

  const r =
    d.acao === 'marcar'
      ? await marcarFolgaDoFeriado(d.id, d.dia, user.id)
      : d.acao === 'desmarcar'
        ? await desmarcarFolgaDoFeriado(d.id, user.id)
        : await cancelarFeriado(d.id, d.cancelar, d.motivo ?? null, user.id);
  if (!r.ok) return NextResponse.json({ error: r.erro }, { status: 400 });
  return NextResponse.json({ ok: true });
}
