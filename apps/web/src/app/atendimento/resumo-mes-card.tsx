'use client';

// "Atendimentos no mês" no topo do Atendimento (dono, 04/12/2026): quantas
// pessoas o atendente virtual atendeu, por casa, com mensagens e equipe.

import { useEffect, useState } from 'react';

interface Casa {
  filialId: string;
  nome: string;
  escreveram: number;
  pessoas: number;
  atendimentos: number;
  msgsVirtual: number;
  msgsCliente: number;
  msgsEquipe: number;
  comEquipe: number;
  semResposta: number;
}

const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const n = (v: number) => v.toLocaleString('pt-BR');

function mesAtualBr(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit' }).format(new Date()).slice(0, 7);
}
function soma(mes: string, delta: number): string {
  const total = Number(mes.slice(0, 4)) * 12 + Number(mes.slice(5, 7)) - 1 + delta;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`;
}

export function ResumoMesCard({ filial }: { filial: string }) {
  const atual = mesAtualBr();
  const [mes, setMes] = useState(atual);
  const [casas, setCasas] = useState<Casa[] | null>(null);
  const [aberto, setAberto] = useState(false);

  useEffect(() => {
    let vivo = true;
    setCasas(null);
    const q = new URLSearchParams({ mes });
    if (filial) q.set('filial', filial);
    fetch(`/api/atendimento/resumo-mes?${q}`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (vivo) setCasas(Array.isArray(d?.casas) ? d.casas : []);
      })
      .catch(() => {
        if (vivo) setCasas([]);
      });
    return () => {
      vivo = false;
    };
  }, [mes, filial]);

  const t = (casas ?? []).reduce(
    (a, c) => ({
      escreveram: a.escreveram + c.escreveram,
      pessoas: a.pessoas + c.pessoas,
      atendimentos: a.atendimentos + c.atendimentos,
      msgsVirtual: a.msgsVirtual + c.msgsVirtual,
      msgsCliente: a.msgsCliente + c.msgsCliente,
      msgsEquipe: a.msgsEquipe + c.msgsEquipe,
      comEquipe: a.comEquipe + c.comEquipe,
      semResposta: a.semResposta + c.semResposta,
    }),
    { escreveram: 0, pessoas: 0, atendimentos: 0, msgsVirtual: 0, msgsCliente: 0, msgsEquipe: 0, comEquipe: 0, semResposta: 0 },
  );
  const soVirtual = t.pessoas > 0 ? Math.round(((t.pessoas - Math.min(t.comEquipe, t.pessoas)) / t.pessoas) * 100) : 0;
  const rotulo = `${MESES[Number(mes.slice(5, 7)) - 1]}/${mes.slice(0, 4)}`;

  return (
    <div className="mb-4 rounded-xl border border-slate-200 bg-white p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-slate-900">
          Atendimentos no mês <span className="font-normal text-slate-500">· {rotulo}{mes === atual ? ' (até agora)' : ''}</span>
        </h2>
        <div className="flex items-center gap-1 text-xs">
          <button type="button" onClick={() => setMes((m) => soma(m, -1))} className="rounded border border-slate-300 px-2 py-1 text-slate-700 hover:bg-slate-50">
            ‹ mês anterior
          </button>
          <button
            type="button"
            disabled={mes >= atual}
            onClick={() => setMes((m) => soma(m, 1))}
            className="rounded border border-slate-300 px-2 py-1 text-slate-700 hover:bg-slate-50 disabled:opacity-40"
          >
            mês seguinte ›
          </button>
          <button type="button" onClick={() => setAberto((v) => !v)} className="rounded border border-slate-300 px-2 py-1 text-slate-700 hover:bg-slate-50">
            {aberto ? 'Fechar' : 'Por casa'}
          </button>
        </div>
      </div>

      {casas === null ? (
        <p className="mt-2 text-xs text-slate-400">Carregando…</p>
      ) : casas.length === 0 ? (
        <p className="mt-2 text-xs text-slate-400">Sem atendimento neste mês.</p>
      ) : (
        <>
          <div className="mt-2 grid grid-cols-2 gap-2 md:grid-cols-5">
            <Numero v={n(t.pessoas)} r="pessoas atendidas pela Nina" />
            <Numero v={n(t.atendimentos)} r="atendimentos (pessoa por dia)" />
            <Numero v={n(t.msgsVirtual)} r={`mensagens da Nina · ${n(t.msgsCliente)} dos clientes`} />
            <Numero v={n(t.comEquipe)} r={`pessoas falaram com a equipe · ${soVirtual}% só com a Nina`} />
            <Numero v={n(t.semResposta)} r="escreveram e ficaram sem resposta" alerta={t.semResposta > 0} />
          </div>
          {aberto && (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-xs text-slate-700">
                <thead className="text-slate-500">
                  <tr>
                    <th className="py-1 pr-3 font-medium">Casa</th>
                    <th className="py-1 pr-3 text-right font-medium">Pessoas atendidas</th>
                    <th className="py-1 pr-3 text-right font-medium">Atendimentos</th>
                    <th className="py-1 pr-3 text-right font-medium">Mensagens da Nina</th>
                    <th className="py-1 pr-3 text-right font-medium">Mensagens dos clientes</th>
                    <th className="py-1 pr-3 text-right font-medium">Mensagens da equipe</th>
                    <th className="py-1 pr-3 text-right font-medium">Falaram com a equipe</th>
                    <th className="py-1 text-right font-medium">Sem resposta</th>
                  </tr>
                </thead>
                <tbody>
                  {casas.map((c) => (
                    <tr key={c.filialId} className="border-t border-slate-100">
                      <td className="py-1 pr-3">{c.nome}</td>
                      <td className="py-1 pr-3 text-right tabular-nums">{n(c.pessoas)}</td>
                      <td className="py-1 pr-3 text-right tabular-nums">{n(c.atendimentos)}</td>
                      <td className="py-1 pr-3 text-right tabular-nums">{n(c.msgsVirtual)}</td>
                      <td className="py-1 pr-3 text-right tabular-nums">{n(c.msgsCliente)}</td>
                      <td className="py-1 pr-3 text-right tabular-nums">{n(c.msgsEquipe)}</td>
                      <td className="py-1 pr-3 text-right tabular-nums">{n(c.comEquipe)}</td>
                      <td className="py-1 text-right tabular-nums">{n(c.semResposta)}</td>
                    </tr>
                  ))}
                  {casas.length > 1 && (
                    <tr className="border-t border-slate-300 font-semibold text-slate-900">
                      <td className="py-1 pr-3">Total</td>
                      <td className="py-1 pr-3 text-right tabular-nums">{n(t.pessoas)}</td>
                      <td className="py-1 pr-3 text-right tabular-nums">{n(t.atendimentos)}</td>
                      <td className="py-1 pr-3 text-right tabular-nums">{n(t.msgsVirtual)}</td>
                      <td className="py-1 pr-3 text-right tabular-nums">{n(t.msgsCliente)}</td>
                      <td className="py-1 pr-3 text-right tabular-nums">{n(t.msgsEquipe)}</td>
                      <td className="py-1 pr-3 text-right tabular-nums">{n(t.comEquipe)}</td>
                      <td className="py-1 text-right tabular-nums">{n(t.semResposta)}</td>
                    </tr>
                  )}
                </tbody>
              </table>
              <p className="mt-2 text-[11px] text-slate-400">
                Pessoa = um WhatsApp em uma casa. Atendimento = cada dia em que a Nina (ou o atendente virtual da casa) respondeu àquela pessoa.
                Mensagens da Nina inclui os avisos automáticos enviados na conversa.
              </p>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function Numero({ v, r, alerta }: { v: string; r: string; alerta?: boolean }) {
  return (
    <div className={`rounded-lg border px-3 py-2 ${alerta ? 'border-amber-300 bg-amber-50' : 'border-slate-100 bg-slate-50'}`}>
      <div className="text-lg font-semibold tabular-nums text-slate-900">{v}</div>
      <div className="text-[11px] leading-tight text-slate-500">{r}</div>
    </div>
  );
}
