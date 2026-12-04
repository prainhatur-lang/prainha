// GET /api/atendimento/resumo-mes?mes=2026-11&filial=<id> — atendimentos do
// mês por casa (pessoas atendidas pelo atendente virtual, mensagens, equipe).

import { NextResponse } from 'next/server';
import { exigirPermApi } from '@/lib/exigir-perm';
import { filiaisDoUsuario } from '@/lib/filiais';
import { hojeBr } from '@/lib/datas';
import { resumoMesAtendimento } from '@/lib/atendimento-resumo-mes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: Request) {
  const { user, error } = await exigirPermApi('atendimento.read');
  if (error) return error;
  const url = new URL(request.url);
  const filialParam = url.searchParams.get('filial');
  const mesParam = url.searchParams.get('mes') ?? '';
  const mes = /^\d{4}-\d{2}$/.test(mesParam) ? mesParam : hojeBr().slice(0, 7);

  let ids = (await filiaisDoUsuario(user.id)).map((f) => f.id);
  if (filialParam) {
    if (!ids.includes(filialParam)) return NextResponse.json({ error: 'filial não acessível' }, { status: 403 });
    ids = [filialParam];
  }
  return NextResponse.json({ mes, casas: await resumoMesAtendimento(ids, mes) });
}
