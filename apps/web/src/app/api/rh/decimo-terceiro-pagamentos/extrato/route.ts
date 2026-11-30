// GET /api/rh/decimo-terceiro-pagamentos/extrato?empresa=EB|PRAINHA&data=AAAA-MM-DD
// PDF oficial do extrato do Inter da empresa que paga a folha, no dia do débito
// do lote ("FOLHA DE PAGAMENTO"). É o comprovante do lote: o banco paga todos num
// débito só. Só leitura.

import { NextResponse } from 'next/server';
import { db, schema } from '@concilia/db';
import { eq } from 'drizzle-orm';
import { exigirPermApi } from '@/lib/exigir-perm';
import { filiaisDoFinanceiro } from '@/lib/eb/acesso-financeiro';
import { credExtratoDaCasa } from '@/lib/comprovante-inter';
import { credenciaisInterEmpresa, exportarExtratoPdfInter } from '@/lib/inter';
import { PAGADOR_FOLHA } from '@/lib/rh/arquivo-pagamento-folha';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: Request) {
  const auth = await exigirPermApi('folha_equipe.read');
  if (auth.error) return auth.error;
  const sp = new URL(req.url).searchParams;
  const data = sp.get('data') ?? '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return NextResponse.json({ error: 'data inválida (AAAA-MM-DD)' }, { status: 400 });
  const empresa = sp.get('empresa') === 'PRAINHA' ? 'PRAINHA' : 'EB';

  const [pagadora] = await db
    .select({ id: schema.filial.id })
    .from(schema.filial)
    .where(eq(schema.filial.cnpj, PAGADOR_FOLHA[empresa].cnpj))
    .limit(1);
  // Casas do usuário e, só pro Admin, a E.B. e a Lelis (ficam fora de usuario_filial).
  const filiais = await filiaisDoFinanceiro(auth.user.id);
  if (!pagadora || !filiais.some((f) => f.id === pagadora.id)) {
    return NextResponse.json({ error: 'sem acesso à empresa que paga' }, { status: 403 });
  }
  const cred = (empresa === 'EB' ? credenciaisInterEmpresa('EB') : null) ?? credExtratoDaCasa(pagadora.id);
  if (!cred) return NextResponse.json({ error: 'empresa sem credencial do Inter' }, { status: 404 });

  try {
    const pdf = await exportarExtratoPdfInter(cred, data, data);
    return new NextResponse(new Uint8Array(pdf), {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="extrato-inter-${empresa.toLowerCase()}-${data}.pdf"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (e) {
    return NextResponse.json({ error: `Inter não devolveu o extrato: ${(e as Error).message}` }, { status: 502 });
  }
}
