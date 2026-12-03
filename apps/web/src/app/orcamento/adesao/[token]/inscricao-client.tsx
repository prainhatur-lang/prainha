'use client';

// Inscrição individual: CPF + celular → nome (cadastro/SPC) → Pix → validado.

import { useEffect, useState } from 'react';
import { brl } from '@/lib/format';

interface Pix {
  inscricao: string;
  qrCodeString: string | null;
  qrCodeImg: string | null;
  valor: number;
}

const mascCpf = (v: string) => {
  const d = v.replace(/\D/g, '').slice(0, 11);
  return d
    .replace(/^(\d{3})(\d)/, '$1.$2')
    .replace(/^(\d{3})\.(\d{3})(\d)/, '$1.$2.$3')
    .replace(/\.(\d{3})(\d{1,2})$/, '.$1-$2');
};
const mascTel = (v: string) => {
  const d = v.replace(/\D/g, '').slice(0, 11);
  if (d.length <= 2) return d;
  if (d.length <= 7) return `(${d.slice(0, 2)}) ${d.slice(2)}`;
  return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
};

export function InscricaoClient({ token, valor }: { token: string; valor: number }) {
  const [cpf, setCpf] = useState('');
  const [telefone, setTelefone] = useState('');
  const [nome, setNome] = useState('');
  const [site, setSite] = useState('');
  const [aceite, setAceite] = useState(false);
  const [precisaNome, setPrecisaNome] = useState(false);
  const [processando, setProcessando] = useState(false);
  const [erro, setErro] = useState<string | null>(null);
  const [primeiroNome, setPrimeiroNome] = useState<string | null>(null);
  const [pix, setPix] = useState<Pix | null>(null);
  const [pago, setPago] = useState(false);
  const [copiado, setCopiado] = useState(false);

  // Polling: o Pix confirmado aparece sozinho.
  useEffect(() => {
    if (!pix || pago) return;
    const t = setInterval(async () => {
      try {
        const r = await fetch(`/api/orcamento/adesao/${token}?i=${pix.inscricao}`, { cache: 'no-store' });
        if (!r.ok) return;
        const d = await r.json();
        if (d.status === 'pago') setPago(true);
      } catch {
        // rede oscilou — tenta no próximo tick
      }
    }, 5000);
    return () => clearInterval(t);
  }, [pix, pago, token]);

  async function enviar(e: React.FormEvent) {
    e.preventDefault();
    setErro(null);
    if (!aceite) {
      setErro('Marque que leu e aceita o cardápio e as condições do evento.');
      return;
    }
    setProcessando(true);
    try {
      const r = await fetch(`/api/orcamento/adesao/${token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cpf, telefone, nome: nome.trim() || undefined, site, aceite }),
      });
      const d = await r.json().catch(() => null);
      if (d?.precisaNome) {
        setPrecisaNome(true);
        setErro(d.error ?? 'Informe seu nome completo.');
        return;
      }
      if (!r.ok) {
        setErro(d?.error ?? 'Não consegui concluir agora. Tenta de novo.');
        return;
      }
      setPrimeiroNome(d.primeiroNome ?? null);
      if (d.status === 'pago') {
        setPago(true);
        return;
      }
      setPix({
        inscricao: d.inscricao,
        qrCodeString: d.qrCodeString ?? null,
        qrCodeImg: d.qrCodeImg ?? null,
        valor: Number(d.valor ?? valor),
      });
    } catch {
      setErro('Sem conexão. Tenta de novo.');
    } finally {
      setProcessando(false);
    }
  }

  async function copiarPix() {
    if (!pix?.qrCodeString) return;
    try {
      await navigator.clipboard.writeText(pix.qrCodeString);
      setCopiado(true);
      setTimeout(() => setCopiado(false), 2000);
    } catch {
      prompt('Copia o código Pix:', pix.qrCodeString);
    }
  }

  const caixa = 'mt-4 rounded-lg border border-slate-200 bg-white p-5';
  const campo =
    'mt-1 w-full rounded-md border border-slate-300 px-3 py-2.5 text-base focus:border-slate-500 focus:outline-none';

  if (pago) {
    return (
      <div className={`${caixa} text-center`}>
        <p className="text-3xl">✅</p>
        <p className="mt-1 text-lg font-bold text-emerald-700">
          {primeiroNome ? `${primeiroNome}, pagamento confirmado!` : 'Pagamento confirmado!'}
        </p>
        <p className="mt-1 text-sm text-slate-600">
          Sua presença está garantida. No dia, é só informar seu nome ou CPF na entrada.
        </p>
      </div>
    );
  }

  if (pix) {
    return (
      <div className={`${caixa} text-center`}>
        <p className="text-base font-bold text-slate-900">
          {primeiroNome ? `${primeiroNome}, falta só o Pix` : 'Falta só o Pix'} de {brl(pix.valor)}
        </p>
        <p className="mt-1 text-sm text-slate-500">
          Escaneia o QR code no app do banco ou usa o copia-e-cola. A confirmação aparece aqui sozinha.
        </p>
        {pix.qrCodeImg && (
          <img
            src={`data:image/png;base64,${pix.qrCodeImg}`}
            alt="QR code Pix"
            className="mx-auto mt-3 h-52 w-52 rounded-md border border-slate-200"
          />
        )}
        {pix.qrCodeString && (
          <div className="mx-auto mt-3 max-w-md">
            <p className="break-all rounded-md bg-slate-50 p-2 font-mono text-[10px] text-slate-500">
              {pix.qrCodeString}
            </p>
            <button
              type="button"
              onClick={copiarPix}
              className="mt-2 w-full rounded-md bg-slate-900 px-4 py-3 text-sm font-medium text-white hover:bg-slate-800"
            >
              {copiado ? '✓ Copiado!' : 'Copiar código Pix'}
            </button>
          </div>
        )}
        <p className="mt-3 animate-pulse text-xs text-slate-400">Aguardando pagamento…</p>
      </div>
    );
  }

  return (
    <form onSubmit={enviar} className={caixa}>
      <p className="text-base font-bold text-slate-900">Garanta sua presença</p>
      <p className="mt-1 text-sm text-slate-600">Informe seu CPF e celular e pague por Pix.</p>

      <label className="mt-4 block text-xs font-medium text-slate-600">
        CPF
        <input
          value={cpf}
          onChange={(e) => setCpf(mascCpf(e.target.value))}
          inputMode="numeric"
          autoComplete="off"
          placeholder="000.000.000-00"
          required
          className={campo}
        />
      </label>
      <label className="mt-3 block text-xs font-medium text-slate-600">
        Celular (WhatsApp)
        <input
          value={telefone}
          onChange={(e) => setTelefone(mascTel(e.target.value))}
          inputMode="tel"
          autoComplete="tel"
          placeholder="(79) 99999-9999"
          required
          className={campo}
        />
      </label>
      {precisaNome && (
        <label className="mt-3 block text-xs font-medium text-slate-600">
          Nome completo
          <input
            value={nome}
            onChange={(e) => setNome(e.target.value)}
            autoComplete="name"
            placeholder="Seu nome completo"
            className={campo}
          />
        </label>
      )}
      {/* isca pra robô: gente não vê nem preenche */}
      <input
        value={site}
        onChange={(e) => setSite(e.target.value)}
        name="site"
        tabIndex={-1}
        autoComplete="off"
        aria-hidden="true"
        className="hidden"
      />

      <label className="mt-4 flex items-start gap-2.5 rounded-md border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
        <input
          type="checkbox"
          checked={aceite}
          onChange={(e) => setAceite(e.target.checked)}
          className="mt-0.5 h-5 w-5 shrink-0 accent-emerald-600"
        />
        <span>Li e aceito o cardápio, o que está incluso e as condições do evento descritos acima.</span>
      </label>

      {erro && <p className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700">{erro}</p>}

      <button
        type="submit"
        disabled={processando || !aceite}
        className="mt-4 w-full rounded-md bg-emerald-600 px-4 py-3 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
      >
        {processando ? 'Um instante…' : `Aceitar e pagar ${brl(valor)} via Pix`}
      </button>
    </form>
  );
}
