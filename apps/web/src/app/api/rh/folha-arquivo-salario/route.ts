// POST /api/rh/folha-arquivo-salario  (form: id, status=ENVIADO|DESCARTADO, comp)
// Resposta sobre o arquivo de salário do Inter já gerado (dono 07/12/2026, "para
// não pagar 2 vezes"): ENVIADO = subiu no Inter (segue travado no Pagar por Pix
// até a baixa); DESCARTADO = não enviou, quem estava nele volta a poder receber Pix.

import { origemDoPedido } from '@/lib/origem-pedido';
import { NextResponse } from 'next/server';
import { exigirPermApi } from '@/lib/exigir-perm';
import { marcarArquivoSalario } from '@/lib/rh/folha-salario-arquivo';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const auth = await exigirPermApi('folha_equipe.read');
  if (auth.error) return auth.error;
  const form = await req.formData();
  const id = String(form.get('id') ?? '');
  const status = String(form.get('status') ?? '');
  const comp = String(form.get('comp') ?? '');
  if (!/^[0-9a-f-]{36}$/i.test(id) || (status !== 'ENVIADO' && status !== 'DESCARTADO')) {
    return NextResponse.json({ error: 'Pedido inválido.' }, { status: 400 });
  }
  const ok = await marcarArquivoSalario(id, status, auth.user.email ?? auth.user.id);
  if (!ok) return NextResponse.json({ error: 'Arquivo não encontrado ou já resolvido.' }, { status: 404 });
  const volta = new URL('/rh/folha-contador/pagamentos', origemDoPedido(req));
  if (/^\d{4}-\d{2}$/.test(comp)) volta.searchParams.set('comp', comp);
  return NextResponse.redirect(volta, 303);
}
