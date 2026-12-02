// Página PÚBLICA de inscrição em evento POR ADESÃO (/orcamento/adesao/[token]).
// Um link por evento: cada convidado informa CPF + celular, a casa identifica
// o nome e ele paga o Pix do valor por pessoa. Sem login (rota liberada no proxy).

import { notFound } from 'next/navigation';
import { db, schema } from '@concilia/db';
import { eq } from 'drizzle-orm';
import { brl } from '@/lib/format';
import { hojeBr } from '@/lib/datas';
import { tituloAdesao, valorAdesao } from '@/lib/orcamento-adesao';
import { InscricaoClient } from './inscricao-client';

export const dynamic = 'force-dynamic';

const DIAS = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];

export default async function AdesaoPublicaPage(props: { params: Promise<{ token: string }> }) {
  const { token } = await props.params;
  if (!token || token.length < 20) notFound();

  const [linha] = await db
    .select({ o: schema.orcamentoEvento, filialNome: schema.filial.nome })
    .from(schema.orcamentoEvento)
    .innerJoin(schema.filial, eq(schema.filial.id, schema.orcamentoEvento.filialId))
    .where(eq(schema.orcamentoEvento.adesaoToken, token))
    .limit(1);
  if (!linha || !linha.o.adesao) notFound();
  const { o, filialNome } = linha;

  const ymd = String(o.dataEvento).slice(0, 10);
  const [ano, mes, dia] = ymd.split('-').map(Number);
  const diaSemana = DIAS[new Date(Date.UTC(ano, mes - 1, dia)).getUTCDay()];
  const valor = valorAdesao(o);
  const encerrado = o.adesaoEncerrada || ymd < hojeBr() || valor == null;

  return (
    <main className="min-h-screen bg-slate-100 px-3 py-6">
      <div className="mx-auto max-w-md">
        <div className="rounded-lg border border-slate-200 bg-white p-5 text-center">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">{filialNome}</p>
          <h1 className="mt-1 text-xl font-bold text-slate-900">{tituloAdesao(o)}</h1>
          <p className="mt-2 text-sm text-slate-600">
            {diaSemana}, {String(dia).padStart(2, '0')}/{String(mes).padStart(2, '0')}/{ano}
            {o.hora ? ` · ${String(o.hora).slice(0, 5)}` : ''}
          </p>
          {o.local && <p className="text-sm text-slate-600">{o.local}</p>}
          {valor != null && (
            <p className="mt-3 text-2xl font-bold text-emerald-700">
              {brl(valor)} <span className="text-sm font-medium text-slate-500">por pessoa</span>
            </p>
          )}
        </div>

        {encerrado ? (
          <div className="mt-4 rounded-lg border border-slate-200 bg-white p-5 text-center text-sm text-slate-600">
            As inscrições deste evento estão encerradas.
          </div>
        ) : (
          <InscricaoClient token={token} valor={valor as number} />
        )}

        <p className="mt-6 text-center text-[11px] text-slate-400">
          {filialNome} · seus dados são usados só para a inscrição neste evento
        </p>
      </div>
    </main>
  );
}
