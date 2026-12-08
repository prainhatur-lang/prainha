'use client';

// "+ Cadastrar cartão" ao lado da lista de cartões da nota (dono, 08/12/2026:
// "add esse cartão no cadastro e ter opção de cadastrar também"). O cartão
// que não aparece na lista — adicional que não dá nome a fatura, ou débito
// novo — entra aqui e já fica escolhido.

import { useState } from 'react';
import { useRouter } from 'next/navigation';

export interface CartaoCadastroUi {
  banco: string;
  final: string;
  tipo?: 'debito';
  faturaFinal?: string;
}

/** Rótulo do cartão na lista: "Itaú final 4993 (adicional, fatura do 5207)". */
export function rotuloCartao(c: CartaoCadastroUi): string {
  return `${c.banco} final ${c.final}${c.tipo === 'debito' ? ' (débito)' : ''}${
    c.faturaFinal ? ` (adicional, fatura do ${c.faturaFinal})` : ''
  }`;
}

export function CadastrarCartao({
  notaId,
  cartoes,
  contas,
  onCadastrado,
}: {
  notaId: string;
  cartoes: CartaoCadastroUi[];
  contas: { id: string; rotulo: string }[];
  /** Recebe "banco|final" do cartão cadastrado, pra deixar escolhido. */
  onCadastrado: (valor: string) => void;
}) {
  const router = useRouter();
  const [aberto, setAberto] = useState(false);
  const [tipo, setTipo] = useState<'credito' | 'debito'>('credito');
  const [banco, setBanco] = useState('');
  const [final, setFinal] = useState('');
  const [faturaFinal, setFaturaFinal] = useState('');
  const [contaId, setContaId] = useState('');
  const [erro, setErro] = useState<string | null>(null);
  const [salvando, setSalvando] = useState(false);

  const bancos = Array.from(new Set(cartoes.map((c) => c.banco)));
  const normal = (x: string) => x.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
  // Faturas (titulares) do mesmo banco, pra dizer onde o adicional é cobrado.
  const faturasDoBanco = Array.from(
    new Set(
      cartoes
        .filter((c) => c.tipo !== 'debito' && !c.faturaFinal && banco && normal(c.banco) === normal(banco))
        .map((c) => c.final),
    ),
  );

  async function salvar() {
    setErro(null);
    const f = final.replace(/\D/g, '');
    if (!banco.trim() || f.length !== 4) {
      setErro('Informe o banco e os 4 últimos números do cartão.');
      return;
    }
    if (tipo === 'debito' && !contaId) {
      setErro('Escolha a conta de onde o débito sai.');
      return;
    }
    setSalvando(true);
    try {
      const r = await fetch(`/api/nota-compra/${notaId}/cartao/cadastrar`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          tipo,
          banco: banco.trim(),
          final: f,
          faturaFinal: tipo === 'credito' && faturaFinal ? faturaFinal : null,
          contaBancariaId: tipo === 'debito' ? contaId : null,
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setErro(d.error ?? `HTTP ${r.status}`);
        return;
      }
      onCadastrado(`${d.cartao.banco}|${d.cartao.final}`);
      setAberto(false);
      setBanco('');
      setFinal('');
      setFaturaFinal('');
      setContaId('');
      router.refresh();
    } catch (e) {
      setErro((e as Error).message);
    } finally {
      setSalvando(false);
    }
  }

  if (!aberto) {
    return (
      <button
        type="button"
        onClick={() => setAberto(true)}
        className="text-[11px] font-medium text-violet-700 underline hover:text-violet-900"
      >
        + Cadastrar cartão
      </button>
    );
  }

  return (
    <div className="w-full rounded-md border border-violet-200 bg-white p-2">
      <div className="mb-1 text-[11px] font-semibold text-violet-900">Cadastrar cartão da empresa</div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-[11px] text-slate-600">
          Tipo
          <select
            value={tipo}
            onChange={(e) => setTipo(e.target.value as 'credito' | 'debito')}
            className="mt-0.5 block rounded-md border border-slate-300 px-2 py-1 text-xs"
          >
            <option value="credito">Crédito</option>
            <option value="debito">Débito</option>
          </select>
        </label>
        <label className="text-[11px] text-slate-600">
          Banco
          <input
            list={`bancos-cartao-${notaId}`}
            value={banco}
            onChange={(e) => setBanco(e.target.value)}
            placeholder="Itaú"
            className="mt-0.5 block w-28 rounded-md border border-slate-300 px-2 py-1 text-xs"
          />
          <datalist id={`bancos-cartao-${notaId}`}>
            {bancos.map((b) => (
              <option key={b} value={b} />
            ))}
          </datalist>
        </label>
        <label className="text-[11px] text-slate-600">
          Final (4 números)
          <input
            inputMode="numeric"
            maxLength={4}
            value={final}
            onChange={(e) => setFinal(e.target.value.replace(/\D/g, '').slice(0, 4))}
            placeholder="4993"
            className="mt-0.5 block w-20 rounded-md border border-slate-300 px-2 py-1 font-mono text-xs"
          />
        </label>
        {tipo === 'credito' ? (
          <label className="text-[11px] text-slate-600">
            Cobrado na fatura
            <select
              value={faturaFinal}
              onChange={(e) => setFaturaFinal(e.target.value)}
              className="mt-0.5 block rounded-md border border-slate-300 px-2 py-1 text-xs"
            >
              <option value="">dele mesmo</option>
              {faturasDoBanco.map((f) => (
                <option key={f} value={f}>
                  do final {f} (é adicional)
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label className="text-[11px] text-slate-600">
            Sai da conta
            <select
              value={contaId}
              onChange={(e) => setContaId(e.target.value)}
              className="mt-0.5 block max-w-[16rem] rounded-md border border-slate-300 px-2 py-1 text-xs"
            >
              <option value="">-- escolha --</option>
              {contas.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.rotulo}
                </option>
              ))}
            </select>
          </label>
        )}
        <button
          type="button"
          onClick={() => void salvar()}
          disabled={salvando}
          className="rounded-md border border-violet-700 bg-violet-600 px-3 py-1 text-xs font-medium text-white hover:bg-violet-700 disabled:opacity-50"
        >
          {salvando ? 'Cadastrando…' : 'Cadastrar'}
        </button>
        <button
          type="button"
          onClick={() => setAberto(false)}
          disabled={salvando}
          className="rounded-md border border-slate-300 bg-white px-3 py-1 text-xs hover:bg-slate-50"
        >
          Cancelar
        </button>
      </div>
      {erro && <p className="mt-1 text-[11px] text-rose-700">{erro}</p>}
    </div>
  );
}
