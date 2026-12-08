'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import type { FeriadoLinha } from '@/lib/rh/feriado-trabalhado';

const br = (ymd: string) => `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}/${ymd.slice(0, 4)}`;
const brCurto = (ymd: string) => `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}`;
const comp = (c: string) => `${c.slice(5, 7)}/${c.slice(0, 4)}`;
const reais = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const horas = (min: number) => `${Math.floor(min / 60)}h${String(Math.round(min % 60)).padStart(2, '0')}`;

function addDias(ymd: string, n: number): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function diasEntre(de: string, ate: string): number {
  return Math.round((Date.parse(`${ate}T12:00:00Z`) - Date.parse(`${de}T12:00:00Z`)) / 86400000);
}

async function postar(body: unknown): Promise<string | null> {
  const r = await fetch('/api/rh/feriados', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (r.ok) return null;
  const j = (await r.json().catch(() => null)) as { error?: string } | null;
  return j?.error ?? `Erro ${r.status}`;
}

export function ListaFeriados({ linhas, hoje, podeEditar }: { linhas: FeriadoLinha[]; hoje: string; podeEditar: boolean }) {
  const router = useRouter();
  const [ocupado, setOcupado] = useState<string | null>(null);
  const [erro, setErro] = useState<{ id: string; msg: string } | null>(null);
  const [dia, setDia] = useState<Record<string, string>>({});
  const mesAtual = hoje.slice(0, 7);

  async function agir(id: string, body: unknown) {
    setOcupado(id);
    setErro(null);
    const e = await postar(body);
    setOcupado(null);
    if (e) setErro({ id, msg: e });
    else router.refresh();
  }

  const clt = linhas.filter((l) => l.status === 'pendente' && l.regime === 'clt_mensal');
  const inter = linhas.filter((l) => l.status === 'pendente' && l.regime !== 'clt_mensal');
  const folgas = linhas.filter((l) => l.status === 'folga');
  const cancelados = linhas.filter((l) => l.status === 'cancelado');

  const cancelarBtn = (l: FeriadoLinha) =>
    podeEditar && (
      <button
        type="button"
        disabled={ocupado === l.id}
        onClick={() => {
          const motivo = window.prompt(`Cancelar o feriado de ${l.nome} (${brCurto(l.feriado)})? Motivo:`);
          if (motivo === null) return;
          void agir(l.id, { acao: 'cancelar', id: l.id, cancelar: true, motivo: motivo || null });
        }}
        className="rounded border border-slate-200 px-2 py-1 text-xs text-slate-500 hover:bg-slate-50 disabled:opacity-50"
      >
        Não conta
      </button>
    );
  const erroDe = (id: string) =>
    erro?.id === id && <p className="mt-1 text-xs text-red-600">{erro.msg}</p>;

  if (linhas.length === 0) {
    return <p className="rounded-md border border-slate-200 bg-white px-4 py-6 text-sm text-slate-500">Ninguém da casa trabalhou em feriado desde outubro.</p>;
  }

  return (
    <div className="space-y-6">
      <div className="rounded-lg border border-slate-200 bg-white">
        <h2 className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">
          CLT mensal — folga a marcar ({clt.length})
        </h2>
        {clt.length === 0 ? (
          <p className="px-4 py-4 text-sm text-slate-500">Nenhuma folga em aberto.</p>
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
              <tr>
                <th className="px-4 py-2">Pessoa</th>
                <th className="px-4 py-2">Feriado</th>
                <th className="px-4 py-2">Horas</th>
                <th className="px-4 py-2">Prazo da folga</th>
                <th className="px-4 py-2">Sem folga</th>
                <th className="px-4 py-2">Folga em</th>
              </tr>
            </thead>
            <tbody>
              {clt.map((l) => {
                const faltam = diasEntre(hoje, l.prazo);
                const venceu = faltam < 0;
                const jaPago = l.pagaEm < mesAtual;
                return (
                  <tr key={l.id} className="border-t border-slate-100 align-top">
                    <td className="px-4 py-2 font-medium text-slate-800">
                      {l.nome}
                      {!l.ativo && <span className="ml-1 text-xs font-normal text-slate-400">(saiu)</span>}
                    </td>
                    <td className="px-4 py-2 text-slate-600">
                      {br(l.feriado)}
                      <div className="text-xs text-slate-400">{l.feriadoNome}</div>
                    </td>
                    <td className="px-4 py-2 text-slate-600">{horas(l.minutos)}</td>
                    <td className="px-4 py-2">
                      <span className={venceu ? 'text-red-700' : faltam <= 10 ? 'font-semibold text-amber-700' : 'text-slate-700'}>
                        {br(l.prazo)}
                      </span>
                      <div className={`text-xs ${venceu ? 'text-red-600' : faltam <= 10 ? 'text-amber-700' : 'text-slate-400'}`}>
                        {venceu ? 'venceu' : faltam === 0 ? 'vence hoje' : `faltam ${faltam} dias`}
                      </div>
                    </td>
                    <td className="px-4 py-2 text-slate-600">
                      {reais(l.valor)}
                      <div className="text-xs text-slate-400">
                        {jaPago ? `entrou na folha ${comp(l.pagaEm)}` : `folha ${comp(l.pagaEm)}, em dobro`}
                      </div>
                    </td>
                    <td className="px-4 py-2">
                      {venceu || !l.ativo ? (
                        <span className="text-xs text-slate-400">{venceu ? 'vai em dobro na folha' : '—'}</span>
                      ) : podeEditar ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            type="date"
                            min={addDias(l.feriado, 1) > hoje ? addDias(l.feriado, 1) : hoje}
                            max={l.prazo}
                            value={dia[l.id] ?? ''}
                            onChange={(e) => setDia((s) => ({ ...s, [l.id]: e.target.value }))}
                            className="rounded border border-slate-300 px-2 py-1 text-sm"
                          />
                          <button
                            type="button"
                            disabled={!dia[l.id] || ocupado === l.id}
                            onClick={() => void agir(l.id, { acao: 'marcar', id: l.id, dia: dia[l.id] })}
                            className="rounded bg-blue-600 px-2 py-1 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                          >
                            Marcar folga
                          </button>
                          {cancelarBtn(l)}
                        </div>
                      ) : (
                        <span className="text-xs text-slate-400">sem permissão</span>
                      )}
                      {erroDe(l.id)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <div className="rounded-lg border border-slate-200 bg-white">
        <h2 className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">
          Folgas marcadas ({folgas.length})
        </h2>
        {folgas.length === 0 ? (
          <p className="px-4 py-4 text-sm text-slate-500">Nenhuma folga marcada ainda.</p>
        ) : (
          <table className="w-full text-sm">
            <tbody>
              {folgas.map((l) => (
                <tr key={l.id} className="border-t border-slate-100 first:border-t-0">
                  <td className="px-4 py-2 font-medium text-slate-800">{l.nome}</td>
                  <td className="px-4 py-2 text-slate-600">
                    feriado {brCurto(l.feriado)} ({l.feriadoNome})
                  </td>
                  <td className="px-4 py-2 text-slate-800">
                    folga {l.folgaDia ? br(l.folgaDia) : '—'}{' '}
                    {l.folgaNaEscala ? (
                      <span className="text-xs text-emerald-700">✓ na escala</span>
                    ) : (
                      <span className="text-xs text-red-600">⚠ saiu da escala: tire e marque de novo</span>
                    )}
                  </td>
                  <td className="px-4 py-2 text-right">
                    {podeEditar && (
                      <button
                        type="button"
                        disabled={ocupado === l.id}
                        onClick={() => void agir(l.id, { acao: 'desmarcar', id: l.id })}
                        className="rounded border border-slate-200 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                      >
                        Tirar folga
                      </button>
                    )}
                    {erroDe(l.id)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="rounded-lg border border-slate-200 bg-white">
        <h2 className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">
          Intermitentes — adicional de 100% na folha ({inter.length})
        </h2>
        {inter.length === 0 ? (
          <p className="px-4 py-4 text-sm text-slate-500">Nenhum.</p>
        ) : (
          <table className="w-full text-sm">
            <tbody>
              {inter.map((l) => (
                <tr key={l.id} className="border-t border-slate-100 first:border-t-0">
                  <td className="px-4 py-2 font-medium text-slate-800">
                    {l.nome}
                    {!l.ativo && <span className="ml-1 text-xs font-normal text-slate-400">(saiu)</span>}
                  </td>
                  <td className="px-4 py-2 text-slate-600">
                    {brCurto(l.feriado)} ({l.feriadoNome})
                  </td>
                  <td className="px-4 py-2 text-slate-600">{horas(l.minutos)}</td>
                  <td className="px-4 py-2 text-slate-800">
                    {reais(l.valor)}{' '}
                    <span className="text-xs text-slate-400">
                      {l.pagaEm < mesAtual ? `entrou na folha ${comp(l.pagaEm)}` : `folha ${comp(l.pagaEm)}`}
                    </span>
                  </td>
                  <td className="px-4 py-2 text-right">
                    {cancelarBtn(l)}
                    {erroDe(l.id)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {cancelados.length > 0 && (
        <div className="rounded-lg border border-slate-200 bg-white">
          <h2 className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-500">
            Não contam ({cancelados.length})
          </h2>
          <table className="w-full text-sm">
            <tbody>
              {cancelados.map((l) => (
                <tr key={l.id} className="border-t border-slate-100 text-slate-500 first:border-t-0">
                  <td className="px-4 py-2">{l.nome}</td>
                  <td className="px-4 py-2">
                    {brCurto(l.feriado)} ({l.feriadoNome})
                  </td>
                  <td className="px-4 py-2 text-xs">{l.observacao ?? ''}</td>
                  <td className="px-4 py-2 text-right">
                    {podeEditar && (
                      <button
                        type="button"
                        disabled={ocupado === l.id}
                        onClick={() => void agir(l.id, { acao: 'cancelar', id: l.id, cancelar: false })}
                        className="rounded border border-slate-200 px-2 py-1 text-xs hover:bg-slate-50 disabled:opacity-50"
                      >
                        Voltar a contar
                      </button>
                    )}
                    {erroDe(l.id)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
