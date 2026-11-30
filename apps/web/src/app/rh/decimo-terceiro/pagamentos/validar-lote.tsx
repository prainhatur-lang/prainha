'use client';

// Validação do dono: o débito de folha apareceu no extrato com o valor do arquivo
// → um clique dá a baixa nas pessoas do lote. A rota confere tudo de novo no servidor.

import { useState } from 'react';
import { useRouter } from 'next/navigation';

export function ValidarLote(props: {
  ano: number;
  parcela: 1 | 2;
  empresa: 'EB' | 'PRAINHA';
  data: string;
  pessoas: number;
  total: string;
}) {
  const router = useRouter();
  const [rodando, setRodando] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; texto: string } | null>(null);
  const dia = props.data.split('-').reverse().join('/');

  async function validar() {
    if (
      !window.confirm(
        `Validar o lote pago?\n\nO débito de folha de ${dia} (${props.total}) é o arquivo do 13º. Vou dar baixa em ${props.pessoas} pessoas com a data ${dia}.`,
      )
    )
      return;
    setRodando(true);
    setMsg(null);
    try {
      const res = await fetch('/api/rh/decimo-terceiro-pagamentos/confirmar-lote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ano: props.ano, parcela: props.parcela, empresa: props.empresa, data: props.data }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) setMsg({ ok: false, texto: j.error ?? `Erro ${res.status}` });
      else {
        setMsg({ ok: true, texto: `Lote validado: ${j.baixadas} pessoas com baixa.` });
        router.refresh();
      }
    } catch (e) {
      setMsg({ ok: false, texto: (e as Error).message });
    } finally {
      setRodando(false);
    }
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <button
        onClick={validar}
        disabled={rodando}
        className="rounded-md bg-emerald-700 px-3 py-1 text-xs font-medium text-white hover:bg-emerald-800 disabled:opacity-50"
      >
        {rodando ? 'Dando baixa…' : `Validar: lote pago — dar baixa em ${props.pessoas} pessoas (${props.total})`}
      </button>
      {msg && <span className={`text-xs ${msg.ok ? 'text-emerald-700' : 'text-red-700'}`}>{msg.texto}</span>}
    </span>
  );
}
