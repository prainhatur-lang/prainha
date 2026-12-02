'use client';

// Botão "Copiar" do código pagável da conta (Pix copia-e-cola ou linha do
// boleto) — dono 02/12/2026: a guia do FGTS Digital só tem Pix e a conta não
// mostrava como pagar.

import { useState } from 'react';

export function CopiarCodigo({ codigo }: { codigo: string }) {
  const [copiado, setCopiado] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        navigator.clipboard
          ?.writeText(codigo)
          .then(() => {
            setCopiado(true);
            setTimeout(() => setCopiado(false), 2000);
          })
          .catch(() => {});
      }}
      className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
    >
      {copiado ? 'Copiado ✓' : 'Copiar código'}
    </button>
  );
}
