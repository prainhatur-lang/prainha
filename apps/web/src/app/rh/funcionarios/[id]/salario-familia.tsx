'use client';

// Filhos com direito a salário-família na ficha (dono 04/12/2026). Marcou aqui,
// a folha do sistema segue por esta lista: cada filho com menos de 14 anos no
// mês (ou inválido) é uma cota. Sem nada marcado, segue a rubrica 995 do
// contador ou a ficha de admissão, como antes.

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { cotasDosFilhos, filhoContaNoMes, type FilhoSalarioFamilia } from '@/lib/rh/salario-familia';

const dataBr = (ymd: string) => ymd.split('-').reverse().join('/');

export function SalarioFamilia(props: {
  funcionarioId: string;
  /** null = nada marcado na ficha. */
  filhos: FilhoSalarioFamilia[] | null;
  pode: boolean;
  mesAtual: string;
  /** O que a folha deste mês usa hoje. */
  hoje: { cotas: number; valorCota: number; origem: 'contador' | 'ficha' | 'cadastro' } | null;
  /** Texto livre "Filhos ou dependentes" da ficha de admissão, pra consulta. */
  dependentesAdmissao: string | null;
  teto: number;
}) {
  const router = useRouter();
  const [editando, setEditando] = useState(false);
  const [linhas, setLinhas] = useState<FilhoSalarioFamilia[]>(props.filhos ?? []);
  const [ocupado, setOcupado] = useState(false);
  const [erro, setErro] = useState<string | null>(null);

  async function enviar(filhos: FilhoSalarioFamilia[] | null) {
    setErro(null);
    setOcupado(true);
    try {
      const r = await fetch('/api/rh/salario-familia', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ funcionarioId: props.funcionarioId, filhos }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error ?? `erro ${r.status}`);
      setEditando(false);
      router.refresh();
    } catch (e) {
      setErro(e instanceof Error ? e.message : 'erro');
    } finally {
      setOcupado(false);
    }
  }

  function salvar() {
    const limpas = linhas.map((l) => ({ ...l, nome: l.nome.trim() })).filter((l) => l.nome || l.nascimento);
    for (const l of limpas) {
      if (l.nome.length < 2) return setErro('Informe o nome de cada filho.');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(l.nascimento)) return setErro(`Informe a data de nascimento de ${l.nome}.`);
    }
    void enviar(limpas);
  }

  function desmarcar() {
    if (!window.confirm('Tirar os filhos marcados na ficha? A folha volta a seguir a folha do contador (rubrica 995) ou a ficha de admissão.')) return;
    void enviar(null);
  }

  const muda = (i: number, campo: Partial<FilhoSalarioFamilia>) => setLinhas((ls) => ls.map((l, k) => (k === i ? { ...l, ...campo } : l)));
  const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  const origemTexto = { contador: 'pela folha do contador (rubrica 995)', ficha: 'pela ficha de admissão', cadastro: 'pelos filhos marcados aqui' } as const;

  return (
    <div className="space-y-3 text-sm">
      <p className="text-slate-700">
        {props.hoje ? (
          <>
            Na folha deste mês: <strong>{props.hoje.cotas} cota{props.hoje.cotas > 1 ? 's' : ''}</strong> ({brl(props.hoje.cotas * props.hoje.valorCota)}), {origemTexto[props.hoje.origem]}.
          </>
        ) : (
          <>Na folha deste mês: <strong>sem salário-família</strong>.</>
        )}{' '}
        <span className="text-slate-500">Só recebe quem tem remuneração do mês até {brl(props.teto)}.</span>
      </p>

      {!editando && props.filhos !== null && (
        props.filhos.length === 0 ? (
          <p className="text-slate-500">Marcado na ficha: nenhum filho com direito.</p>
        ) : (
          <ul className="divide-y divide-slate-200 rounded border border-slate-200">
            {props.filhos.map((f, i) => {
              const conta = filhoContaNoMes(f, props.mesAtual);
              return (
                <li key={i} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                  <div>
                    <span className="font-medium text-slate-800">{f.nome}</span>
                    <span className="text-slate-500"> · nasceu em {dataBr(f.nascimento)}{f.invalido ? ' · inválido' : ''}</span>
                  </div>
                  <span className={conta ? 'text-xs font-medium text-emerald-700' : 'text-xs text-slate-500'}>
                    {conta ? 'conta neste mês' : 'não conta: já fez 14 anos'}
                  </span>
                </li>
              );
            })}
          </ul>
        )
      )}

      {!editando && props.filhos === null && (
        <p className="text-slate-500">Nenhum filho marcado na ficha: a folha segue a folha do contador ou a ficha de admissão.</p>
      )}

      {props.dependentesAdmissao && (
        <p className="rounded bg-slate-50 px-3 py-2 text-xs text-slate-600">
          Na ficha de admissão a pessoa informou: <span className="whitespace-pre-wrap font-medium">{props.dependentesAdmissao}</span>
        </p>
      )}

      {editando && (
        <div className="space-y-2 rounded border border-slate-200 bg-slate-50 p-3">
          {linhas.length === 0 && <p className="text-xs text-slate-600">Sem filho na lista. Salvar assim marca que a pessoa não tem filho com direito.</p>}
          {linhas.map((l, i) => (
            <div key={i} className="flex flex-wrap items-end gap-2">
              <label className="block min-w-48 flex-1">
                <span className="text-xs text-slate-600">Nome do filho</span>
                <input value={l.nome} onChange={(e) => muda(i, { nome: e.target.value })} className="mt-1 w-full rounded border border-slate-300 bg-white px-2 py-1.5" />
              </label>
              <label className="block">
                <span className="text-xs text-slate-600">Nascimento</span>
                <input type="date" value={l.nascimento} onChange={(e) => muda(i, { nascimento: e.target.value })} className="mt-1 block rounded border border-slate-300 bg-white px-2 py-1.5" />
              </label>
              <label className="flex items-center gap-1.5 pb-2 text-xs text-slate-600">
                <input type="checkbox" checked={!!l.invalido} onChange={(e) => muda(i, { invalido: e.target.checked })} />
                Inválido (sem limite de idade)
              </label>
              <button type="button" onClick={() => setLinhas((ls) => ls.filter((_, k) => k !== i))} className="pb-2 text-xs font-medium text-red-700 hover:underline">
                Tirar
              </button>
            </div>
          ))}
          <button type="button" onClick={() => setLinhas((ls) => [...ls, { nome: '', nascimento: '' }])} className="text-xs font-medium text-blue-700 hover:underline">
            + Outro filho
          </button>
          <p className="text-xs text-slate-600">
            Com essa lista, a folha deste mês paga {cotasDosFilhos(linhas, props.mesAtual)} cota(s). Conta o filho com menos de 14 anos; o contador precisa ter a certidão de nascimento.
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={ocupado} onClick={salvar} className="rounded bg-slate-900 px-3 py-1.5 font-medium text-white hover:bg-slate-800 disabled:opacity-50">
              {ocupado ? 'Salvando…' : 'Salvar'}
            </button>
            <button type="button" disabled={ocupado} onClick={() => { setEditando(false); setLinhas(props.filhos ?? []); setErro(null); }} className="rounded border border-slate-300 px-3 py-1.5 font-medium text-slate-700 hover:bg-white disabled:opacity-50">
              Cancelar
            </button>
          </div>
        </div>
      )}

      {erro && <p className="text-red-700">{erro}</p>}

      {props.pode && !editando && (
        <div className="flex flex-wrap gap-3">
          <button
            type="button"
            onClick={() => { setLinhas(props.filhos && props.filhos.length > 0 ? props.filhos : [{ nome: '', nascimento: '' }]); setEditando(true); }}
            className="rounded border border-slate-300 px-3 py-1.5 font-medium text-slate-700 hover:bg-slate-50"
          >
            {props.filhos === null ? '+ Marcar filhos' : 'Alterar filhos'}
          </button>
          {props.filhos !== null && (
            <button type="button" disabled={ocupado} onClick={desmarcar} className="text-xs font-medium text-slate-600 hover:underline disabled:opacity-50">
              Desmarcar (voltar a seguir o contador)
            </button>
          )}
        </div>
      )}
    </div>
  );
}
