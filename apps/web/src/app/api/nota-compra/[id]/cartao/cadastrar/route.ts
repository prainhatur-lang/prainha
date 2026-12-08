// POST /api/nota-compra/[id]/cartao/cadastrar
// Cadastra um cartão da empresa direto da nota de entrada (dono, 08/12/2026:
// "add esse cartão no cadastro e ter opção de cadastrar também"):
// { tipo: 'credito'|'debito', banco, final, faturaFinal?, contaBancariaId?, apelido? }.
// Crédito adicional diz em qual fatura é cobrado; débito, de qual conta sai.
// Só cadastra — não marca a nota (isso continua no POST .../cartao).

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { db, schema } from '@concilia/db';
import { and, eq } from 'drizzle-orm';
import { cadastrarCartao } from '@/lib/nota-cartao';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const Body = z.object({
  tipo: z.enum(['credito', 'debito']),
  banco: z.string().min(1).max(60),
  final: z.string().min(1).max(8),
  faturaFinal: z.string().max(8).nullish(),
  contaBancariaId: z.string().uuid().nullish(),
  apelido: z.string().max(100).nullish(),
});

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return NextResponse.json({ error: 'id invalido' }, { status: 400 });
  }
  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: 'body invalido' }, { status: 400 });

  const [nota] = await db
    .select({ filialId: schema.notaCompra.filialId })
    .from(schema.notaCompra)
    .where(eq(schema.notaCompra.id, id))
    .limit(1);
  if (!nota) return NextResponse.json({ error: 'nota nao encontrada' }, { status: 404 });

  const [link] = await db
    .select({ filialId: schema.usuarioFilial.filialId })
    .from(schema.usuarioFilial)
    .where(and(eq(schema.usuarioFilial.usuarioId, user.id), eq(schema.usuarioFilial.filialId, nota.filialId)))
    .limit(1);
  if (!link) return NextResponse.json({ error: 'sem acesso' }, { status: 403 });

  const r = await cadastrarCartao({ filialId: nota.filialId, usuarioId: user.id, ...parsed.data });
  if (!r.ok) return NextResponse.json({ error: r.erro }, { status: 400 });
  return NextResponse.json({ ok: true, cartao: r.cartao, jaExistia: r.jaExistia });
}
