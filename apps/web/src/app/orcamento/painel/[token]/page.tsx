// Painel PÚBLICO da responsável pelo evento por adesão (/orcamento/painel/[token]).
// Quem pagou (✅) e quem se inscreveu e ainda não pagou (⏳). Sem login: o
// token do painel é diferente do link de inscrição. Não mostra CPF.

import { notFound } from 'next/navigation';
import { db, schema } from '@concilia/db';
import { eq } from 'drizzle-orm';
import { brl } from '@/lib/format';
import { reconciliarInscricoes, resumoAdesao, tituloAdesao, linkInscricao } from '@/lib/orcamento-adesao';
import { ListaAdesao } from '../../../orcamentos/[id]/lista-adesao';
import { AutoAtualiza } from './auto-atualiza';

export const dynamic = 'force-dynamic';

export default async function PainelAdesaoPage(props: { params: Promise<{ token: string }> }) {
  const { token } = await props.params;
  if (!token || token.length < 20) notFound();

  const [linha] = await db
    .select({ o: schema.orcamentoEvento, filialNome: schema.filial.nome })
    .from(schema.orcamentoEvento)
    .innerJoin(schema.filial, eq(schema.filial.id, schema.orcamentoEvento.filialId))
    .where(eq(schema.orcamentoEvento.adesaoPainelToken, token))
    .limit(1);
  if (!linha || !linha.o.adesao) notFound();
  const { o, filialNome } = linha;

  await reconciliarInscricoes(o.id);
  const r = await resumoAdesao(o.id);
  const [ano, mes, dia] = String(o.dataEvento).slice(0, 10).split('-');

  return (
    <main className="min-h-screen bg-slate-100 px-3 py-6">
      <AutoAtualiza segundos={30} />
      <div className="mx-auto max-w-2xl">
        <div className="rounded-lg border border-slate-200 bg-white p-5">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
            {filialNome} · controle do evento
          </p>
          <h1 className="mt-1 text-xl font-bold text-slate-900">{tituloAdesao(o)}</h1>
          <p className="text-sm text-slate-600">
            {dia}/{mes}/{ano}
            {o.hora ? ` · ${String(o.hora).slice(0, 5)}` : ''}
            {o.local ? ` · ${o.local}` : ''}
          </p>

          <div className="mt-4 grid grid-cols-3 gap-2 text-center">
            <div className="rounded-md bg-emerald-50 p-3">
              <p className="text-2xl font-bold text-emerald-700">{r.pagos}</p>
              <p className="text-[11px] text-emerald-800">pagaram{o.adesaoLimite ? ` de ${o.adesaoLimite}` : ''}</p>
            </div>
            <div className="rounded-md bg-amber-50 p-3">
              <p className="text-2xl font-bold text-amber-700">{r.aguardando}</p>
              <p className="text-[11px] text-amber-800">inscritos sem pagar</p>
            </div>
            <div className="rounded-md bg-slate-50 p-3">
              <p className="text-lg font-bold text-slate-800">{brl(r.totalPago)}</p>
              <p className="text-[11px] text-slate-600">total pago</p>
            </div>
          </div>

          <ListaAdesao linhas={r.linhas} />

          {o.adesaoToken && !o.adesaoEncerrada && (
            <p className="mt-4 break-all rounded-md bg-slate-50 p-3 text-xs text-slate-600">
              Link de inscrição pra enviar aos convidados:
              <br />
              <span className="font-mono">{linkInscricao(o.adesaoToken)}</span>
            </p>
          )}
          {o.adesaoEncerrada && (
            <p className="mt-4 rounded-md bg-slate-50 p-3 text-xs text-slate-600">Inscrições encerradas.</p>
          )}
        </div>
        <p className="mt-4 text-center text-[11px] text-slate-400">Atualiza sozinho a cada 30 segundos.</p>
      </div>
    </main>
  );
}
