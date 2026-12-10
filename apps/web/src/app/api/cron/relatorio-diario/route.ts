// GET /api/cron/relatorio-diario — todo dia às 07:00 (BRT) manda pro dono o
// relatório do dia anterior de todas as casas pelo WhatsApp (movimento, equipe
// pelo ponto, cancelamentos por demora, avaliações, pontos de atenção).
// Quem recebe é cadastrado em /relatorios/diario.

import { NextResponse } from 'next/server';
import { enviarRelatoriosDoDia } from '@/lib/relatorio-diario-envio';
import { enviarRelatoriosPorCasa, enviarMesPorCasa } from '@/lib/relatorio-casa-envio';
import { enviarMesDono } from '@/lib/relatorio-mensal-dono';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 300;

export async function GET(req: Request) {
  const auth = req.headers.get('authorization') ?? '';
  if (!process.env.CRON_SECRET || auth !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  // Tempo de cada etapa no log (09/12/2026: estourou os 300 s e o resumo não
  // saiu pra ninguém). A 2ª passada (?repescagem=1, 07:20) manda só pra quem
  // ainda não recebeu — o envio do cron não repete quem já recebeu o dia.
  const t0 = Date.now();
  const etapa = (nome: string) => console.log(`[cron relatorio-diario] ${nome} em ${Math.round((Date.now() - t0) / 1000)} s`);
  const envios = await enviarRelatoriosDoDia();
  etapa('resumo completo');
  // Quem recebe só uma casa, sem os 10% (Lula → Prainha Mar, Lidiane → Tabuará).
  const porCasa = await enviarRelatoriosPorCasa('cron').catch((e) => [{ erro: e instanceof Error ? e.message : String(e) }]);
  etapa('resumo por casa');
  // Dia 01: o resultado do mês anterior (só sai uma vez por mês e pessoa).
  const mes = await enviarMesPorCasa('cron').catch((e) => [{ erro: e instanceof Error ? e.message : String(e) }]);
  // Dia 01: o mês anterior das casas todas pra quem recebe o relatório completo (dono).
  const mesDono = await enviarMesDono({ origem: 'cron' }).catch((e) => [{ erro: e instanceof Error ? e.message : String(e) }]);
  etapa('fim');
  return NextResponse.json({ ok: true, envios, porCasa, mes, mesDono });
}
