// /contracheque/[token] — o contracheque do mês que vai pelo WhatsApp (dono
// 09/12/2026). PÚBLICA, sem login: a defesa é o token (24 bytes aleatórios).
// Mostra o recibo (CLT art. 464), o espelho das batidas do ponto e o botão
// "Recebi" (ciência). Grava a primeira abertura. A foto do cálculo é a que
// foi gerada em /rh/folha-contador/nossa/contracheques.

import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { db, schema } from '@concilia/db';
import { and, eq, isNull } from 'drizzle-orm';
import { brl } from '@/lib/format';
import { nomeCompetencia, type FotoContracheque } from '@/lib/rh/contracheque-mes';
import { limparTokenContracheque } from '@/lib/rh/contracheque-envio';
import { BotaoCiencia, BotaoImprimirContracheque } from './ciencia';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Contracheque', robots: { index: false, follow: false } };

const fmtData = (iso: string | null) => {
  if (!iso) return '—';
  const [a, m, d] = iso.slice(0, 10).split('-');
  return `${d}/${m}/${a}`;
};
const fmtCnpj = (c: string | null) => {
  const d = (c ?? '').replace(/\D/g, '');
  return d.length === 14 ? `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12)}` : c || '';
};
const fmtCpf = (cpf: string | null) => {
  const c = (cpf ?? '').replace(/\D/g, '');
  return c.length === 11 ? `${c.slice(0, 3)}.***.***-${c.slice(9)}` : '—';
};
const ref = (n: number) => (n ? n.toLocaleString('pt-BR', { maximumFractionDigits: 2 }) : '');
const hm = (min: number) => {
  const m = Math.round(min);
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
};
const SEMANA = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
const diaSemana = (iso: string) => SEMANA[new Date(`${iso}T12:00:00Z`).getUTCDay()];
const ROTULO_TIPO: Record<string, string> = { clt: 'CLT mensalista', intermitente: 'Intermitente', '12x36': 'CLT 12x36' };

