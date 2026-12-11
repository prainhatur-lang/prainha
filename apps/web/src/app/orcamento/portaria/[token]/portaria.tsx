'use client';

// Lista da portaria: busca pelo nome, toque no nome → confirma → entrou.
// Quem já entrou fica cinza com a hora (e não entra de novo). Nome repetido
// mostra o aviso pra conferir o CPF. Atualiza a cada 10 s (dois aparelhos).

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { LinhaPortaria } from '@/lib/orcamento-adesao';

const norm = (s: string) =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

const chaveNome = (s: string) => {
  const p = norm(s).split(' ');
  return p.length <= 1 ? p[0] ?? '' : `${p[0]} ${p[p.length - 1]}`;
};

const hora = (iso: string) =>
  new Date(iso).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });

export function Portaria({ token, inicial }: { token: string; inicial: LinhaPortaria[] }) {
  const [linhas, setLinhas] = useState(inicial);
  const [busca, setBusca] = useState('');
  const [aba, setAba] = useState<'faltam' | 'entraram'>('faltam');
  const [sel, setSel] = useState<LinhaPortaria | null>(null);
  const [desfazer, setDesfazer] = useState<LinhaPortaria | null>(null);
  const [enviando, setEnviando] = useState(false);
  const [aviso, setAviso] = useState<{ tipo: 'ok' | 'erro'; texto: string } | null>(null);

  const recarregar = useCallback(async () => {
    try {
      const r = await fetch(`/api/orcamento/portaria/${token}`, { cache: 'no-store' });
      const d = await r.json();
      if (r.ok && Array.isArray(d.linhas)) setLinhas(d.linhas);
    } catch {
      // sem rede: segue com o que tem
    }
  }, [token]);

  useEffect(() => {
    const t = setInterval(recarregar, 10_000);
    return () => clearInterval(t);
  }, [recarregar]);

  useEffect(() => {
    if (!aviso) return;
    const t = setTimeout(() => setAviso(null), 4000);
    return () => clearTimeout(t);
  }, [aviso]);

  const repetidos = useMemo(() => {
    const n = new Map<string, number>();
    for (const l of linhas) n.set(chaveNome(l.nome), (n.get(chaveNome(l.nome)) ?? 0) + 1);
    return n;
  }, [linhas]);

  const pagos = linhas.filter((l) => l.status === 'pago');
  const entraram = linhas.filter((l) => l.chegouEm);
  const faltam = pagos.filter((l) => !l.chegouEm);

  const q = norm(busca);
  const visiveis = linhas
    .filter((l) => (aba === 'entraram' ? !!l.chegouEm : !l.chegouEm))
    .filter((l) => !q || norm(l.nome).includes(q) || l.telFinal.includes(q))
    .sort((a, b) =>
      aba === 'entraram'
        ? (b.chegouEm ?? '').localeCompare(a.chegouEm ?? '')
        : a.status !== b.status
          ? a.status === 'pago' ? -1 : 1
          : a.nome.localeCompare(b.nome, 'pt-BR'),
    );

  async function enviar(l: LinhaPortaria, acao: 'entrar' | 'desfazer', obs?: string) {
    setEnviando(true);
    try {
      const r = await fetch(`/api/orcamento/portaria/${token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inscricaoId: l.id, acao, obs }),
      });
      const d = await r.json().catch(() => null);
      if (Array.isArray(d?.linhas)) setLinhas(d.linhas);
      if (r.ok) {
        setAviso({ tipo: 'ok', texto: acao === 'entrar' ? `✅ ${l.nome} entrou` : `Entrada de ${l.nome} desfeita` });
        if (acao === 'entrar') setBusca('');
      } else if (d?.motivo === 'ja_entrou') {
        setAviso({ tipo: 'erro', texto: `⛔ ${l.nome} JÁ ENTROU${d.chegouEm ? ` às ${hora(d.chegouEm)}` : ''}` });
      } else if (d?.motivo === 'nao_pagou') {
        setAviso({ tipo: 'erro', texto: `${l.nome} não pagou pelo link.` });
      } else {
        setAviso({ tipo: 'erro', texto: d?.error ?? 'Não consegui gravar. Tente de novo.' });
      }
    } catch {
      setAviso({ tipo: 'erro', texto: 'Sem conexão. Tente de novo.' });
    } finally {
      setEnviando(false);
      setSel(null);
      setDesfazer(null);
    }
  }

  return (
    <div className="mt-3">
      <div className="grid grid-cols-3 gap-2 text-center">
        <div className="rounded-md bg-emerald-50 p-2">
          <p className="text-2xl font-bold text-emerald-700">{entraram.length}</p>
          <p className="text-[11px] text-emerald-800">entraram</p>
        </div>
        <div className="rounded-md bg-sky-50 p-2">
          <p className="text-2xl font-bold text-sky-700">{faltam.length}</p>
          <p className="text-[11px] text-sky-800">pagos que faltam</p>
        </div>
        <div className="rounded-md bg-white p-2">
          <p className="text-2xl font-bold text-slate-700">{pagos.length}</p>
          <p className="text-[11px] text-slate-600">pagaram</p>
        </div>
      </div>

      <input
        type="search"
        value={busca}
        onChange={(e) => setBusca(e.target.value)}
        placeholder="Buscar pelo nome…"
        className="mt-3 w-full rounded-lg border border-slate-300 bg-white px-4 py-3 text-base"
        autoComplete="off"
      />

      <div className="mt-2 flex gap-2">
        {(['faltam', 'entraram'] as const).map((a) => (
          <button
            key={a}
            type="button"
            onClick={() => setAba(a)}
            className={`flex-1 rounded-md px-3 py-2 text-sm font-semibold ${
              aba === a ? 'bg-slate-900 text-white' : 'bg-white text-slate-700'
            }`}
          >
            {a === 'faltam' ? `Faltam entrar (${linhas.length - entraram.length})` : `Já entraram (${entraram.length})`}
          </button>
        ))}
      </div>

      {aviso && (
        <p
          className={`mt-3 rounded-md px-3 py-3 text-center text-base font-semibold ${
            aviso.tipo === 'ok' ? 'bg-emerald-600 text-white' : 'bg-red-600 text-white'
          }`}
        >
          {aviso.texto}
        </p>
      )}

      <ul className="mt-3 space-y-2">
        {visiveis.length === 0 && (
          <li className="rounded-md bg-white p-4 text-center text-sm text-slate-500">
            {q ? 'Ninguém com esse nome na lista.' : aba === 'faltam' ? 'Todo mundo já entrou.' : 'Ninguém entrou ainda.'}
          </li>
        )}
        {visiveis.map((l) => {
          const pago = l.status === 'pago';
          const repetido = (repetidos.get(chaveNome(l.nome)) ?? 0) > 1;
          return (
            <li key={l.id}>
              <button
                type="button"
                onClick={() => (l.chegouEm ? setDesfazer(l) : setSel(l))}
                className={`flex w-full items-center gap-3 rounded-lg border px-4 py-3 text-left ${
                  l.chegouEm
                    ? 'border-slate-200 bg-slate-50 text-slate-500'
                    : pago
                      ? 'border-slate-200 bg-white active:bg-emerald-50'
                      : 'border-amber-300 bg-amber-50'
                }`}
              >
                <span className="text-xl">{l.chegouEm ? '✅' : pago ? '⬜' : '⚠️'}</span>
                <span className="min-w-0 flex-1">
                  <span className={`block text-base font-semibold ${l.chegouEm ? 'line-through' : 'text-slate-900'}`}>
                    {l.nome}
                  </span>
                  <span className="block text-xs text-slate-500">
                    CPF {l.cpfMascara} · cel. final {l.telFinal}
                    {repetido && <span className="ml-1 font-semibold text-red-600">· nome repetido, confira o CPF</span>}
                  </span>
                  {!pago && !l.chegouEm && (
                    <span className="block text-xs font-semibold text-amber-800">Não pagou pelo link — cobrar no caixa</span>
                  )}
                </span>
                <span className="text-right text-xs">
                  {l.chegouEm ? (
                    <>
                      entrou {hora(l.chegouEm)}
                      {l.chegouObs ? <span className="block">{l.chegouObs}</span> : null}
                    </>
                  ) : pago ? (
                    <span className="rounded-md bg-emerald-600 px-3 py-2 text-sm font-semibold text-white">Entrou</span>
                  ) : null}
                </span>
              </button>
            </li>
          );
        })}
      </ul>

      {sel && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-3 sm:items-center" onClick={() => !enviando && setSel(null)}>
          <div className="w-full max-w-md rounded-xl bg-white p-5" onClick={(e) => e.stopPropagation()}>
            <p className="text-xs uppercase tracking-wide text-slate-400">Confirmar entrada</p>
            <p className="mt-1 text-xl font-bold text-slate-900">{sel.nome}</p>
            <p className="text-sm text-slate-600">
              CPF {sel.cpfMascara} · cel. final {sel.telFinal}
            </p>
            {sel.status !== 'pago' && (
              <p className="mt-3 rounded-md bg-amber-50 p-3 text-sm text-amber-900">
                Esta pessoa se inscreveu mas <b>não pagou pelo link</b>. Só dê entrada depois de receber no caixa.
              </p>
            )}
            <div className="mt-4 flex gap-2">
              <button type="button" onClick={() => setSel(null)} disabled={enviando} className="flex-1 rounded-lg bg-slate-100 py-3 font-semibold text-slate-700">
                Voltar
              </button>
              <button
                type="button"
                disabled={enviando}
                onClick={() => enviar(sel, 'entrar', sel.status === 'pago' ? undefined : 'pagou no caixa')}
                className="flex-1 rounded-lg bg-emerald-600 py-3 font-semibold text-white disabled:opacity-50"
              >
                {enviando ? 'Gravando…' : sel.status === 'pago' ? 'Entrou ✅' : 'Recebi no caixa — entrou'}
              </button>
            </div>
          </div>
        </div>
      )}

      {desfazer && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-3 sm:items-center" onClick={() => !enviando && setDesfazer(null)}>
          <div className="w-full max-w-md rounded-xl bg-white p-5" onClick={(e) => e.stopPropagation()}>
            <p className="text-lg font-bold text-red-700">⛔ {desfazer.nome} já entrou</p>
            <p className="text-sm text-slate-600">
              Entrada às {desfazer.chegouEm ? hora(desfazer.chegouEm) : '—'}
              {desfazer.chegouObs ? ` (${desfazer.chegouObs})` : ''}. Se alguém está chegando com esse nome agora, confira o
              CPF ({desfazer.cpfMascara}).
            </p>
            <div className="mt-4 flex gap-2">
              <button type="button" onClick={() => setDesfazer(null)} disabled={enviando} className="flex-1 rounded-lg bg-slate-900 py-3 font-semibold text-white">
                Ok
              </button>
              <button
                type="button"
                disabled={enviando}
                onClick={() => enviar(desfazer, 'desfazer')}
                className="flex-1 rounded-lg bg-slate-100 py-3 text-sm font-semibold text-slate-600"
              >
                Marquei por engano — desfazer
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
