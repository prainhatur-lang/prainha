// GET /api/cron/folha-baixa-automatica
// De tempos em tempos (dono 07/12/2026: "consultar sempre, depois que for
// enviado"): havendo arquivo de salário do Inter GERADO/ENVIADO, puxa o extrato
// recente da empresa que paga e, se o débito de folha do mesmo valor já saiu,
// dá a baixa nas contas do arquivo (lib/rh/folha-salario-baixa). Sem arquivo
// esperando, não chama o banco.

import { NextResponse } from 'next/server';
import { baixarArquivosSalarioPeloExtrato } from '@/lib/rh/folha-salario-baixa';
import { baixarSaidasDeMutuoPeloExtrato } from '@/lib/mutuo-saida-baixa';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

export async function GET(req: Request) {
  const auth = req.headers.get('authorization') ?? '';
  if (!process.env.CRON_SECRET || auth !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  const r = await baixarArquivosSalarioPeloExtrato({ sincronizar: true });
  // mesma passada: entrega de empréstimo (mútuo) aberta que já está nos dois extratos
  let mutuoSaida;
  try {
    mutuoSaida = await baixarSaidasDeMutuoPeloExtrato();
  } catch (e) {
    mutuoSaida = { erro: (e as Error).message };
  }
  return NextResponse.json({ ok: true, executadoEm: new Date().toISOString(), ...r, mutuoSaida });
}
