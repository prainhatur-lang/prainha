'use client';

// "Pagar todos por Pix" (dono 30/11/2026: "pagar EB por pix em bloco direto sem
// arquivo"). Um clique do Admin manda UM Pix por pessoa, em fila, pela mesma rota
// do Pagar por Pix — que confere saldo, destino do cadastro, pagamento em dobro e
// dá a baixa com comprovante. Para na hora se faltar saldo ou se o banco não
// responder: o que já foi, foi; o resto fica em aberto.

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { brl } from '@/lib/format';

export interface PessoaPix {
  id: string;
  filialId: string;
  fornecedorId: string;
  nome: string;
  valor: number;
}

interface Linha {
  id: string;
  nome: string;
  valor: number;
  tom: 'ok' | 'espera' | 'erro';
  texto: string;
}

/** O Inter limita as consultas por minuto: no 429 do saldo o Pix NÃO sai, então dá pra esperar e tentar a mesma pessoa. */
const ESPERA_INTER_MS = 65_000;
const MAX_ESPERAS = 3;
const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));

const COR = { ok: 'text-emerald-700', espera: 'text-amber-800', erro: 'text-red-700' } as const;

export function PagarTodosPix({ empresa, pessoas }: { empresa: string; pessoas: PessoaPix[] }) {
  const router = useRouter();
  const [rodando, setRodando] = useState(false);
  const [agora, setAgora] = useState('');
  const [linhas, setLinhas] = useState<Linha[]>([]);
  const [fim, setFim] = useState('');
  const trava = useRef(false);
  const total = Math.round(pessoas.reduce((t, p) => t + p.valor, 0) * 100) / 100;

  async function pagar() {
    if (trava.current) return;
    if (
      !window.confirm(
        `Pagar ${pessoas.length} pessoas por Pix agora, saindo do Inter da ${empresa}?\n\n${pessoas
          .map((p) => `${p.nome} — ${brl(p.valor)}`)
          .join('\n')}\n\nTotal: ${brl(total)}\n\nSó confirme se o arquivo de folha NÃO foi enviado ao Inter. Se foi, pagaria duas vezes.`,
      )
    )
      return;
    trava.current = true;
    setRodando(true);
    setLinhas([]);
    setFim('');
    const fila = [...pessoas];
    const feitas: Linha[] = [];
    const anota = (p: PessoaPix, tom: Linha['tom'], texto: string) => {
      feitas.push({ id: p.id, nome: p.nome, valor: p.valor, tom, texto });
      setLinhas([...feitas]);
    };
    let parou = '';
    let esperas = 0;
    let i = 0;
    while (i < fila.length) {
      const p = fila[i];
      setAgora(`${i + 1} de ${fila.length}: ${p.nome}`);
      try {
        const res = await fetch('/api/financeiro/pedidos-pix/pagar', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            filialId: p.filialId,
            fornecedorId: p.fornecedorId,
            contaIds: [p.id],
            valorConfirmado: p.valor,
            lote13: true,
          }),
        });
        const j = await res.json().catch(() => null);
        if (res.ok && j?.ok) {
          anota(p, j.status === 'PAGO' ? 'ok' : 'espera', j.mensagem ?? 'enviado');
        } else if (j?.pendente || !j) {
          anota(p, 'espera', j?.error ?? 'Sem resposta clara. O Pix pode ter saído: confira no Inter antes de repetir.');
          parou = 'O banco não respondeu. Parei aqui: confira no Inter antes de continuar.';
        } else if (j.saldoErro && /\(429\)/.test(String(j.error ?? '')) && esperas < MAX_ESPERAS) {
          // Nada foi enviado: o limite bateu na consulta do saldo, antes do Pix.
          esperas++;
          setAgora(`${i + 1} de ${fila.length}: esperando 1 minuto, limite do Inter`);
          await espera(ESPERA_INTER_MS);
          continue;
        } else {
          anota(p, 'erro', j.semSaldo ? `Falta saldo no Inter${j.falta ? ` (${brl(Number(j.falta))})` : ''}. Não foi enviado.` : (j.error ?? `Erro ${res.status}`));
          if (j.semSaldo) parou = 'Faltou saldo. Parei aqui: quem não aparece como pago continua em aberto.';
          else if (j.saldoErro || res.status === 401 || res.status === 403) parou = 'Parei aqui: os outros dariam o mesmo erro.';
        }
      } catch (e) {
        anota(p, 'espera', `Sem resposta (${(e as Error).message}). O Pix pode ter saído: confira no Inter antes de repetir.`);
        parou = 'A conexão caiu. Parei aqui: confira no Inter antes de continuar.';
      }
      if (parou) break;
      esperas = 0;
      i++;
    }
    const ok = feitas.filter((l) => l.tom === 'ok');
    const naoTentadas = fila.length - feitas.length;
    setFim(
      `${ok.length} pagas (${brl(ok.reduce((t, l) => t + l.valor, 0))}) · ${feitas.filter((l) => l.tom === 'espera').length} esperando o banco · ${feitas.filter((l) => l.tom === 'erro').length} com erro${naoTentadas ? ` · ${naoTentadas} nem foram enviadas` : ''}. ${parou}`,
    );
    setAgora('');
    setRodando(false);
    trava.current = false;
    router.refresh();
  }

  return (
    <div className="mt-4 rounded-lg border border-sky-200 bg-sky-50 p-3">
      <p className="text-xs font-medium text-slate-900">
        Pagar direto por Pix, sem arquivo: {pessoas.length} pessoas, {brl(total)}
      </p>
      <p className="mt-0.5 text-[11px] text-slate-600">
        Um Pix por pessoa, na chave ou na conta Inter do cadastro, com comprovante e baixa de cada um. Quem sai por aqui sai do
        arquivo. Não use se o arquivo já foi enviado ao Inter.
      </p>
      <button
        onClick={pagar}
        disabled={rodando || pessoas.length === 0}
        className="mt-2 rounded-lg bg-sky-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-sky-800 disabled:opacity-50"
      >
        {rodando ? `Pagando ${agora}…` : `Pagar todos por Pix (${brl(total)})`}
      </button>
      {rodando && <p className="mt-1 text-[11px] text-slate-600">Não feche esta tela até terminar.</p>}
      {fim && <p className="mt-2 text-xs font-medium text-slate-900">{fim}</p>}
      {linhas.length > 0 && (
        <ul className="mt-2 space-y-0.5 text-[11px]">
          {linhas.map((l) => (
            <li key={l.id} className={COR[l.tom]}>
              {l.nome} · {brl(l.valor)} — {l.texto}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
