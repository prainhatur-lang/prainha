'use client';

// Evento POR ADESÃO (escondido na impressão): liga o link do evento, define o
// valor por pessoa e o WhatsApp da responsável, e mostra quem pagou × quem só
// se inscreveu. O link do painel é o que a responsável usa pra acompanhar.

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { brl } from '@/lib/format';
import type { ResumoAdesao } from '@/lib/orcamento-adesao';
import { ListaAdesao } from './lista-adesao';

interface Props {
  id: string;
  podeEditar: boolean;
  filialNome: string;
  ativo: boolean;
  titulo: string | null;
  tituloPadrao: string;
  valor: number | null;
  valorPessoa: number | null;
  whatsapp: string | null;
  limite: number | null;
  encerrada: boolean;
  linkInscricao: string | null;
  linkPainel: string | null;
  /** Portaria do caixa: toca no nome de quem chega (11/12/2026). */
  linkPortaria?: string | null;
  resumo: ResumoAdesao | null;
}

export function AdesaoBox(p: Props) {
  const router = useRouter();
  const [titulo, setTitulo] = useState(p.titulo ?? '');
  const [valor, setValor] = useState(p.valor != null ? String(p.valor).replace('.', ',') : '');
  const [whatsapp, setWhatsapp] = useState(p.whatsapp ?? '');
  const [limite, setLimite] = useState(p.limite != null ? String(p.limite) : '');
  const [salvando, setSalvando] = useState(false);
  const [erro, setErro] = useState<string | null>(null);
  const [ok, setOk] = useState(false);
  const [copiado, setCopiado] = useState<string | null>(null);

  async function patch(body: Record<string, unknown>) {
    setErro(null);
    setOk(false);
    setSalvando(true);
    try {
      const r = await fetch(`/api/orcamentos/${p.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        setErro(d?.error ?? 'Não consegui salvar.');
        return false;
      }
      setOk(true);
      router.refresh();
      return true;
    } finally {
      setSalvando(false);
    }
  }

  function campos(): Record<string, unknown> | null {
    const v = valor.trim() ? Number(valor.replace(/\./g, '').replace(',', '.')) : null;
    if (v != null && (!Number.isFinite(v) || v < 1)) {
      setErro('Valor por pessoa inválido.');
      return null;
    }
    const l = limite.trim() ? Number(limite) : null;
    if (l != null && (!Number.isInteger(l) || l < 1)) {
      setErro('Limite de vagas inválido.');
      return null;
    }
    return { adesaoTitulo: titulo, adesaoValor: v, adesaoWhatsapp: whatsapp, adesaoLimite: l };
  }

  async function copiar(qual: string, url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopiado(qual);
      setTimeout(() => setCopiado(null), 2000);
    } catch {
      prompt('Copia o link:', url);
    }
  }

  const valorEfetivo = p.valor ?? p.valorPessoa;
  const nomeEvento = p.titulo?.trim() || p.tituloPadrao;
  const campo = 'mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:border-slate-500 focus:outline-none';
  const botao = 'rounded-md border border-slate-300 px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-50';

  const waConvite = p.linkInscricao
    ? `https://wa.me/?text=${encodeURIComponent(
        `${nomeEvento} — ${p.filialNome} 🌊\n\nPra garantir sua presença${
          valorEfetivo != null ? ` (${brl(valorEfetivo)} por pessoa, via Pix)` : ''
        }, é só acessar:\n${p.linkInscricao}`,
      )}`
    : null;
  const waPainel = p.linkPainel
    ? `https://wa.me/${p.whatsapp ? `55${p.whatsapp}` : ''}?text=${encodeURIComponent(
        `Controle do evento "${nomeEvento}": aqui você acompanha quem já pagou e quem se inscreveu e ainda não pagou.\n${p.linkPainel}`,
      )}`
    : null;

  if (!p.ativo && !p.podeEditar) return null;

  return (
    <div className="mx-auto mt-6 max-w-4xl rounded-lg border border-slate-200 bg-white p-4 print:hidden">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-sm font-semibold text-slate-900">Evento por adesão (cada pessoa paga a sua parte)</p>
          <p className="mt-0.5 text-xs text-slate-500">
            Um link do evento: a pessoa informa CPF e celular, o sistema busca o nome, ela paga o Pix e fica
            validada.
          </p>
        </div>
        {p.podeEditar && !p.ativo && (
          <button
            type="button"
            disabled={salvando}
            onClick={() => {
              const c = campos();
              if (c) void patch({ ...c, adesao: true });
            }}
            className="rounded-md bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
          >
            {salvando ? 'Um instante…' : 'Gerar link do evento'}
          </button>
        )}
      </div>

      {p.podeEditar && (
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <label className="block text-xs font-medium text-slate-600">
            Nome do evento (aparece pro convidado)
            <input value={titulo} onChange={(e) => setTitulo(e.target.value)} placeholder={p.tituloPadrao} className={campo} />
          </label>
          <label className="block text-xs font-medium text-slate-600">
            Valor por pessoa (R$)
            <input
              value={valor}
              onChange={(e) => setValor(e.target.value)}
              inputMode="decimal"
              placeholder={p.valorPessoa != null ? `${String(p.valorPessoa.toFixed(2)).replace('.', ',')} (do orçamento)` : '0,00'}
              className={campo}
            />
          </label>
          <label className="block text-xs font-medium text-slate-600">
            WhatsApp da responsável (recebe a lista a cada inscrição e pagamento)
            <input
              value={whatsapp}
              onChange={(e) => setWhatsapp(e.target.value)}
              inputMode="tel"
              placeholder="(79) 99999-9999"
              className={campo}
            />
          </label>
          <label className="block text-xs font-medium text-slate-600">
            Limite de vagas (opcional)
            <input value={limite} onChange={(e) => setLimite(e.target.value)} inputMode="numeric" placeholder="sem limite" className={campo} />
          </label>
        </div>
      )}

      {erro && <p className="mt-2 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700">{erro}</p>}

      {p.podeEditar && p.ativo && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={salvando}
            onClick={() => {
              const c = campos();
              if (c) void patch(c);
            }}
            className="rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 disabled:opacity-50"
          >
            {salvando ? 'Salvando…' : 'Salvar'}
          </button>
          <button type="button" disabled={salvando} onClick={() => void patch({ adesaoEncerrada: !p.encerrada })} className={botao}>
            {p.encerrada ? 'Reabrir inscrições' : 'Encerrar inscrições'}
          </button>
          <button
            type="button"
            disabled={salvando}
            onClick={() => {
              if (confirm('Desligar a adesão? O link para de funcionar (as inscrições ficam guardadas).')) {
                void patch({ adesao: false });
              }
            }}
            className={botao}
          >
            Desligar adesão
          </button>
          {ok && <span className="text-xs text-emerald-700">✓ salvo</span>}
          {p.encerrada && <span className="text-xs text-amber-700">Inscrições encerradas</span>}
        </div>
      )}

      {p.ativo && valorEfetivo == null && (
        <p className="mt-3 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800">
          Falta o valor por pessoa — sem ele o link não gera o Pix.
        </p>
      )}

      {p.ativo && p.linkInscricao && p.linkPainel && (
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <div className="rounded-md bg-slate-50 p-3">
            <p className="text-xs font-semibold text-slate-700">Link de inscrição (pros convidados)</p>
            <p className="mt-1 break-all font-mono text-[11px] text-slate-500">{p.linkInscricao}</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" onClick={() => copiar('i', p.linkInscricao!)} className={botao}>
                {copiado === 'i' ? '✓ Copiado' : 'Copiar'}
              </button>
              {waConvite && (
                <a href={waConvite} target="_blank" rel="noreferrer" className={botao}>
                  Enviar no WhatsApp
                </a>
              )}
              <a href={p.linkInscricao} target="_blank" rel="noreferrer" className={botao}>
                Abrir
              </a>
            </div>
          </div>
          <div className="rounded-md bg-slate-50 p-3">
            <p className="text-xs font-semibold text-slate-700">Painel da responsável (quem pagou × quem falta)</p>
            <p className="mt-1 break-all font-mono text-[11px] text-slate-500">{p.linkPainel}</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" onClick={() => copiar('p', p.linkPainel!)} className={botao}>
                {copiado === 'p' ? '✓ Copiado' : 'Copiar'}
              </button>
              {waPainel && (
                <a href={waPainel} target="_blank" rel="noreferrer" className={botao}>
                  Enviar pra responsável
                </a>
              )}
              <a href={p.linkPainel} target="_blank" rel="noreferrer" className={botao}>
                Abrir
              </a>
            </div>
          </div>
          {p.linkPortaria && (
            <div className="rounded-md bg-emerald-50 p-3 sm:col-span-2">
              <p className="text-xs font-semibold text-emerald-900">Portaria do caixa (quem chegou)</p>
              <p className="mt-0.5 text-[11px] text-emerald-800">
                No dia, o caixa abre este link e toca no nome de quem chega — a mesma pessoa não entra duas vezes.
              </p>
              <p className="mt-1 break-all font-mono text-[11px] text-slate-500">{p.linkPortaria}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button type="button" onClick={() => copiar('c', p.linkPortaria!)} className={botao}>
                  {copiado === 'c' ? '✓ Copiado' : 'Copiar'}
                </button>
                <a
                  href={`https://wa.me/?text=${encodeURIComponent(`Portaria do evento "${nomeEvento}": toque no nome de quem chegar.\n${p.linkPortaria}`)}`}
                  target="_blank"
                  rel="noreferrer"
                  className={botao}
                >
                  Enviar no WhatsApp
                </a>
                <a href={p.linkPortaria} target="_blank" rel="noreferrer" className={botao}>
                  Abrir
                </a>
              </div>
            </div>
          )}
        </div>
      )}

      {p.resumo && (p.ativo || p.resumo.linhas.length > 0) && (
        <div className="mt-4">
          <p className="text-sm text-slate-700">
            <span className="font-semibold text-emerald-700">{p.resumo.pagos} pagaram</span>
            {p.limite ? ` (de ${p.limite} vagas)` : ''} ·{' '}
            <span className="font-semibold text-amber-700">{p.resumo.aguardando} inscritos sem pagar</span> · total pago{' '}
            <span className="font-semibold">{brl(p.resumo.totalPago)}</span>
          </p>
          <ListaAdesao linhas={p.resumo.linhas} />
        </div>
      )}
    </div>
  );
}
