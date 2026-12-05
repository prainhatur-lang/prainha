'use client';

// Ajuda de custo mensal na ficha. Sem valor marcado, a folha do sistema copia o
// da última folha do contador; marcado aqui, vale este (zero = sem ajuda).

import { useState } from 'react';
import { useRouter } from 'next/navigation';

const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

export function AjudaCusto(props: { funcionarioId: string; marcado: number | null; daFolha: number | null; pode: boolean }) {
  const router = useRouter();
  const [valor, setValor] = useState(props.marcado !== null ? props.marcado.toFixed(2).replace('.', ',') : '');
  const [ocupado, setOcupado] = useState(false);
  const [erro, setErro] = useState<string | null>(null);

  async function post(v: number | null) {
    setErro(null);
    setOcupado(true);
    try {
      const r = await fetch('/api/rh/ajuda-custo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ funcionarioId: props.funcionarioId, valor: v }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error ?? `erro ${r.status}`);
      router.refresh();
    } catch (e) {
      setErro(e instanceof Error ? e.message : 'erro');
    } finally {
      setOcupado(false);
    }
  }

  function salvar() {
    const v = Number(valor.replace(/\./g, '').replace(',', '.'));
    if (valor.trim() === '' || Number.isNaN(v) || v < 0) return setErro('Informe o valor (0 = sem ajuda de custo).');
    void post(v);
  }

  return (
    <div className="space-y-3 text-sm">
      <p className="text-slate-600">
        {props.marcado !== null
          ? props.marcado > 0
            ? `Marcado na ficha: ${brl(props.marcado)} por mês. A folha do sistema paga este valor.`
            : 'Marcado na ficha: sem ajuda de custo.'
          : props.daFolha
            ? `Nada marcado na ficha. A folha do sistema usa ${brl(props.daFolha)}, da última folha do contador.`
            : 'Nada marcado na ficha e sem ajuda de custo na última folha do contador: a folha do sistema não paga.'}
      </p>
      {props.pode && (
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1">
            <span className="text-xs text-slate-500">Valor por mês (R$)</span>
            <input
              value={valor}
              onChange={(e) => setValor(e.target.value)}
              inputMode="decimal"
              placeholder="220,00"
              className="w-32 rounded-md border border-slate-300 px-2 py-1.5"
            />
          </label>
          <button
            type="button"
            onClick={salvar}
            disabled={ocupado}
            className="rounded-md bg-slate-900 px-3 py-1.5 text-white disabled:opacity-50"
          >
            Salvar
          </button>
          {props.marcado !== null && (
            <button
              type="button"
              onClick={() => void post(null)}
              disabled={ocupado}
              className="rounded-md border border-slate-300 px-3 py-1.5 text-slate-700 disabled:opacity-50"
            >
              Desmarcar (seguir o contador)
            </button>
          )}
        </div>
      )}
      {erro && <p className="text-red-600">{erro}</p>}
    </div>
  );
}
