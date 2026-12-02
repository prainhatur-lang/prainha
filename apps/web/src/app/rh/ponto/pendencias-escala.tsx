'use client';

// Ponto fora da escala (02/12/2026): lista da casa com Liberar / Recusar.
// O gerente também decide pelo WhatsApp (botões) ou pelo link.
import { useState } from 'react';
import { useRouter } from 'next/navigation';

export interface PendenciaLinha {
  id: string;
  nome: string;
  dia: string;
  hora: string;
  motivo: 'cedo' | 'atraso' | 'folga';
  horaEscala: string | null;
  minutos: number | null;
  status: 'pendente' | 'liberado' | 'recusado' | 'troca';
  decididoNome: string | null;
  decididoVia: string | null;
  decididoEm: string | null;
  notificadoEm: string | null;
  notificacaoErro: string | null;
}

function fmtMin(n: number): string {
  const h = Math.floor(n / 60);
  const m = n % 60;
  return h ? `${h}h${m ? String(m).padStart(2, '0') : ''}` : `${m} min`;
}

function motivoTexto(p: PendenciaLinha): string {
  if (p.motivo === 'folga') return 'dia de FOLGA na escala';
  const q = fmtMin(p.minutos ?? 0);
  return p.motivo === 'cedo' ? `${q} antes da escala (${p.horaEscala})` : `${q} depois da escala (${p.horaEscala})`;
}

const VIA: Record<string, string> = { whatsapp: 'WhatsApp', link: 'link', painel: 'painel', troca: 'troca de turno' };

export function PendenciasEscala(props: { lista: PendenciaLinha[]; podeDecidir: boolean }) {
  const router = useRouter();
  const [enviando, setEnviando] = useState<string | null>(null);
  const [erro, setErro] = useState<string | null>(null);
  const [verTodas, setVerTodas] = useState(false);

  const pendentes = props.lista.filter((p) => p.status === 'pendente');
  const mostrar = verTodas ? props.lista : pendentes;

  async function decidir(id: string, decisao: 'liberado' | 'recusado') {
    setErro(null);
    setEnviando(id);
    try {
      const r = await fetch('/api/rh/ponto/pendencia-escala', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, decisao }),
      });
      const j = (await r.json().catch(() => ({}))) as { ok?: boolean; erro?: string; error?: string };
      if (!r.ok || !j.ok) setErro(j.erro ?? j.error ?? 'Não deu certo.');
      else router.refresh();
    } catch {
      setErro('Sem conexão.');
    } finally {
      setEnviando(null);
    }
  }

  if (!props.lista.length) return null;

  return (
    <div
      className={`mb-6 rounded-lg border p-4 ${pendentes.length ? 'border-red-300 bg-red-50' : 'border-slate-200 bg-white'}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className={`text-sm font-semibold ${pendentes.length ? 'text-red-800' : 'text-slate-700'}`}>
          ⚠️ Ponto fora da escala{pendentes.length ? ` — ${pendentes.length} esperando o gerente` : ' — nada pendente'}
        </h2>
        <button type="button" onClick={() => setVerTodas((v) => !v)} className="text-xs text-slate-500 underline">
          {verTodas ? 'só as pendentes' : `ver todas (${props.lista.length}, últimos 30 dias)`}
        </button>
      </div>
      <p className="mt-1 text-xs text-slate-500">
        Enquanto não libera, a folha conta pela escala: chegou cedo = conta da hora da escala; folga = não conta.
      </p>
      {erro && <div className="mt-2 rounded border border-amber-300 bg-amber-50 p-2 text-xs text-amber-800">{erro}</div>}
      {mostrar.length > 0 && (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-slate-500">
                <th className="py-1 pr-3">Dia</th>
                <th className="py-1 pr-3">Pessoa</th>
                <th className="py-1 pr-3">Entrada</th>
                <th className="py-1 pr-3">Fora da escala</th>
                <th className="py-1 pr-3">Situação</th>
                <th className="py-1" />
              </tr>
            </thead>
            <tbody>
              {mostrar.map((p) => (
                <tr key={p.id} className="border-t border-slate-200/70 align-top">
                  <td className="py-2 pr-3 whitespace-nowrap">{`${p.dia.slice(8, 10)}/${p.dia.slice(5, 7)}`}</td>
                  <td className="py-2 pr-3 font-medium text-slate-800">{p.nome}</td>
                  <td className="py-2 pr-3">{p.hora}</td>
                  <td className="py-2 pr-3">{motivoTexto(p)}</td>
                  <td className="py-2 pr-3 text-xs">
                    {p.status === 'pendente' ? (
                      <span className="font-semibold text-red-700">
                        PENDENTE
                        <span className="block font-normal text-slate-500">
                          {p.notificadoEm
                            ? `avisado ${p.notificadoEm}`
                            : p.notificacaoErro
                              ? `aviso falhou: ${p.notificacaoErro}`
                              : 'aviso saindo…'}
                        </span>
                      </span>
                    ) : p.status === 'troca' ? (
                      <span className="text-sky-700">🔁 troca de turno</span>
                    ) : (
                      <span className={p.status === 'liberado' ? 'text-emerald-700' : 'text-red-700'}>
                        {p.status === 'liberado' ? '✅ liberado' : '❌ recusado'}
                        <span className="block text-slate-500">
                          {[p.decididoNome, p.decididoVia ? VIA[p.decididoVia] ?? p.decididoVia : null, p.decididoEm]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      </span>
                    )}
                  </td>
                  <td className="py-2 whitespace-nowrap">
                    {props.podeDecidir && p.status !== 'troca' && (
                      <div className="flex gap-1">
                        <button
                          type="button"
                          disabled={enviando === p.id || p.status === 'liberado'}
                          onClick={() => decidir(p.id, 'liberado')}
                          className="rounded bg-emerald-600 px-2 py-1 text-xs font-semibold text-white disabled:opacity-30"
                        >
                          Liberar
                        </button>
                        <button
                          type="button"
                          disabled={enviando === p.id || p.status === 'recusado'}
                          onClick={() => decidir(p.id, 'recusado')}
                          className="rounded bg-red-600 px-2 py-1 text-xs font-semibold text-white disabled:opacity-30"
                        >
                          Recusar
                        </button>
                      </div>
                    )}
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
