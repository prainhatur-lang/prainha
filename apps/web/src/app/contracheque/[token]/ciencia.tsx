'use client';

import { useState } from 'react';

const fmt = (iso: string) =>
  new Date(iso).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

export function BotaoCiencia({ token, jaDeu }: { token: string; jaDeu: string | null }) {
  const [quando, setQuando] = useState<string | null>(jaDeu);
  const [enviando, setEnviando] = useState(false);
  const [erro, setErro] = useState<string | null>(null);

  if (quando) {
    return (
      <p className="rounded-md bg-emerald-50 px-3 py-2 text-sm font-semibold text-emerald-800">
        ✓ Você confirmou o recebimento deste contracheque em {fmt(quando)}.
      </p>
    );
  }

  async function confirmar() {
    setEnviando(true);
    setErro(null);
    try {
      const r = await fetch('/api/contracheque-publico', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, ciencia: true }),
      });
      const j = (await r.json().catch(() => null)) as { cienciaEm?: string; error?: string } | null;
      if (!r.ok || !j?.cienciaEm) throw new Error(j?.error ?? 'não deu para confirmar agora');
      setQuando(j.cienciaEm);
    } catch (e) {
      setErro(e instanceof Error ? e.message : String(e));
    } finally {
      setEnviando(false);
    }
  }

  return (
    <div>
      <p className="mb-2 text-[12px] text-slate-600">
        Ao tocar em “Recebi”, você confirma que recebeu este contracheque e viu as horas registradas no ponto.
      </p>
      <button
        onClick={confirmar}
        disabled={enviando}
        className="w-full rounded-md bg-emerald-600 px-4 py-3 text-base font-bold text-white hover:bg-emerald-700 disabled:opacity-60 sm:w-auto"
      >
        {enviando ? 'Confirmando…' : 'Recebi'}
      </button>
      {erro && <p className="mt-2 text-sm text-rose-700">{erro}</p>}
    </div>
  );
}

export function BotaoImprimirContracheque() {
  return (
    <button onClick={() => window.print()} className="rounded-md border border-slate-300 px-4 py-2 text-sm text-slate-700 hover:bg-slate-50">
      Salvar PDF / imprimir
    </button>
  );
}
