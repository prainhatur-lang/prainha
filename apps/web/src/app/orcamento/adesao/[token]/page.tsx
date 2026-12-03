// Página PÚBLICA de inscrição em evento POR ADESÃO (/orcamento/adesao/[token]).
// Um link por evento: cada convidado informa CPF + celular, a casa identifica
// o nome e ele paga o Pix do valor por pessoa. Sem login (rota liberada no proxy).

import { notFound } from 'next/navigation';
import { db, schema } from '@concilia/db';
import { eq } from 'drizzle-orm';
import { brl } from '@/lib/format';
import { hojeBr } from '@/lib/datas';
import { tituloAdesao, valorAdesao } from '@/lib/orcamento-adesao';
import type { PratoOrcamento } from '@/lib/orcamentos';
import { InscricaoClient } from './inscricao-client';

export const dynamic = 'force-dynamic';

// Mesmos blocos do documento do orçamento (doc-orcamento.tsx).
const SECOES: Array<[string, string]> = [
  ['entrada', 'Entradas'],
  ['principal', 'Pratos principais'],
  ['sobremesa', 'Sobremesa'],
  ['bebida_sem_alcool', 'Bebidas sem álcool'],
  ['bebida_com_alcool', 'Bebidas com álcool'],
];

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

  // O que a pessoa está comprando: cardápio, sobremesa, observações e condições.
  // (sanitizarPratos não guarda a seção — lê o jsonb direto, como o documento.)
  const pratos = (Array.isArray(o.pratos) ? o.pratos : []).filter((p) => p && p.nome) as Array<
    PratoOrcamento & { secao?: string }
  >;
  const temSecao = pratos.some((p) => p.secao);
  const grupos: Array<[string, typeof pratos]> = temSecao
    ? SECOES.map(([chave, rotulo]) => [rotulo, pratos.filter((p) => (p.secao ?? 'principal') === chave)] as [
        string,
        typeof pratos,
      ]).filter(([, lista]) => lista.length > 0)
    : pratos.length > 0
      ? [['Cardápio', pratos]]
      : [];
  const temDetalhes = grupos.length > 0 || o.sobremesaIncluida || !!o.condicoes || !!o.observacoes;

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

        {temDetalhes && (
          <div className="mt-4 rounded-lg border border-slate-200 bg-white p-5">
            {grupos.length > 0 && <p className="text-base font-bold text-slate-900">O que está incluso</p>}
            {grupos.map(([rotulo, lista]) => (
              <div key={rotulo} className="mt-3">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">{rotulo}</p>
                <ul className="mt-1 space-y-2">
                  {lista.map((p, i) => (
                    <li key={i} className="text-sm text-slate-800">
                      <span className="font-semibold">{p.nome}</span>
                      <span className="ml-1.5 text-xs text-emerald-700">
                        {p.regime === 'livre' ? 'à vontade' : p.qtd || ''}
                      </span>
                      {p.descricao && <span className="block text-xs text-slate-500">{p.descricao}</span>}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
            {o.sobremesaIncluida && (
              <p className="mt-3 text-sm text-slate-800">
                <span className="font-semibold">Sobremesa</span> incluída
                {o.sobremesaDescricao ? ` — ${o.sobremesaDescricao}` : ''}
              </p>
            )}
            {o.observacoes && (
              <div className="mt-4 border-t border-slate-100 pt-3">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Observações</p>
                <p className="mt-1 whitespace-pre-line text-sm text-slate-700">{o.observacoes}</p>
              </div>
            )}
            {o.condicoes && (
              <div className="mt-4 border-t border-slate-100 pt-3">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Condições</p>
                <p className="mt-1 whitespace-pre-line text-sm text-slate-700">{o.condicoes}</p>
              </div>
            )}
          </div>
        )}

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
