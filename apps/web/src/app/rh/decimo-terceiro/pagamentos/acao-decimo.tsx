'use client';

// Botões do fluxo do 13º: o que houve com o arquivo e "recebe em mãos". Cada um
// só registra; o servidor confere tudo de novo (rotas lote e em-maos).

import { useState } from 'react';
import { useRouter } from 'next/navigation';

export interface BotaoDecimo {
  rotulo: string;
  url: string;
  corpo: Record<string, unknown>;
  confirma?: string;
  tom?: 'forte' | 'fraco' | 'link';
}

const CLASSE = {
  forte: 'rounded-lg bg-slate-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-slate-800 disabled:opacity-50',
  fraco: 'rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50',
  link: 'text-[11px] font-medium text-sky-700 underline disabled:opacity-50',
} as const;

export function AcoesDecimo({ botoes }: { botoes: BotaoDecimo[] }) {
  const router = useRouter();
  const [rodando, setRodando] = useState(false);
  const [erro, setErro] = useState('');

  async function clicar(b: BotaoDecimo) {
    if (b.confirma && !window.confirm(b.confirma)) return;
    setRodando(true);
    setErro('');
    try {
      const res = await fetch(b.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b.corpo) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) setErro(j.error ?? `Erro ${res.status}`);
      else router.refresh();
    } catch (e) {
      setErro((e as Error).message);
    } finally {
      setRodando(false);
    }
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      {botoes.map((b) => (
        <button key={b.rotulo} type="button" onClick={() => clicar(b)} disabled={rodando} className={CLASSE[b.tom ?? 'fraco']}>
          {b.rotulo}
        </button>
      ))}
      {erro && <span className="text-xs text-red-700">{erro}</span>}
    </span>
  );
}

/** Depois de gerar o arquivo (download não troca de página), relê a tela: as pessoas passam pra "no arquivo". */
export function FormArquivo({ children, confirma }: { children: React.ReactNode; confirma?: string }) {
  const router = useRouter();
  return (
    <form
      action="/api/rh/decimo-terceiro-inter"
      method="get"
      className="mt-2 flex flex-wrap items-end gap-2"
      onSubmit={(ev) => {
        if (confirma && !window.confirm(confirma)) {
          ev.preventDefault();
          return;
        }
        setTimeout(() => router.refresh(), 4000);
        setTimeout(() => router.refresh(), 10000);
      }}
    >
      {children}
    </form>
  );
}
