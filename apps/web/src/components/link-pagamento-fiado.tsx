'use client';

// Selo "FIADO" + botão do link de pagamento — dono 09/12/2026 ("quando a nota
// não for paga, estiver no fiado, mudar a cor para vermelho e uma opção de
// enviar um link para pagamento"). Usado em /fiscal/nfce e /movimento/pedidos.
// O link é o /cobranca/<token> (Pix ou cartão); pago, a baixa entra sozinha no
// fiado do cliente.

import { useState } from 'react';

type Props = {
  filialId: string;
  codigoExterno: number;
  emAberto: boolean;
  clienteNome: string | null;
  /** situação do último link deste pedido, se houver */
  situacaoLink?: string | null;
};

type Gerado = { url: string; valor: number; whatsapp: string | null; descricao: string; numero: number };

const brl = (n: number) => n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

export function SeloFiado({ emAberto, clienteNome, situacaoLink }: Omit<Props, 'filialId' | 'codigoExterno'>) {
  const quem = clienteNome ? ` · ${clienteNome.split(' ').slice(0, 3).join(' ')}` : '';
  if (!emAberto)
    return (
      <span
        className="whitespace-nowrap rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-semibold text-emerald-800"
        title={situacaoLink === 'pago' ? 'Pago pelo link de pagamento' : 'Foi pro fiado e o cliente não deve mais'}
      >
        FIADO · pago{quem}
      </span>
    );
  return (
    <span
      className="whitespace-nowrap rounded-full bg-red-600 px-2 py-0.5 text-[11px] font-semibold text-white"
      title="Foi pro fiado e o cliente ainda deve"
    >
      FIADO · não pago{quem}
    </span>
  );
}

export function LinkPagamentoFiado({ filialId, codigoExterno, emAberto, clienteNome, situacaoLink }: Props) {
  const [abrindo, setAbrindo] = useState(false);
  const [erro, setErro] = useState<string | null>(null);
  const [link, setLink] = useState<Gerado | null>(null);
  const [copiado, setCopiado] = useState(false);

  if (!emAberto) return <SeloFiado emAberto={false} clienteNome={clienteNome} situacaoLink={situacaoLink} />;

  async function gerar() {
    setErro(null);
    setAbrindo(true);
    try {
      const r = await fetch('/api/financeiro/link-pagamento/fiado', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filialId, pedidoCodigoExterno: codigoExterno }),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok || !d?.url) {
        setErro(d?.error ?? 'Não consegui gerar o link.');
        return;
      }
      setLink(d);
    } finally {
      setAbrindo(false);
    }
  }

  const mensagem = link
    ? `Olá${clienteNome ? `, ${clienteNome.split(' ')[0]}` : ''}! Segue o link para pagamento (${link.descricao}) — ${brl(link.valor)}, por Pix ou cartão:\n${link.url}`
    : '';

  async function copiar() {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(mensagem);
      setCopiado(true);
      setTimeout(() => setCopiado(false), 2000);
    } catch {
      prompt('Copie o link:', link.url);
    }
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <SeloFiado emAberto clienteNome={clienteNome} situacaoLink={situacaoLink} />
      {!link ? (
        <button
          type="button"
          onClick={gerar}
          disabled={abrindo}
          className="whitespace-nowrap rounded-md border border-red-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-red-700 hover:bg-red-50 disabled:opacity-60"
          title="Gera (ou reaproveita) o link de pagamento deste pedido — Pix ou cartão. Pago, dá baixa sozinho no fiado."
        >
          {abrindo ? 'gerando…' : situacaoLink === 'aberto' ? '🔗 Link de pagamento (já enviado)' : '🔗 Enviar link de pagamento'}
        </button>
      ) : (
        <>
          <button
            type="button"
            onClick={copiar}
            className="whitespace-nowrap rounded-md bg-slate-900 px-2 py-0.5 text-[11px] font-semibold text-white"
            title={link.url}
          >
            {copiado ? '✓ copiado' : `📋 Copiar LP${link.numero} · ${brl(link.valor)}`}
          </button>
          <a
            href={`https://wa.me/${link.whatsapp ?? ''}?text=${encodeURIComponent(mensagem)}`}
            target="_blank"
            rel="noopener noreferrer"
            className="whitespace-nowrap rounded-md bg-emerald-600 px-2 py-0.5 text-[11px] font-semibold text-white"
            title={link.whatsapp ? `WhatsApp ${link.whatsapp}` : 'Cliente sem telefone no cadastro — escolha o contato no WhatsApp'}
          >
            WhatsApp
          </a>
          <a href={link.url} target="_blank" rel="noopener noreferrer" className="text-[11px] text-slate-500 underline">
            abrir
          </a>
        </>
      )}
      {erro && <span className="text-[11px] text-red-700">{erro}</span>}
    </span>
  );
}
