// Empréstimo consignado (Crédito do Trabalhador) na ficha do funcionário.
// Cada contrato lançado aqui vira desconto na folha do sistema, da primeira à
// última competência (contador, 04/12/2026: a empresa desconta no contracheque
// e paga junto com a guia do FGTS; saiu da empresa, a quitação é do funcionário).
//   POST { acao: 'criar', funcionarioId, contrato, valorParcela, primeiraCompetencia, ultimaCompetencia?, codigo?, observacao? }
//   POST { acao: 'encerrar', id, ultimaCompetencia }
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { db, schema } from '@concilia/db';
import { and, eq } from 'drizzle-orm';
import { exigirPermApi, negarSemPerm } from '@/lib/exigir-perm';
import { podeUsuario } from '@/lib/permissoes-runtime';
import { filiaisDoUsuario } from '@/lib/filiais';

const Comp = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const Body = z.discriminatedUnion('acao', [
  z.object({
    acao: z.literal('criar'),
    funcionarioId: z.string().uuid(),
    contrato: z.string().trim().min(3).max(40),
    valorParcela: z.number().positive().max(100000),
    primeiraCompetencia: Comp,
    ultimaCompetencia: Comp.nullable().optional(),
    codigo: z.string().trim().max(10).nullable().optional(),
    observacao: z.string().trim().max(200).nullable().optional(),
  }),
  z.object({ acao: z.literal('encerrar'), id: z.string().uuid(), ultimaCompetencia: Comp }),
]);

export async function POST(req: Request) {
  const auth = await exigirPermApi('funcionario.read');
  if (auth.error) return auth.error;
  const user = auth.user;
  // Quem edita funcionário lança; o login do contador (só consulta) lança com a
  // permissão própria funcionario.consignado.
  if (!(await podeUsuario(user.id, 'funcionario.consignado'))) {
    const semPerm = await negarSemPerm(user.id, 'funcionario.update');
    if (semPerm) return semPerm;
  }

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: 'Confira o número do contrato, o valor da parcela e o mês (AAAA-MM).' }, { status: 400 });
  }
  const d = parsed.data;
  const C = schema.funcionarioConsignado;
  const filiais = await filiaisDoUsuario(user.id);
  const [quem] = await db
    .select({ nome: schema.usuario.nome, email: schema.usuario.email })
    .from(schema.usuario)
    .where(eq(schema.usuario.id, user.id))
    .limit(1);
  const autor = (quem?.nome || quem?.email || user.email || user.id).slice(0, 120);

  if (d.acao === 'criar') {
    const [func] = await db
      .select({ id: schema.funcionario.id, filialId: schema.funcionario.filialId })
      .from(schema.funcionario)
      .where(eq(schema.funcionario.id, d.funcionarioId))
      .limit(1);
    if (!func) return NextResponse.json({ error: 'funcionário não encontrado' }, { status: 404 });
    if (!filiais.some((x) => x.id === func.filialId)) {
      return NextResponse.json({ error: 'sem acesso à casa da lotação desse funcionário' }, { status: 403 });
    }
    if (d.ultimaCompetencia && d.ultimaCompetencia < d.primeiraCompetencia) {
      return NextResponse.json({ error: 'O último mês não pode ser antes do primeiro.' }, { status: 400 });
    }
    const [ja] = await db
      .select({ id: C.id })
      .from(C)
      .where(and(eq(C.funcionarioId, func.id), eq(C.contrato, d.contrato)))
      .limit(1);
    if (ja) return NextResponse.json({ error: 'Esse contrato já está lançado na ficha.' }, { status: 409 });
    const [novo] = await db
      .insert(C)
      .values({
        funcionarioId: func.id,
        contrato: d.contrato,
        valorParcela: d.valorParcela.toFixed(2),
        codigo: d.codigo || null,
        primeiraCompetencia: d.primeiraCompetencia,
        ultimaCompetencia: d.ultimaCompetencia || null,
        observacao: d.observacao || null,
        criadoPor: autor,
      })
      .returning({ id: C.id });
    return NextResponse.json({ ok: true, id: novo!.id });
  }

  const [linha] = await db
    .select({ id: C.id, primeira: C.primeiraCompetencia, filialId: schema.funcionario.filialId })
    .from(C)
    .innerJoin(schema.funcionario, eq(schema.funcionario.id, C.funcionarioId))
    .where(eq(C.id, d.id))
    .limit(1);
  if (!linha) return NextResponse.json({ error: 'contrato não encontrado' }, { status: 404 });
  if (!filiais.some((x) => x.id === linha.filialId)) {
    return NextResponse.json({ error: 'sem acesso à casa da lotação desse funcionário' }, { status: 403 });
  }
  if (d.ultimaCompetencia < linha.primeira) {
    return NextResponse.json({ error: 'O último mês não pode ser antes do primeiro desconto.' }, { status: 400 });
  }
  await db
    .update(C)
    .set({ ultimaCompetencia: d.ultimaCompetencia, encerradoEm: new Date(), encerradoPor: autor })
    .where(eq(C.id, d.id));
  return NextResponse.json({ ok: true });
}
