'use client';

import { useEffect, useState } from 'react';

type Status = 'pendente' | 'liberado' | 'recusado' | 'troca';

const CHAVE_NOME = 'ponto_liberar_nome';

export function LiberarCliente(props: {
  token: string;
  statusInicial: Status;
  decididoNome: string | null;
  decididoEm: string | null;
}) {
  const [status, setStatus] = useState<Status>(props.statusInicial);
  const [quem, setQuem] = useState<{ nome: string | null; em: string | null }>({
    nome: props.decididoNome,
    em: props.decididoEm,
  });
  const [nome, setNome] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [erro, setErro] = useState<string | null>(null);
  const [mudar, setMudar] = useState(false);

  useEffect(() => {
    try {
      const salvo = localStorage.getItem(CHAVE_NOME);
      if (salvo) setNome(salvo);
    } catch {}
  }, []);

  async function decidir(decisao: 'liberado' | 'recusado') {
    setErro(null);
    if (nome.trim().length < 2) {
      setErro('Escreva seu nome antes.');
      return;
    }
    setEnviando(true);
    try {
      const r = await fetch('/api/ponto-liberar', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: props.token, decisao, nome: nome.trim() }),
      });
      const j = (await r.json().catch(() => ({}))) as {
        ok?: boolean;
        erro?: string;
        status?: Status;
        decididoNome?: string | null;
        decididoEm?: string | null;
      };
      if (!r.ok || !j.ok) {
        setErro(j.erro ?? 'Não deu certo. Tente de novo.');
        if (j.status) setStatus(j.status);
        return;
      }
      try {
        localStorage.setItem(CHAVE_NOME, nome.trim());
      } catch {}
      setStatus(j.status ?? decisao);
      setQuem({ nome: j.decididoNome ?? nome.trim(), em: j.decididoEm ?? null });
      setMudar(false);
    } catch {
      setErro('Sem conexão. Tente de novo.');
    } finally {
      setEnviando(false);
    }
  }

  if (status === 'troca') {
    return (
      <div className="mt-6 rounded-lg border border-sky-200 bg-sky-50 p-4 text-sm text-sky-800">
        🔁 Resolvido pela troca de turno — não precisa liberar.
      </div>
    );
  }

  const decidido = status === 'liberado' || status === 'recusado';
  return (
    <div className="mt-6 space-y-4">
      {decidido && (
        <div
          className={`rounded-lg border p-4 text-base font-semibold ${
            status === 'liberado' ? 'border-emerald-300 bg-emerald-50 text-emerald-800' : 'border-red-300 bg-red-50 text-red-800'
          }`}
        >
          {status === 'liberado' ? '✅ LIBERADO' : '❌ RECUSADO'}
          {quem.nome ? <span className="font-normal"> por {quem.nome}</span> : null}
          {quem.em ? <span className="font-normal"> em {quem.em}</span> : null}
        </div>
      )}
      {decidido && !mudar ? (
        <button type="button" onClick={() => setMudar(true)} className="text-sm text-slate-500 underline">
          Mudar a decisão
        </button>
      ) : (
        <>
          <label className="block">
            <span className="text-sm font-medium text-slate-700">Seu nome</span>
            <input
              value={nome}
              onChange={(e) => setNome(e.target.value)}
              placeholder="Quem está decidindo"
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-3 text-base"
            />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <button
              type="button"
              disabled={enviando || status === 'liberado'}
              onClick={() => decidir('liberado')}
              className="rounded-xl bg-emerald-600 px-4 py-4 text-lg font-bold text-white disabled:opacity-40"
            >
              ✅ Liberar
            </button>
            <button
              type="button"
              disabled={enviando || status === 'recusado'}
              onClick={() => decidir('recusado')}
              className="rounded-xl bg-red-600 px-4 py-4 text-lg font-bold text-white disabled:opacity-40"
            >
              ❌ Recusar
            </button>
          </div>
        </>
      )}
      {erro && <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">{erro}</div>}
    </div>
  );
}
