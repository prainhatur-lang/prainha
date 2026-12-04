'use client';

// Empréstimo consignado (Crédito do Trabalhador) na ficha. Cada contrato lançado
// vira desconto na folha do sistema todo mês; a empresa paga junto com a guia do
// FGTS. Saiu da empresa: a quitação é do funcionário com a financeira.

import { useState } from 'react';
import { useRouter } from 'next/navigation';

export interface ConsignadoLinha {
  id: string;
  contrato: string;
  valorParcela: number;
  primeiraCompetencia: string;
  ultimaCompetencia: string | null;
  criadoPor: string | null;
}

const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const mes = (c: string) => c.split('-').reverse().join('/');

export function Consignado(props: { funcionarioId: string; linhas: ConsignadoLinha[]; pode: boolean; mesAtual: string }) {
  const router = useRouter();
  const [aberto, setAberto] = useState(false);
  const [contrato, setContrato] = useState('');
  const [valor, setValor] = useState('');
  const [primeira, setPrimeira] = useState(props.mesAtual);
  const [ultima, setUltima] = useState('');
  const [ocupado, setOcupado] = useState(false);
  const [erro, setErro] = useState<string | null>(null);

  async function post(body: unknown) {
    setErro(null);
    setOcupado(true);
    try {
      const r = await fetch('/api/rh/consignado', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error ?? `erro ${r.status}`);
      router.refresh();
      return true;
    } catch (e) {
      setErro(e instanceof Error ? e.message : 'erro');
      return false;
    } finally {
      setOcupado(false);
    }
  }

  async function salvar() {
    const v = Number(valor.replace(/\./g, '').replace(',', '.'));
    if (contrato.trim().length < 3) return setErro('Informe o número do contrato.');
    if (!(v > 0)) return setErro('Informe o valor da parcela.');
    const ok = await post({
      acao: 'criar',
      funcionarioId: props.funcionarioId,
      contrato: contrato.trim(),
      valorParcela: v,
      primeiraCompetencia: primeira,
      ultimaCompetencia: ultima || null,
    });
    if (ok) {
      setContrato('');
      setValor('');
      setUltima('');
      setAberto(false);
    }
  }

  async function encerrar(l: ConsignadoLinha) {
    const ult = window.prompt(`Último mês com desconto do contrato ${l.contrato} (AAAA-MM):`, props.mesAtual);
    if (!ult) return;
    await post({ acao: 'encerrar', id: l.id, ultimaCompetencia: ult.trim() });
  }

  const total = props.linhas
    .filter((l) => l.primeiraCompetencia <= props.mesAtual && (!l.ultimaCompetencia || l.ultimaCompetencia >= props.mesAtual))
    .reduce((s, l) => s + l.valorParcela, 0);

  return (
    <div className="space-y-3 text-sm">
      {props.linhas.length === 0 ? (
        <p className="text-slate-500">Nenhum empréstimo consignado lançado.</p>
      ) : (
        <>
          <ul className="divide-y divide-slate-200 rounded border border-slate-200">
            {props.linhas.map((l) => (
              <li key={l.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <div>
                  <div className="font-medium text-slate-800">
                    Contrato {l.contrato} · {brl(l.valorParcela)} por mês
                  </div>
                  <div className="text-xs text-slate-500">
                    Desconta desde {mes(l.primeiraCompetencia)}
                    {l.ultimaCompetencia ? ` até ${mes(l.ultimaCompetencia)}` : ' (sem data pra acabar)'}
                    {l.criadoPor ? ` · lançado por ${l.criadoPor}` : ''}
                  </div>
                </div>
                {props.pode && (
                  <button type="button" disabled={ocupado} onClick={() => encerrar(l)} className="text-xs font-medium text-blue-700 hover:underline disabled:opacity-50">
                    {l.ultimaCompetencia ? 'Mudar o último mês' : 'Encerrar'}
                  </button>
                )}
              </li>
            ))}
          </ul>
          {total > 0 && <p className="text-slate-700">Desconto na folha deste mês: <strong>{brl(total)}</strong>.</p>}
        </>
      )}
      {props.pode && !aberto && (
        <button type="button" onClick={() => setAberto(true)} className="rounded border border-slate-300 px-3 py-1.5 font-medium text-slate-700 hover:bg-slate-50">
          + Lançar empréstimo
        </button>
      )}
      {aberto && (
        <div className="grid gap-2 rounded border border-slate-200 bg-slate-50 p-3 sm:grid-cols-2">
          <label className="block">
            <span className="text-xs text-slate-600">Número do contrato</span>
            <input value={contrato} onChange={(e) => setContrato(e.target.value)} className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5" inputMode="numeric" />
          </label>
          <label className="block">
            <span className="text-xs text-slate-600">Valor da parcela (R$)</span>
            <input value={valor} onChange={(e) => setValor(e.target.value)} className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5" inputMode="decimal" placeholder="0,00" />
          </label>
          <label className="block">
            <span className="text-xs text-slate-600">Primeiro mês com desconto</span>
            <input type="month" value={primeira} onChange={(e) => setPrimeira(e.target.value)} className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5" />
          </label>
          <label className="block">
            <span className="text-xs text-slate-600">Último mês (se souber)</span>
            <input type="month" value={ultima} onChange={(e) => setUltima(e.target.value)} className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5" />
          </label>
          <div className="flex gap-2 sm:col-span-2">
            <button type="button" disabled={ocupado} onClick={salvar} className="rounded bg-blue-700 px-3 py-1.5 font-medium text-white disabled:opacity-50">
              {ocupado ? 'Salvando…' : 'Salvar'}
            </button>
            <button type="button" onClick={() => setAberto(false)} className="rounded border border-slate-300 px-3 py-1.5 text-slate-700">
              Cancelar
            </button>
          </div>
        </div>
      )}
      {erro && <p className="text-red-700">{erro}</p>}
    </div>
  );
}
