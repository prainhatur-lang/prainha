'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { CreditCardForm } from '../../reservar/[token]/credit-card-form';

export function CobrancaCliente({
  token,
  referencia,
  totalCents,
  msgSem3ds,
  aceitaPix = false,
}: {
  token: string;
  referencia: string;
  totalCents: number;
  msgSem3ds: string;
  aceitaPix?: boolean;
}) {
  const [pago, setPago] = useState(false);

  if (pago) {
    return (
      <div className="text-center">
        <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-[#e8f7ee] text-2xl">
          ✓
        </div>
        <h2 className="mt-3 text-lg font-semibold text-[#15803d]">Pagamento aprovado</h2>
        <p className="mt-2 text-sm text-[#8a7a64]">Obrigado! Já avisamos a casa — pode fechar esta tela.</p>
      </div>
    );
  }

  // Mesma tela de cartão da reserva e do QR da mesa. Aqui o 3DS é obrigatório:
  // sem autenticação do banco, nem envia (e o servidor recusa de qualquer jeito).
  const base = `/api/link-pagamento/${encodeURIComponent(token)}`;
  const cartao = (
    <CreditCardForm
      token=""
      reservaId={referencia}
      totalCents={totalCents}
      onPago={() => setPago(true)}
      endpointPagamento={`${base}/cartao`}
      endpointMpiToken={`${base}/mpi-token`}
      exigir3ds={msgSem3ds}
    />
  );
  if (!aceitaPix) return cartao;
  return <PixOuCartao base={base} totalCents={totalCents} onPago={() => setPago(true)} cartao={cartao} />;
}

// Link do fiado (09/12/2026): Pix primeiro, cartão embaixo.
function PixOuCartao({
  base,
  totalCents,
  onPago,
  cartao,
}: {
  base: string;
  totalCents: number;
  onPago: () => void;
  cartao: ReactNode;
}) {
  const [modo, setModo] = useState<'pix' | 'cartao'>('pix');
  const [pix, setPix] = useState<{ qr: string; img: string | null } | null>(null);
  const [gerando, setGerando] = useState(false);
  const [erro, setErro] = useState<string | null>(null);
  const [copiado, setCopiado] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Já tinha QR gerado (cliente voltou na página): busca o mesmo.
  useEffect(() => {
    fetch(`${base}/pix`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.status === 'pago') onPago();
        else if (d?.status === 'aguardando' && d.qrCodeString) setPix({ qr: d.qrCodeString, img: d.qrCodeImg ?? null });
      })
      .catch(() => null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base]);

  useEffect(() => {
    if (!pix) return;
    pollRef.current = setInterval(async () => {
      try {
        const r = await fetch(`${base}/pix`, { cache: 'no-store' });
        const d = await r.json().catch(() => null);
        if (d?.status === 'pago') onPago();
      } catch {
        // rede oscilou — tenta de novo no próximo
      }
    }, 4000);
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [pix, base, onPago]);

  async function gerar() {
    setErro(null);
    setGerando(true);
    try {
      const r = await fetch(`${base}/pix`, { method: 'POST' });
      const d = await r.json().catch(() => null);
      if (d?.status === 'pago') return onPago();
      if (!r.ok || !d?.qrCodeString) {
        setErro(d?.error ?? 'Não consegui gerar o Pix agora — tente de novo.');
        return;
      }
      setPix({ qr: d.qrCodeString, img: d.qrCodeImg ?? null });
    } finally {
      setGerando(false);
    }
  }

  async function copiar() {
    if (!pix) return;
    try {
      await navigator.clipboard.writeText(pix.qr);
      setCopiado(true);
      setTimeout(() => setCopiado(false), 2000);
    } catch {
      prompt('Copie o código Pix:', pix.qr);
    }
  }

  const valor = (totalCents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  const aba = (m: 'pix' | 'cartao', rotulo: string) => (
    <button
      type="button"
      onClick={() => setModo(m)}
      className={`flex-1 rounded-md py-2 text-sm font-semibold ${
        modo === m ? 'bg-[#1f3b4d] text-white' : 'bg-[#f3ede3] text-[#5c4f3d]'
      }`}
    >
      {rotulo}
    </button>
  );

  return (
    <div>
      <div className="mb-4 flex gap-2">
        {aba('pix', 'Pix')}
        {aba('cartao', 'Cartão')}
      </div>
      {modo === 'cartao' ? (
        cartao
      ) : pix ? (
        <div className="text-center">
          <p className="text-sm text-[#5c4f3d]">
            Escaneie o QR no app do banco ou use o copia e cola. A confirmação aparece aqui sozinha.
          </p>
          {pix.img && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={`data:image/png;base64,${pix.img}`}
              alt="QR code Pix"
              className="mx-auto mt-3 h-56 w-56 rounded-md border border-[#e7dccb]"
            />
          )}
          <p className="mt-3 break-all rounded-md bg-[#f7f3ec] p-2 font-mono text-[10px] text-[#8a7a64]">{pix.qr}</p>
          <button
            type="button"
            onClick={copiar}
            className="mt-2 w-full rounded-md bg-[#1f3b4d] px-4 py-3 text-sm font-semibold text-white"
          >
            {copiado ? '✓ Copiado!' : 'Copiar código Pix'}
          </button>
          <p className="mt-3 animate-pulse text-xs text-[#8a7a64]">Aguardando o pagamento de {valor}…</p>
        </div>
      ) : (
        <div className="text-center">
          <button
            type="button"
            onClick={gerar}
            disabled={gerando}
            className="w-full rounded-md bg-[#15803d] px-4 py-3 text-base font-semibold text-white disabled:opacity-60"
          >
            {gerando ? 'Gerando o Pix…' : `Pagar ${valor} com Pix`}
          </button>
          {erro && <p className="mt-2 text-sm text-red-700">{erro}</p>}
        </div>
      )}
    </div>
  );
}
