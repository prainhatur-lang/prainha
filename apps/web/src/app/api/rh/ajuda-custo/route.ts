// Ajuda de custo mensal marcada na ficha do funcionário. A folha do sistema só
// copiava o valor da última folha do contador; quem entrou há pouco ficava sem.
//   POST { funcionarioId, valor: 220 }   → a folha paga esse valor todo mês
//   POST { funcionarioId, valor: 0 }     → sem ajuda de custo
//   POST { funcionarioId, valor: null }  → desmarca: volta a seguir o contador
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { db, schema } from '@concilia/db';
import { eq } from 'drizzle-orm';
import { exigirPermApi, negarSemPerm } from '@/lib/exigir-perm';
import { filiaisDoUsuario } from '@/lib/filiais';

const Body = z.object({
  funcionarioId: z.string().uuid(),
  valor: z.number().min(0).max(5000).nullable(),
});

export async function POST(req: Request) {
  const auth = await exigirPermApi('funcionario.read');
  if (auth.error) return auth.error;
  const semPerm = await negarSemPerm(auth.user.id, 'funcionario.update');
  if (semPerm) return semPerm;

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Confira o valor da ajuda de custo.' }, { status: 400 });
  const d = parsed.data;

  const [func] = await db
    .select({ id: schema.funcionario.id, filialId: schema.funcionario.filialId })
    .from(schema.funcionario)
    .where(eq(schema.funcionario.id, d.funcionarioId))
    .limit(1);
  if (!func) return NextResponse.json({ error: 'funcionário não encontrado' }, { status: 404 });
  const filiais = await filiaisDoUsuario(auth.user.id);
  if (!filiais.some((x) => x.id === func.filialId)) {
    return NextResponse.json({ error: 'sem acesso à casa da lotação desse funcionário' }, { status: 403 });
  }

  await db
    .update(schema.funcionario)
    .set({ ajudaCusto: d.valor === null ? null : d.valor.toFixed(2), atualizadoEm: new Date() })
    .where(eq(schema.funcionario.id, func.id));
  return NextResponse.json({ ok: true });
}
