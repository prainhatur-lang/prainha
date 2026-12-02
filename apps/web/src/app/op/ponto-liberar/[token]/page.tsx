// Ponto fora da escala (02/12/2026) — página PÚBLICA do link que o gerente
// recebe no WhatsApp: /op/ponto-liberar/<token>. Mostra quem bateu, a hora e
// a escala, e dois botões: Liberar / Recusar. Quem grava é /api/ponto-liberar.
import type { Metadata } from 'next';
import { lerPendencia, textoDetalhe, textoEfeito } from '@/lib/rh/ponto-escala';
import { LiberarCliente } from './liberar-cliente';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Liberar ponto', robots: { index: false, follow: false } };

export default async function PontoLiberarPage(props: { params: Promise<{ token: string }> }) {
  const { token: bruto } = await props.params;
  // botão de URL dinâmica da Meta pode anexar o prefixo {{1}}
  const token = decodeURIComponent(bruto).replace(/^\{\{\d+\}\}/, '').trim().toLowerCase();
  const p = /^[0-9a-f]{32}$/.test(token) ? await lerPendencia({ token }) : null;

  if (!p) {
    return (
      <main className="mx-auto min-h-screen max-w-md bg-slate-50 px-5 py-10">
        <h1 className="text-lg font-semibold text-slate-800">Ponto pendente</h1>
        <p className="mt-3 text-sm text-slate-600">Não achei esse ponto. O link pode estar errado ou o ponto foi apagado.</p>
      </main>
    );
  }

  const dia = `${p.dia.slice(8, 10)}/${p.dia.slice(5, 7)}/${p.dia.slice(0, 4)}`;
  return (
    <main className="mx-auto min-h-screen max-w-md bg-slate-50 px-5 py-8">
      <div className="rounded-xl border-2 border-red-300 bg-red-50 p-4">
        <div className="text-xs font-semibold uppercase tracking-wide text-red-700">⚠️ Ponto fora da escala · {p.casa}</div>
        <div className="mt-2 text-xl font-bold text-slate-900">{p.nome}</div>
        <div className="mt-1 text-sm text-slate-700">
          {textoDetalhe(p)} — dia {dia}.
        </div>
      </div>
      <p className="mt-4 text-sm text-slate-600">{textoEfeito(p)}</p>
      <LiberarCliente
        token={p.token}
        statusInicial={p.status}
        decididoNome={p.decididoNome}
        decididoEm={p.decididoEm}
      />
    </main>
  );
}
