// Contracheques pelo WhatsApp (dono 09/12/2026) — ações da tela
// /rh/folha-contador/nossa/contracheques.
// POST { acao: 'gerar', filialId, comp }            → gera/atualiza os links (não manda nada)
// POST { acao: 'enviar', filialId, ids: [...] }      → manda pelo WhatsApp (só com o "sim" do dono na tela)
// POST { acao: 'wame', filialId, id }                → marca que foi mandado à mão pelo wa.me
// POST { acao: 'modelo', criar?: boolean }           → situação do modelo contracheque_mes (e cria)

import { NextResponse } from 'next/server';
import { exigirPermApi } from '@/lib/exigir-perm';
import { filiaisDoUsuario } from '@/lib/filiais';
import {
  criarModeloContracheque,
  enviarContracheques,
  estadoModeloContracheque,
  gerarContracheques,
  marcarEnviadoWaMe,
} from '@/lib/rh/contracheque-envio';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 120;

export async function POST(req: Request) {
  const g = await exigirPermApi('folha_equipe.fechar');
  if (g.error) return g.error;
  const user = g.user;
  const body = (await req.json().catch(() => null)) as
    | { acao?: string; filialId?: string; comp?: string; ids?: string[]; id?: string; criar?: boolean }
    | null;
  if (!body?.acao) return NextResponse.json({ error: 'acao obrigatória' }, { status: 400 });

  if (body.acao === 'modelo') {
    const estado = body.criar ? await criarModeloContracheque() : await estadoModeloContracheque(true);
    return NextResponse.json({ modelo: estado });
  }

  const filiais = await filiaisDoUsuario(user.id);
  if (!body.filialId || !filiais.some((f) => f.id === body.filialId)) {
    return NextResponse.json({ error: 'sem acesso a esta casa' }, { status: 403 });
  }
  const filialId = body.filialId;

  if (body.acao === 'gerar') {
    if (!body.comp || !/^\d{4}-\d{2}$/.test(body.comp)) return NextResponse.json({ error: 'competência inválida' }, { status: 400 });
    const r = await gerarContracheques(filialId, body.comp, user.id);
    return NextResponse.json({ novos: r.novos, atualizados: r.atualizados, dentro: r.dentro.length, fora: r.fora.length });
  }
  if (body.acao === 'enviar') {
    const ids = (body.ids ?? []).filter((i) => /^[0-9a-f-]{36}$/i.test(i));
    if (!ids.length) return NextResponse.json({ error: 'ninguém selecionado' }, { status: 400 });
    const resultados = await enviarContracheques(filialId, ids, user.id);
    return NextResponse.json({ resultados });
  }
  if (body.acao === 'wame') {
    if (!body.id || !/^[0-9a-f-]{36}$/i.test(body.id)) return NextResponse.json({ error: 'id inválido' }, { status: 400 });
    await marcarEnviadoWaMe(filialId, body.id, user.id);
    return NextResponse.json({ ok: true });
  }
  return NextResponse.json({ error: 'acao desconhecida' }, { status: 400 });
}