export default async function ContrachequePublicoPage(props: { params: Promise<{ token: string }> }) {
  const { token: bruto } = await props.params;
  const token = limparTokenContracheque(bruto);
  if (token.length < 20 || token.length > 64) notFound();
  const T = schema.contrachequeEnvio;
  const [e] = await db
    .select({ id: T.id, calculo: T.calculo, cienciaEm: T.cienciaEm, abertoEm: T.abertoEm, desligamento: schema.funcionario.dataDesligamento })
    .from(T)
    .leftJoin(schema.funcionario, eq(schema.funcionario.id, T.funcionarioId))
    .where(eq(T.token, token));
  if (!e) notFound();
  if (!e.abertoEm) {
    await db.update(T).set({ abertoEm: new Date(), atualizadoEm: new Date() }).where(and(eq(T.id, e.id), isNull(T.abertoEm)));
  }
  const f = e.calculo as FotoContracheque;
  const calc = f.calc;
  const clt = f.regime === 'clt_mensal';
  const prov = calc.rubricas.filter((r) => r.tipo === 'P');
  const desc = calc.rubricas.filter((r) => r.tipo === 'D');
  const minTotal = f.espelho.reduce((s, d) => s + d.min, 0);
  const notTotal = f.espelho.reduce((s, d) => s + d.noturnoMin, 0);
  // Saiu no mês do recibo: o mês foi pago no termo de rescisão (TRCT). Recibo
  // emitido antes da trava em contrachequesDoMes (11/2026)
  // fica sem valor de pagamento e sem o "Recebi".
  const desl = e.desligamento && e.desligamento.slice(0, 7) === f.competencia ? e.desligamento : null;

  return (
    <main className="min-h-screen bg-slate-100 px-3 py-5 text-slate-900 print:bg-white print:p-0">
      <div className="mx-auto max-w-2xl space-y-4">
        {desl && (
          <section className="rounded-lg border-2 border-red-400 bg-red-50 p-4 text-sm text-red-900">
            <p className="font-bold">Este recibo não vale como pagamento.</p>
            <p className="mt-1">
              Você saiu em {fmtData(desl)}. O mês de {nomeCompetencia(f.competencia)} foi pago no termo de rescisão (TRCT), não por
              este recibo de salário, que foi enviado por engano. Os valores abaixo não são o que você tem a receber. Dúvidas sobre a
              rescisão: fale com o gerente.
            </p>
          </section>
        )}
        <section className="rounded-lg border border-slate-300 bg-white p-4 shadow-sm print:shadow-none">
          <div className="flex items-start justify-between gap-3 border-b border-slate-300 pb-2">
            <div>
              <p className="text-sm font-bold">{f.empresa}</p>
              {f.cnpj && <p className="text-[11px] text-slate-600">CNPJ {fmtCnpj(f.cnpj)}</p>}
              {f.empresa !== f.casa && <p className="text-[11px] text-slate-600">Local de trabalho: {f.casa}</p>}
            </div>
            <div className="text-right">
              <p className="text-sm font-bold">Recibo de pagamento de salário</p>
              <p className="text-[11px] text-slate-600">Competência {nomeCompetencia(f.competencia)}</p>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-1 border-b border-slate-200 py-2 text-[12px] sm:grid-cols-4">
            <div className="col-span-2"><span className="text-slate-500">Nome</span><br /><b>{f.nome}</b></div>
            <div><span className="text-slate-500">CPF</span><br />{fmtCpf(f.cpf)}</div>
            <div><span className="text-slate-500">Matrícula</span><br />{f.matricula ?? '—'}</div>
            <div className="col-span-2"><span className="text-slate-500">Cargo</span><br />{f.cargo ?? '—'}{f.cbo ? ` · CBO ${f.cbo}` : ''}</div>
            <div><span className="text-slate-500">Admissão</span><br />{fmtData(f.admissao)}</div>
            <div>
              <span className="text-slate-500">{ROTULO_TIPO[f.tipo] ?? (clt ? 'Mensalista' : 'Intermitente')}</span><br />
              {brl(f.salarioBase)}{clt ? '' : '/h'}
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="mt-1 w-full border-collapse text-[12px]">
              <thead>
                <tr className="border-b border-slate-400 text-left text-[10px] uppercase text-slate-600">
                  <th className="py-1 pr-2">Cód.</th>
                  <th className="py-1 pr-2">Descrição</th>
                  <th className="py-1 pr-2 text-right">Ref.</th>
                  <th className="py-1 pr-2 text-right">Proventos</th>
                  <th className="py-1 text-right">Descontos</th>
                </tr>
              </thead>
              <tbody>
                {[...prov, ...desc].map((r, j) => (
                  <tr key={j} className="border-b border-slate-100">
                    <td className="py-1 pr-2 font-mono text-[11px]">{r.codigo}</td>
                    <td className="py-1 pr-2">{r.descricao}</td>
                    <td className="py-1 pr-2 text-right">{ref(r.referencia)}</td>
                    <td className="py-1 pr-2 text-right">{r.tipo === 'P' ? brl(r.valor) : ''}</td>
                    <td className="py-1 text-right">{r.tipo === 'D' ? brl(r.valor) : ''}</td>
                  </tr>
                ))}
                <tr className="border-t border-slate-400 font-semibold">
                  <td colSpan={3} className="py-1 pr-2 text-right">Totais</td>
                  <td className="py-1 pr-2 text-right">{brl(calc.proventos)}</td>
                  <td className="py-1 text-right">{brl(calc.descontos)}</td>
                </tr>
                <tr className="font-bold">
                  <td colSpan={4} className="py-1 pr-2 text-right">Líquido a receber</td>
                  <td className="py-1 text-right text-sm">{brl(calc.liquido)}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div className="mt-2 grid grid-cols-2 gap-2 border-t border-slate-200 pt-2 text-[11px] sm:grid-cols-4">
            <div><span className="text-slate-500">Salário base</span><br />{brl(f.salarioBase)}{clt ? '' : '/h'}</div>
            <div><span className="text-slate-500">Base INSS</span><br />{brl(calc.baseInss)}</div>
            <div><span className="text-slate-500">Base FGTS</span><br />{brl(Math.abs(calc.baseInss * 0.08 - calc.fgts) < 0.011 ? calc.baseInss : Math.round((calc.fgts / 0.08) * 100) / 100)}</div>
            <div><span className="text-slate-500">FGTS do mês (depósito)</span><br />{brl(calc.fgts)}</div>
          </div>
          {calc.avisos.length > 0 && <p className="mt-2 text-[11px] text-amber-700">{calc.avisos.join(' ')}</p>}
        </section>

        <section className="rounded-lg border border-slate-300 bg-white p-4 shadow-sm print:break-before-page print:shadow-none">
          <h2 className="text-sm font-bold">Horas registradas no ponto — {nomeCompetencia(f.competencia)}</h2>
          <p className="mt-0.5 text-[11px] text-slate-600">
            {calc.diasComPonto} dia{calc.diasComPonto === 1 ? '' : 's'} com ponto · {hm(minTotal)} contadas
            {notTotal ? ` · ${hm(notTotal)} noturnas (22h às 5h)` : ''}. O dia do ponto vira às 05:00: saída de madrugada conta no dia anterior.
          </p>
          <div className="overflow-x-auto">
            <table className="mt-2 w-full border-collapse text-[12px]">
              <thead>
                <tr className="border-b border-slate-400 text-left text-[10px] uppercase text-slate-600">
                  <th className="py-1 pr-2">Dia</th>
                  <th className="py-1 pr-2">Batidas</th>
                  <th className="py-1 pr-2 text-right">Horas</th>
                  <th className="py-1 text-right">Noturnas</th>
                </tr>
              </thead>
              <tbody>
                {f.espelho.map((d) => (
                  <tr key={d.dia} className="border-b border-slate-100 align-top">
                    <td className="whitespace-nowrap py-1 pr-2">{fmtData(d.dia).slice(0, 5)} <span className="text-slate-500">{diaSemana(d.dia)}</span></td>
                    <td className="py-1 pr-2">
                      {d.batidas.length
                        ? d.batidas.map((b, i) => (
                            <span key={i} className={`mr-1.5 inline-block font-mono ${b.tipo === 'saida' ? 'text-slate-500' : ''}`}>
                              {b.tipo === 'entrada' ? '▸' : '◂'}{b.hora}{b.casa ? ` (${b.casa})` : ''}
                            </span>
                          ))
                        : <span className="text-slate-500">{d.fonte === 'stelanto' ? 'registro do ponto antigo' : '—'}</span>}
                    </td>
                    <td className="py-1 pr-2 text-right">{d.min ? hm(d.min) : <span className="text-amber-700">não contou</span>}</td>
                    <td className="py-1 text-right">{d.noturnoMin ? hm(d.noturnoMin) : ''}</td>
                  </tr>
                ))}
                {f.espelho.length === 0 && (
                  <tr><td colSpan={4} className="py-2 text-slate-500">Nenhuma batida no mês.</td></tr>
                )}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-[10px] text-slate-500">▸ entrada · ◂ saída. Dia que “não contou” tem batida faltando (entrada sem saída, por exemplo).</p>
        </section>

        <section className="rounded-lg border border-slate-300 bg-white p-4 text-center shadow-sm print:shadow-none">
          {desl ? (
            <p className="text-sm text-slate-600">Sem confirmação: o mês foi pago na rescisão.</p>
          ) : (
            <BotaoCiencia token={token} jaDeu={e.cienciaEm ? e.cienciaEm.toISOString() : null} />
          )}
          <p className="mt-2 text-[11px] text-slate-500">
            Achou algo errado nas horas ou nos valores? Responda a mensagem do WhatsApp ou fale com o gerente antes de confirmar.
          </p>
          <div className="mt-3 print:hidden">
            <BotaoImprimirContracheque />
          </div>
        </section>
      </div>
    </main>
  );
}
