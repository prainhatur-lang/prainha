// GET /api/cron/pix-sistema-conferir — de 5 em 5 min confere no Inter os Pix
// mandados pelo sistema (Pedidos a pagar por Pix) que ainda estão sem
// desfecho — o caso comum é o Pix que pede aprovação no app do Inter: aprovou,
// saiu, e a baixa ficava esperando alguém clicar "Conferir no Inter"
// (27/10/2026). Pago → baixa; recusado → libera as contas. Só chama o banco
// quando há Pix aberto. Auth: Bearer CRON_SECRET.

import { NextResponse } from 'next/server';
import { resolverCredenciaisInterPagamentos } from '@/lib/inter';
import { baixarIndividuaisDeBorderoAvulso } from '@/lib/bordero-avulso-baixa';
import { filiaisComPixAberto, sincronizarPixAbertos } from '@/lib/pix-pagamento';
import { filiaisComContaConsumoAberta, sincronizarContasConsumo } from '@/lib/conta-consumo-pagamento';
import { enviarComprovantesBaixaPendentes } from '@/lib/comprovante-contador-baixa';
import { avisarRescisoesPagasPendentes } from '@/lib/rh/rescisao-aviso-esocial';
import { conferirPixLinksFiadoAbertos } from '@/lib/link-pagamento-fiado';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

export async function GET(req: Request) {
  const auth = req.headers.get('authorization') ?? '';
  if (!process.env.CRON_SECRET || auth !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  const saida: Record<string, unknown> = {};
  for (const filialId of await filiaisComPixAberto()) {
    const cred = resolverCredenciaisInterPagamentos(filialId);
    if (!cred) continue;
    try {
      saida[filialId] = await sincronizarPixAbertos(filialId, cred, 15_000);
    } catch (e) {
      saida[filialId] = { erro: e instanceof Error ? e.message : String(e) };
    }
  }
  // tela Pagar conta (código/QR): guia aprovada no app do Inter baixa sozinha,
  // sem ninguém tocar "Conferir no Inter" (DAE da Lelis, 23/11/2026)
  const contaConsumo: Record<string, unknown> = {};
  try {
    for (const filialId of await filiaisComContaConsumoAberta()) {
      const cred = resolverCredenciaisInterPagamentos(filialId);
      if (!cred) continue;
      try {
        contaConsumo[filialId] = await sincronizarContasConsumo(filialId, cred, 8_000);
      } catch (e) {
        contaConsumo[filialId] = { erro: e instanceof Error ? e.message : String(e) };
      }
    }
  } catch (e) {
    contaConsumo.erro = e instanceof Error ? e.message : String(e);
  }
  // borderô avulso pago: baixa as contas individuais presas nele (não têm tela
  // de baixa em lote como a folha e o VT). Conta da equipe fica de fora: essa
  // só baixa com o comprovante do depósito (14/11/2026).
  let borderoAvulso: unknown = [];
  try {
    borderoAvulso = await baixarIndividuaisDeBorderoAvulso();
  } catch (e) {
    borderoAvulso = { erro: e instanceof Error ? e.message : String(e) };
  }
  // comprovante pro contador de todo pagamento do Inter (Pix por chave, DDA,
  // extrato) — dono 23/11/2026. Depois das baixas acima, pra já pegar as novas.
  let comprovanteContador: unknown = null;
  try {
    comprovanteContador = await enviarComprovantesBaixaPendentes(15_000, 10);
  } catch (e) {
    comprovanteContador = { erro: e instanceof Error ? e.message : String(e) };
  }
  // rescisão paga → avisa o contador pra dar baixa no eSocial (dono 25/11/2026)
  let rescisaoEsocial: unknown = null;
  try {
    rescisaoEsocial = await avisarRescisoesPagasPendentes(8_000, 5);
  } catch (e) {
    rescisaoEsocial = { erro: e instanceof Error ? e.message : String(e) };
  }
  // link de pagamento do fiado: Pix pago com a página fechada também baixa (09/12/2026)
  let linkFiado: unknown = null;
  try {
    linkFiado = await conferirPixLinksFiadoAbertos();
  } catch (e) {
    linkFiado = { erro: e instanceof Error ? e.message : String(e) };
  }
  return NextResponse.json({ ok: true, casas: saida, contaConsumo, borderoAvulso, comprovanteContador, rescisaoEsocial, linkFiado });
}
