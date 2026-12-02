// Lista do evento por adesão: ✅ pagou · ⏳ inscrito sem pagar. Usada na tela
// interna do orçamento e no painel público da responsável (sem CPF).

import type { LinhaAdesao } from '@/lib/orcamento-adesao';

const tel = (t: string) =>
  t.length === 11 ? `(${t.slice(0, 2)}) ${t.slice(2, 7)}-${t.slice(7)}` : t;

const quando = (iso: string) =>
  new Date(iso).toLocaleString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });

export function ListaAdesao({ linhas }: { linhas: LinhaAdesao[] }) {
  if (linhas.length === 0) {
    return <p className="mt-4 text-sm text-slate-500">Ninguém se inscreveu ainda.</p>;
  }
  return (
    <ul className="mt-4 divide-y divide-slate-100 rounded-md border border-slate-200">
      {linhas.map((l) => {
        const pago = l.status === 'pago';
        return (
          <li key={l.id} className="flex items-center gap-3 px-3 py-2 text-sm">
            <span className="text-base">{pago ? '✅' : '⏳'}</span>
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium text-slate-900">{l.nome}</p>
              <p className="text-xs text-slate-500">
                <a href={`https://wa.me/55${l.telefone}`} target="_blank" rel="noreferrer" className="hover:underline">
                  {tel(l.telefone)}
                </a>
              </p>
            </div>
            <p className={`text-right text-xs ${pago ? 'text-emerald-700' : 'text-amber-700'}`}>
              {pago ? `pagou ${l.pagoEm ? quando(l.pagoEm) : ''}` : `inscrito ${quando(l.criadoEm)}`}
            </p>
          </li>
        );
      })}
    </ul>
  );
}
