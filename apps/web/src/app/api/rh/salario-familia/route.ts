// Filhos com direito a salário-família marcados na ficha do funcionário (dono
// 04/12/2026). A cota só vinha da rubrica 995 da folha do contador ou da ficha
// de admissão; quem tem a lista marcada aqui segue por ela na folha do sistema.
//   POST { funcionarioId, filhos: [{ nome, nascimento: 'AAAA-MM-DD', invalido? }] }
//   POST { funcionarioId, filhos: null }  → desmarca: volta a seguir o contador
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { db, schema } from '@concilia/db';
import { eq } from 'drizzle-orm';
import { exigirPermApi, negarSemPerm } from '@/lib/exigir-perm';
import { filiaisDoUsuario } from '@/lib/filiais';
import { hojeBr } from '@/lib/datas';

const Body = z.object({
  funcionarioId: z.string().uuid(),
  filhos: z
    .array(
      z.object({
        nome: z.string().trim().min(2).max(120),
        nascimento: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        invalido: z.boolean().optional(),
      }),
    )
    .max(15)
    .nullable(),
});

export async function POST(req: Request) {
  const auth = await exigirPermApi('funcionario.read');
  if (auth.error) return auth.error;
  const semPerm = await negarSemPerm(auth.user.id, 'funcionario.update');
  if (semPerm) return semPerm;

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: 'Confira o nome e a data de nascimento de cada filho.' }, { status: 400 });
  }
  const d = parsed.data;
  const hoje = hojeBr();
  for (const f of d.filhos ?? []) {
    const dt = new Date(`${f.nascimento}T12:00:00Z`);
    const real = !Number.isNaN(dt.getTime()) && dt.toISOString().slice(0, 10) === f.nascimento;
    if (!real || f.nascimento > hoje || f.nascimento < '1900-01-01') {
      return NextResponse.json({ error: `Data de nascimento de ${f.nome} não confere.` }, { status: 400 });
    }
  }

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

  const filhos = d.filhos
    ? d.filhos.map((f) => ({ nome: f.nome, nascimento: f.nascimento, ...(f.invalido ? { invalido: true } : {}) }))
    : null;
  await db
    .update(schema.funcionario)
    .set({ filhosSalarioFamilia: filhos, atualizadoEm: new Date() })
    .where(eq(schema.funcionario.id, func.id));
  return NextResponse.json({ ok: true });
}
