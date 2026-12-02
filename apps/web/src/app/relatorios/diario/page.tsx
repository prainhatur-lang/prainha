// /relatorios/diario — Relatório diário das casas: movimento, equipe pelo
// ponto, cancelamentos por demora, avaliações e pontos de atenção de cada casa
// num dia operacional (05:00 → 05:00). É o mesmo relatório que vai todo dia às
// 07:00 pro WhatsApp do dono; aqui embaixo ele cadastra quem recebe.

import { redirect } from 'next/navigation';
import Link from 'next/link';
import { db, schema } from '@concilia/db';
import { inArray } from 'drizzle-orm';
import { createClient } from '@/lib/supabase/server';
import { exigirPerm } from '@/lib/exigir-perm';
import { filiaisDoUsuario } from '@/lib/filiais';
import { AppHeader } from '@/components/app-header';
import { brl, int } from '@/lib/format';
import { dateToBrYmd } from '@/lib/datas';
import { STATUS_EVENTO_CAL, rotuloDiaCurto } from '@/lib/eventos-calendario';
import {
  faturamentoDoDia,
  faturamentoSemServico,
  fraseDocVencendo,
  pctSemServico,
  montarRelatorioFiliais,
  portadoresDoRelatorio,
  rotuloDia,
  somaDias,
  ticketsDeEvento,
  DIAS_PROXIMOS_EVENTOS,
  ultimoDiaFechado,
  type CaixaDia,
  type RelatorioCasa,
  type SemServicoDia,
} from '@/lib/relatorio-diario';
import {
  estadoDoModelo,
  lerConfig,
  organizacoesDoDono,
  TEXTO_MODELO,
  ultimosEnvios,
} from '@/lib/relatorio-diario-envio';
import { EnvioCard } from './envio-card';
import { calcularFolhaFaturamento, type FolhaFaturamentoMes } from '@/lib/folha-faturamento';
import { DestinosCasaCard } from './destinos-casa-card';
import { DestinosReservasCard } from './destinos-reservas-card';
import { destinosReservas } from '@/lib/reservas-do-dia-envio';
import { destinosDaOrganizacao } from '@/lib/relatorio-casa-envio';

/** "1 mesa", "2 mesas". */
function pl(n: number, um: string, varios: string): string {
  return `${n} ${n === 1 ? um : varios}`;
}

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

interface SP {
  dia?: string;
}

function horas(min: number | null): string {
  if (min == null) return '—';
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return m ? `${h}h${String(m).padStart(2, '0')}` : `${h}h`;
}

function KPI({ label, valor, sub, cor = 'text-slate-900' }: { label: string; valor: string; sub?: string; cor?: string }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4">
      <p className="text-[11px] font-medium uppercase tracking-wide text-slate-500">{label}</p>
      <p className={`mt-1 text-xl font-semibold ${cor}`}>{valor}</p>
      {sub && <p className="mt-0.5 text-[11px] text-slate-400">{sub}</p>}
    </div>
  );
}

/** Os 10%: faturamento sem o serviço, o serviço, o total com ele e quantas contas saíram sem pagar os 10%. */
function Dez({
  comServico,
  semServico,
  servico,
  sem,
}: {
  comServico: number;
  semServico: number;
  servico: number;
  sem?: SemServicoDia;
}) {
  const p = sem ? pctSemServico(sem.contas, sem.deContas) : null;
  const sp = sem ? pctSemServico(sem.contasSp, sem.deContasSp) : null;
  const subiu = p != null && sp != null && p > sp + 0.5;
  const caiu = p != null && sp != null && p < sp - 0.5;
  return (
    <div className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
      <KPI label="Faturamento sem os 10%" valor={brl(semServico)} sub="contas sem a taxa de serviço" />
      <KPI
        label="Serviço (10%)"
        valor={brl(servico)}
        sub={semServico > 0 ? `${((servico / semServico) * 100).toFixed(1).replace('.', ',')}% do faturamento sem serviço` : undefined}
      />
      <KPI label="Faturamento com os 10%" valor={brl(comServico)} sub="o consolidado do dia" />
      <KPI
        label="Contas sem os 10%"
        valor={sem && p != null ? `${int(sem.contas)} de ${int(sem.deContas)} (${p.toFixed(0)}%)` : '—'}
        sub={
          sem && p != null
            ? `${brl(sem.valor)} em consumo sem serviço · ` +
              (sp == null
                ? 'sem movimento na semana passada'
                : `semana passada ${int(sem.contasSp)} de ${int(sem.deContasSp)} (${sp.toFixed(0)}%)${subiu ? ' ▲' : caiu ? ' ▼' : ''}`)
            : undefined
        }
        cor={subiu ? 'text-rose-700' : caiu ? 'text-emerald-700' : 'text-slate-900'}
      />
    </div>
  );
}

function Bloco({ titulo, children, nota }: { titulo: string; children: React.ReactNode; nota?: string }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-4">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">{titulo}</h3>
      <div className="mt-2 text-sm text-slate-700">{children}</div>
      {nota && <p className="mt-2 text-[11px] text-slate-400">{nota}</p>}
    </div>
  );
}

/** Dinheiro guardado agora com cada portador: Cofre e Elison sempre, Marta se tirou (23/11/2026). */
function Portadores({ c }: { c: RelatorioCasa }) {
  const ps = portadoresDoRelatorio(c);
  if (!ps.length) return null;
  const total = ps.reduce((s, p) => s + p.saldo, 0);
  return (
    <div className="mt-3">
      <Bloco
        titulo="Dinheiro guardado agora"
        nota="Saldo de cada portador em /financeiro/portadores (sangria do caixa entra sozinha). Marta só aparece quando está com dinheiro."
      >
        <ul className="space-y-1">
          {ps.map((p) => (
            <li key={p.id ?? 'sem'} className="flex justify-between gap-3">
              <span>{p.nome}</span>
              <span className={p.saldo < 0 ? 'text-red-600' : 'text-slate-900'}>{brl(p.saldo)}</span>
            </li>
          ))}
          {ps.length > 1 && (
            <li className="flex justify-between gap-3 border-t border-slate-100 pt-1 font-semibold">
              <span>Total</span>
              <span>{brl(total)}</span>
            </li>
          )}
        </ul>
        <Link href={`/financeiro/portadores?filialId=${c.filialId}`} className="mt-2 inline-block text-xs text-sky-700 hover:underline">
          Ver portadores →
        </Link>
      </Bloco>
    </div>
  );
}

/** Tem o que mostrar do caixa (ou a loja não respondeu — isso também se mostra). */
function temCaixa(cx: CaixaDia | null): cx is CaixaDia {
  if (!cx) return false;
  if (!cx.ok) return true;
  return cx.gavetas.length > 0 || cx.saidas.length > 0 || cx.entradas.length > 0 || (cx.maquininhas?.length ?? 0) > 0;
}

/** Gavetas, saídas de dinheiro (quem levou, pra quê, quem lançou) e maquininhas sem fechar. */
function CaixaDoDia({ cx }: { cx: CaixaDia }) {
  if (!cx.ok) {
    return (
      <Bloco titulo="Caixa e saídas de dinheiro">
        <p className="text-amber-700">
          A loja não respondeu agora ({cx.erro ?? 'sem resposta'}). Recarregue a página em alguns minutos — a gaveta e as
          saídas são lidas direto do servidor da loja.
        </p>
      </Bloco>
    );
  }
  const maq = cx.maquininhas;
  return (
    <Bloco
      titulo="Caixa e saídas de dinheiro"
      nota="Lido direto do servidor da loja. Maquininha não recebe dinheiro: gaveta é só o caixa do balcão. Entradas e saídas da gaveta contam o caixa inteiro, do abrir ao fechar; a lista de saídas abaixo é só a do dia. Caixa anterior fechou: o fundo de quem abre tem que ser o saldo de quem fechou — diferença é dinheiro que saiu ou entrou entre um caixa e outro sem registro."
    >
      {cx.gavetas.length === 0 ? (
        <p className="text-slate-500">Nenhuma gaveta aberta nesse dia.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[860px] text-left text-sm">
            <thead className="text-[11px] uppercase tracking-wide text-slate-400">
              <tr>
                <th className="py-1 pr-3 font-medium">Gaveta</th>
                <th className="py-1 pr-3 font-medium">Abriu</th>
                <th className="py-1 pr-3 font-medium">Fechou</th>
                <th className="py-1 pr-3 text-right font-medium">Fundo</th>
                <th className="py-1 pr-3 text-right font-medium">Caixa anterior fechou</th>
                <th className="py-1 pr-3 text-right font-medium">Dinheiro</th>
                <th className="py-1 pr-3 text-right font-medium">Entradas</th>
                <th className="py-1 pr-3 text-right font-medium">Saídas</th>
                <th className="py-1 pr-3 text-right font-medium">Esperado</th>
                <th className="py-1 pr-3 text-right font-medium">Contado</th>
                <th className="py-1 text-right font-medium">Diferença</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {cx.gavetas.map((g) => (
                <tr key={g.codigo}>
                  <td className="py-1.5 pr-3 font-medium text-slate-900">{g.quem}</td>
                  <td className="py-1.5 pr-3 text-slate-500">{g.abertoEm}</td>
                  <td className="py-1.5 pr-3">
                    {g.fechadoEm ? (
                      <span className="text-slate-500">{g.fechadoEm}</span>
                    ) : (
                      <span className={g.diasAberta >= 2 ? 'font-medium text-rose-700' : 'text-amber-700'}>
                        aberta{g.diasAberta >= 1 ? ` há ${pl(g.diasAberta, 'dia', 'dias')}` : ''}
                      </span>
                    )}
                  </td>
                  <td className="py-1.5 pr-3 text-right">{brl(g.fundo)}</td>
                  <td className="py-1.5 pr-3 text-right">
                    {!g.passagem ? (
                      <span className="text-slate-400">—</span>
                    ) : Math.abs(g.passagem.diferenca) < 1 ? (
                      <span className="text-emerald-700" title={`${g.passagem.de} fechou ${g.passagem.fechouEm}`}>
                        {brl(g.passagem.saldo)} · igual
                      </span>
                    ) : (
                      <span className="font-medium text-rose-700" title={`${g.passagem.de} fechou ${g.passagem.fechouEm}`}>
                        {brl(g.passagem.saldo)} · abriu com {g.passagem.diferenca < 0 ? '−' : '+'}
                        {brl(Math.abs(g.passagem.diferenca))}
                      </span>
                    )}
                  </td>
                  <td className="py-1.5 pr-3 text-right">{brl(g.dinheiro)}</td>
                  <td className="py-1.5 pr-3 text-right">{g.entradas ? brl(g.entradas) : '—'}</td>
                  <td className="py-1.5 pr-3 text-right">{g.saidas ? brl(g.saidas) : '—'}</td>
                  <td className="py-1.5 pr-3 text-right">{g.esperado != null ? brl(g.esperado) : '—'}</td>
                  <td className="py-1.5 pr-3 text-right">{g.contado != null ? brl(g.contado) : '—'}</td>
                  <td className="py-1.5 text-right">
                    {g.diferenca == null ? (
                      '—'
                    ) : Math.abs(g.diferenca) < 0.01 ? (
                      <span className="text-emerald-700">bateu</span>
                    ) : (
                      <span className="font-medium text-rose-700">
                        {g.diferenca < 0 ? '−' : '+'}
                        {brl(Math.abs(g.diferenca))}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h4 className="mt-4 text-xs font-semibold uppercase tracking-wide text-slate-500">
        Saídas de dinheiro{cx.saidas.length ? ` — ${brl(cx.totalSaidas)} em ${cx.saidas.length}` : ''}
      </h4>
      {cx.saidas.length === 0 ? (
        <p className="mt-1 text-slate-500">Nenhuma saída de dinheiro da gaveta nesse dia.</p>
      ) : (
        <>
          <p className="mt-1 text-xs text-slate-500">
            Por pessoa: {cx.porPessoa.map((p) => `${p.nome} ${brl(p.valor)} (${p.n}x)`).join(' · ')}
          </p>
          <div className="mt-1 overflow-x-auto">
            <table className="w-full min-w-[640px] text-left text-sm">
              <thead className="text-[11px] uppercase tracking-wide text-slate-400">
                <tr>
                  <th className="py-1 pr-3 font-medium">Hora</th>
                  <th className="py-1 pr-3 text-right font-medium">Valor</th>
                  <th className="py-1 pr-3 font-medium">Quem levou</th>
                  <th className="py-1 pr-3 font-medium">Motivo</th>
                  <th className="py-1 pr-3 font-medium">Lançou</th>
                  <th className="py-1 font-medium">Gaveta</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {cx.saidas.map((x, i) => (
                  <tr key={i}>
                    <td className="py-1.5 pr-3 text-slate-500">{x.hora}</td>
                    <td className="py-1.5 pr-3 text-right font-medium text-slate-900">{brl(x.valor)}</td>
                    <td className="py-1.5 pr-3">{x.levou ?? <span className="text-slate-400">despesa do caixa</span>}</td>
                    <td className="py-1.5 pr-3">{x.motivo}</td>
                    <td className="py-1.5 pr-3 text-slate-500">{x.lancou ?? '—'}</td>
                    <td className="py-1.5 text-slate-500">{x.caixaDe}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {cx.entradas.length > 0 && (
        <>
          <h4 className="mt-4 text-xs font-semibold uppercase tracking-wide text-slate-500">
            Entradas na gaveta — {brl(cx.totalEntradas)} em {cx.entradas.length}
          </h4>
          <ul className="mt-1 space-y-1">
            {cx.entradas.map((x, i) => (
              <li key={i}>
                <span className="text-slate-500">{x.hora}</span> · <span className="font-medium">{brl(x.valor)}</span> —{' '}
                {x.motivo}
                {x.lancou ? <span className="text-slate-500"> (lançou {x.lancou})</span> : null}
              </li>
            ))}
          </ul>
        </>
      )}

      <h4 className="mt-4 text-xs font-semibold uppercase tracking-wide text-slate-500">
        Maquininhas ainda abertas (situação de agora)
      </h4>
      {maq == null ? (
        <p className="mt-1 text-amber-700">A conferência da loja não respondeu agora.</p>
      ) : maq.length === 0 ? (
        <p className="mt-1 text-slate-500">Nenhuma — todos os caixas de maquininha até esse dia estão fechados.</p>
      ) : (
        <ul className="mt-1 space-y-1">
          {maq.map((m) => (
            <li key={m.codigo} className="flex flex-wrap items-baseline justify-between gap-x-3">
              <span>
                <span className="font-medium text-slate-900">{m.quem}</span>{' '}
                <span className="text-slate-500">
                  desde {m.desde} · {pl(m.pagamentos, 'pagamento', 'pagamentos')} · {brl(m.total)}
                  {m.canal > 0 ? ` · iFood Online ${brl(m.canal)} fora da conferência` : ''}
                </span>
              </span>
              <span
                className={
                  m.fecharia ? 'text-emerald-700' : m.travada ? 'font-medium text-rose-700' : 'text-amber-700'
                }
              >
                {m.fecharia ? 'confere — fecha sozinha na madrugada' : (m.motivo ?? 'não confere')}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Bloco>
  );
}

const COR_FF = {
  verde: 'border-emerald-200 bg-emerald-50 text-emerald-800',
  amarelo: 'border-amber-200 bg-amber-50 text-amber-800',
  vermelho: 'border-rose-200 bg-rose-50 text-rose-800',
} as const;

/** Folha ÷ faturamento do mês até agora (lib/folha-faturamento). */
function FolhaDoMes({ ff }: { ff: FolhaFaturamentoMes }) {
  if (ff.pct == null) return null;
  const d = (ymd: string) => `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}`;
  return (
    <p className="mt-2 text-xs text-slate-600">
      Folha ÷ faturamento do mês ({d(ff.ini)} a {d(ff.fim)}):{' '}
      <span className={`rounded border px-1.5 py-0.5 font-semibold ${ff.faixa ? COR_FF[ff.faixa] : ''}`}>
        {ff.pct.toFixed(1).replace('.', ',')}%
      </span>{' '}
      — {brl(ff.folha.total)} de {brl(ff.faturamento.total)}.{' '}
      {ff.geral?.pct != null && (
        <>
          Geral (com os 10%):{' '}
          <span className={`rounded border px-1.5 py-0.5 font-semibold ${ff.geral.faixa ? COR_FF[ff.geral.faixa] : ''}`}>
            {ff.geral.pct.toFixed(1).replace('.', ',')}%
          </span>{' '}
        </>
      )}
      <Link href={`/relatorios/folha-faturamento?mes=${ff.mes}&filialId=${ff.filialId}`} className="underline">
        detalhe
      </Link>
    </p>
  );
}

/** Calendário de eventos (03/11/2026): de hoje até 14 dias, com a situação de cada um. */
function ProximosEventos({ c }: { c: RelatorioCasa }) {
  const lista = c.proximosEventos ?? [];
  if (!lista.length) return null;
  return (
    <div className="mt-3 rounded-lg border border-violet-200 bg-violet-50/60 p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-violet-800">
          🗓️ Eventos nos próximos {DIAS_PROXIMOS_EVENTOS} dias ({lista.length})
        </h3>
        <Link href={`/dashboard?filialId=${c.filialId}`} className="text-xs text-violet-800 underline">
          Ver calendário
        </Link>
      </div>
      <ul className="mt-2 space-y-1">
        {lista.map((e) => (
          <li key={e.id} className="flex flex-wrap items-center gap-2 text-sm text-slate-800">
            <span className="w-24 shrink-0 font-medium tabular-nums">
              {rotuloDiaCurto(e.data)}
              {e.hora ? ` ${e.hora}` : ''}
            </span>
            <Link href={e.href} className="hover:underline">
              {e.cliente}
              {e.pessoas ? ` · ${e.pessoas} pessoas` : ''}
              {e.local ? ` · ${e.local.replace(/\s*\([^)]*\)\s*$/, '')}` : ''}
            </Link>
            <span className={`rounded border px-1.5 py-px text-[11px] ${STATUS_EVENTO_CAL[e.status].chip}`}>
              {STATUS_EVENTO_CAL[e.status].label}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Casa({ c, ff }: { c: RelatorioCasa; ff?: FolhaFaturamentoMes | null }) {
  if (!c.temMovimento) {
    return (
      <section className="rounded-xl border border-slate-200 bg-white p-5">
        <h2 className="text-base font-semibold text-slate-900">{c.nome}</h2>
        <p className="mt-1 text-sm text-slate-500">
          Sem movimento nesse dia
          {c.equipe.total > 0 ? ` — ${c.equipe.total} pessoas bateram ponto.` : '.'}
        </p>
        {temCaixa(c.caixa) && (
          <div className="mt-3">
            <CaixaDoDia cx={c.caixa} />
          </div>
        )}
        <Portadores c={c} />
        <ProximosEventos c={c} />
      </section>
    );
  }

  const semana = c.semanaPassada.total;
  const tickets = ticketsDeEvento(c);
  const faturamento = faturamentoDoDia(c);
  const variacao = semana > 0 ? ((faturamento - semana) / semana) * 100 : null;
  const maiorHora = Math.max(1, ...c.porHora.map((h) => h.total));
  const pracasComTempo = c.kds.cobertura >= 0.5;

  return (
    <section className="rounded-xl border border-slate-200 bg-slate-50/60 p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold text-slate-900">{c.nome}</h2>
        <p className="text-xs text-slate-500">
          {c.equipe.total} no ponto · {int(c.movimento.contas)} contas
          {c.movimento.permanenciaMedianaMin != null ? ` · permanência ${horas(c.movimento.permanenciaMedianaMin)}` : ''}
        </p>
      </div>
      {ff && <FolhaDoMes ff={ff} />}

      {(c.eventos ?? []).map((e) => (
        <div key={e.id} className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-900">
          🎟️ <b>Evento {e.nome}</b>: {int(e.pratos)} pratos × {brl(e.valorTicket)} = <b>{brl(e.emTickets)}</b> em tickets
          {e.status === 'RECEBIDO'
            ? ' (já recebido)'
            : ` (a receber${e.pagador ? ` de ${e.pagador}` : ''}${e.recebido > 0 ? `, ${brl(e.recebido)} já entrou` : ''}${e.status === 'ABERTO' ? ', ainda contando' : ''})`}
          {e.convidados ? ` · combinado ${int(e.convidados)}` : ''} — por fora do PDV, já somado no faturamento abaixo ({brl(e.pdv)} das contas do evento passaram pelo PDV).{' '}
          <Link href={`/relatorios/evento?evento=${e.id}`} className="underline">
            abrir o evento
          </Link>
        </div>
      ))}

      <Dez
        comServico={faturamento}
        semServico={faturamentoSemServico(c)}
        servico={c.movimento.servico}
        sem={c.movimento.semServico}
      />

      <div className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KPI
          label="Faturamento"
          valor={brl(faturamento)}
          sub={
            (tickets > 0 ? `contas ${brl(c.movimento.total)} + evento ${brl(tickets)} · ` : '') +
            (variacao == null
              ? 'sem movimento na semana passada'
              : `${variacao >= 0 ? '+' : ''}${variacao.toFixed(0)}% × semana passada (${brl(semana)})`)
          }
          cor={variacao != null && variacao < -30 ? 'text-rose-700' : 'text-slate-900'}
        />
        <KPI label="Ticket por conta" valor={brl(c.movimento.ticket)} sub={`serviço ${brl(c.movimento.servico)}`} />
        <KPI
          label="Cancelado por demora"
          valor={c.cancelamentos.demora.itens ? pl(c.cancelamentos.demora.itens, 'item', 'itens') : 'nenhum'}
          sub={
            c.cancelamentos.demora.itens
              ? `${brl(c.cancelamentos.demora.valor)} em ${pl(c.cancelamentos.demora.mesas, 'mesa', 'mesas')}, ${c.cancelamentos.demora.de}–${c.cancelamentos.demora.ate}`
              : `${pl(c.cancelamentos.itens, 'cancelamento', 'cancelamentos')} no dia (${brl(c.cancelamentos.valor)})`
          }
          cor={c.cancelamentos.demora.itens ? 'text-rose-700' : 'text-emerald-700'}
        />
        <KPI
          label="Avaliações"
          valor={c.avaliacoes.media != null ? c.avaliacoes.media.toFixed(1).replace('.', ',') : '—'}
          sub={`${c.avaliacoes.total} no dia${c.avaliacoes.baixas.length ? ` · ${c.avaliacoes.baixas.length} com nota até 3` : ''}`}
          cor={c.avaliacoes.baixas.length ? 'text-amber-700' : 'text-slate-900'}
        />
      </div>

      {(c.documentosVencendo?.length ?? 0) > 0 && (
        <div className="mt-3 rounded-lg border border-red-200 bg-red-50 p-4">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-red-800">
            📄 Documentos vencidos ou vencendo em até 30 dias
          </h3>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-red-900">
            {c.documentosVencendo!.map((d, i) => (
              <li key={i}>
                {d.titulo} — {fraseDocVencendo(d)}
                {d.link && (
                  <>
                    {' '}
                    <a href={d.link.replace('https://app.prainhabar.com', '')} className="underline">renovar</a>
                  </>
                )}
              </li>
            ))}
          </ul>
          <a href={`/empresa/documentos?filialId=${c.filialId}`} className="mt-2 inline-block text-xs text-red-800 underline">
            Ver e renovar
          </a>
        </div>
      )}

      <ProximosEventos c={c} />

      {c.atencao.length > 0 && (
        <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-4">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-amber-800">Pontos de atenção</h3>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-amber-900">
            {c.atencao.map((a, i) => (
              <li key={i}>{a}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        <Bloco titulo="Movimento por período">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wide text-slate-400">
                <th className="pb-1 font-medium">Período</th>
                <th className="pb-1 text-right font-medium">Contas</th>
                <th className="pb-1 text-right font-medium">Vendido</th>
                <th className="pb-1 text-right font-medium">Pico</th>
                <th className="pb-1 text-right font-medium">Garçons</th>
                <th className="pb-1 text-right font-medium">Cozinha</th>
              </tr>
            </thead>
            <tbody>
              {c.periodos
                .filter((p) => p.contas > 0)
                .map((p) => (
                  <tr key={p.nome} className="border-t border-slate-100">
                    <td className="py-1">{p.nome}</td>
                    <td className="py-1 text-right">{p.contas}</td>
                    <td className="py-1 text-right">{brl(p.total)}</td>
                    <td className="py-1 text-right">{p.pico ? `${pl(p.pico, 'mesa', 'mesas')}${p.picoHora ? ` ${p.picoHora}` : ''}` : '—'}</td>
                    <td className="py-1 text-right">{p.garconsNoPico}</td>
                    <td className="py-1 text-right">{p.cozinhaNoPico}</td>
                  </tr>
                ))}
            </tbody>
          </table>
          <p className="mt-2 text-[11px] text-slate-400">
            Pico = mesas e comandas abertas ao mesmo tempo. Garçons e cozinha = quem estava com o ponto batido naquela
            hora.
          </p>
          <div className="mt-3 flex h-16 items-end gap-1">
            {c.porHora.map((h) => (
              <div key={h.hora} className="flex flex-1 flex-col items-center gap-1" title={`${h.hora}h — ${pl(h.contas, 'conta', 'contas')}, ${brl(h.total)}`}>
                <div className="w-full rounded-sm bg-sky-500/70" style={{ height: `${Math.max(3, (h.total / maiorHora) * 48)}px` }} />
                <span className="text-[9px] text-slate-400">{h.hora}</span>
              </div>
            ))}
          </div>
        </Bloco>

        <Bloco
          titulo={`Equipe no ponto (${c.equipe.total})`}
          nota={
            c.equipe.semCargo > 0
              ? `${pl(c.equipe.semCargo, 'pessoa', 'pessoas')} sem cargo no cadastro — preencha o cargo em RH pra entrarem na função certa. Só aparece quem bateu ponto.`
              : 'Só aparece quem bateu ponto.'
          }
        >
          {c.equipe.total === 0 ? (
            <p className="text-slate-400">Ninguém bateu ponto nesse dia.</p>
          ) : (
            <ul className="space-y-2">
              {c.equipe.funcoes.map((f) => (
                <li key={f.chave}>
                  <span className="font-medium text-slate-900">
                    {f.rotulo} ({f.pessoas.length})
                  </span>
                  <span className="block text-xs text-slate-500">
                    {f.pessoas
                      .map(
                        (p) =>
                          `${p.nome.split(' ')[0]} ${p.entrada ?? '?'}–${p.semSaida ? 'sem saída' : (p.saida ?? '?')}${p.minutos != null ? ` (${horas(p.minutos)})` : ''}`,
                      )
                      .join(' · ')}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Bloco>

        <Bloco titulo={`Cancelamentos (${pl(c.cancelamentos.itens, 'item', 'itens')} · ${brl(c.cancelamentos.valor)})`}>
          {c.cancelamentos.itens === 0 ? (
            <p className="text-slate-400">Nenhum item cancelado.</p>
          ) : (
            <>
              <ul className="space-y-1">
                {c.cancelamentos.porMotivo.map((m) => (
                  <li key={m.motivo} className="flex justify-between gap-3">
                    <span>{m.motivo}</span>
                    <span className="shrink-0 text-slate-500">
                      {pl(m.itens, 'item', 'itens')} · {brl(m.valor)} · {pl(m.mesas, 'mesa', 'mesas')}
                    </span>
                  </li>
                ))}
              </ul>
              {c.cancelamentos.mesasQueDesistiram.length > 0 && (
                <p className="mt-3 text-xs text-rose-700">
                  Foram embora sem o pedido:{' '}
                  {c.cancelamentos.mesasQueDesistiram
                    .map((m) => `mesa ${m.numero} às ${m.hora} (${brl(m.cancelado)} cancelado, pagou ${brl(m.pago ?? 0)})`)
                    .join(' · ')}
                </p>
              )}
              {c.cancelamentos.maiores.length > 0 && (
                <ul className="mt-3 space-y-1 text-xs text-slate-500">
                  {c.cancelamentos.maiores.map((m, i) => (
                    <li key={i}>
                      {m.lancado ? `lançado ${m.lancado} · cancelado ${m.hora}` : `cancelado ${m.hora}`} · mesa {m.numero ?? '—'} · {m.nome} ·{' '}
                      {brl(m.valor)} · {m.motivo}
                      {m.quem ? ` · ${m.quem}` : ''}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </Bloco>

        <Bloco
          titulo="Praças"
          nota={
            pracasComTempo
              ? `Tempo medido em ${Math.round(c.kds.cobertura * 100)}% dos itens.`
              : `Tempo de preparo ainda não entra: o KDS da loja só mandou a hora de ${c.kds.medidos} dos ${c.kds.itens} itens. Por enquanto a demora aparece pelos cancelamentos e pelas avaliações.`
          }
        >
          <table className="w-full text-sm">
            <tbody>
              {c.pracas.map((p) => (
                <tr key={p.nome} className="border-t border-slate-100 first:border-t-0">
                  <td className="py-1">{p.nome}</td>
                  <td className="py-1 text-right text-slate-500">{int(p.itens)} itens</td>
                  <td className="py-1 text-right">{brl(p.valor)}</td>
                  {pracasComTempo && (
                    <td className={`py-1 text-right ${p.acimaDaMeta > 0 ? 'text-rose-700' : 'text-slate-500'}`}>
                      {p.medianaMin != null ? `${Math.round(p.medianaMin)} min (meta ${p.metaMin})` : '—'}
                      {p.acimaDaMeta > 0 ? ` · ${p.acimaDaMeta} acima` : ''}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          {pracasComTempo && c.kds.piores.length > 0 && (
            <ul className="mt-2 space-y-1 text-xs text-slate-500">
              {c.kds.piores.map((p, i) => (
                <li key={i}>
                  {p.hora} · mesa {p.numero ?? '—'} · {p.nome} · {Math.round(p.min)} min ({p.praca})
                </li>
              ))}
            </ul>
          )}
        </Bloco>

        <Bloco titulo="Recebimentos">
          <ul className="space-y-1">
            {c.pagamentos.map((p) => (
              <li key={p.forma} className="flex justify-between gap-3">
                <span>{p.forma}</span>
                <span className="shrink-0 text-slate-500">
                  {p.qtd}x · {brl(p.valor)}
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-slate-500">
            Recebido {brl(c.recebido)} × contas {brl(c.movimento.total)}
            {Math.abs(c.recebido - c.movimento.total) >= 0.01
              ? ` (${c.recebido > c.movimento.total ? '+' : '−'}${brl(Math.abs(c.recebido - c.movimento.total))})`
              : ''}
            {c.movimento.desconto > 0 ? ` · descontos ${brl(c.movimento.desconto)}` : ''}
          </p>
          {c.permuta && (c.permuta.lancado >= 0.01 || c.permuta.estornado >= 0.01) && (
            <p className="mt-1 text-xs text-slate-500">
              Permuta (crédito de consumo, não é dinheiro — fora do recebido):{' '}
              {c.permuta.lancado >= 0.01 ? `lançado ${brl(c.permuta.lancado)} (${c.permuta.qtd}x)` : ''}
              {c.permuta.lancado >= 0.01 && c.permuta.estornado >= 0.01 ? ' · ' : ''}
              {c.permuta.estornado >= 0.01 ? `estornado ${brl(c.permuta.estornado)}` : ''}
            </p>
          )}
          {c.descontos.length > 0 && (
            <p className="mt-1 text-xs text-amber-700">
              Desconto alto:{' '}
              {c.descontos.map((d) => `mesa/comanda ${d.numero ?? '—'} ${brl(d.desconto)} (pagou ${brl(d.pago)})`).join(' · ')}
            </p>
          )}
        </Bloco>

        <Bloco titulo="Mais vendidos">
          <ul className="space-y-1">
            {c.top.map((t) => (
              <li key={t.nome} className="flex justify-between gap-3">
                <span className="truncate">{t.nome}</span>
                <span className="shrink-0 text-slate-500">
                  {int(t.qtd)} · {brl(t.valor)}
                </span>
              </li>
            ))}
          </ul>
        </Bloco>
      </div>

      {temCaixa(c.caixa) && (
        <div className="mt-3">
          <CaixaDoDia cx={c.caixa} />
        </div>
      )}
      <Portadores c={c} />

      {(c.avaliacoes.baixas.length > 0 ||
        c.reservas.total > 0 ||
        c.listaEspera > 0 ||
        c.quedas.length > 0 ||
        c.jornadasLongas.length > 0) && (
        <div className="mt-3 rounded-lg border border-slate-200 bg-white p-4 text-sm text-slate-700">
          <ul className="space-y-1">
            {c.avaliacoes.baixas.map((a, i) => (
              <li key={`a${i}`}>
                <span className="font-medium text-amber-700">Nota {a.nota}</span> · mesa {a.mesa ?? '—'} às {a.hora}
                {a.comentario ? ` — “${a.comentario}”` : ''}
              </li>
            ))}
            {c.reservas.total > 0 && (
              <li>
                Reservas: {c.reservas.total} ({pl(c.reservas.pessoas, 'pessoa', 'pessoas')}) ·{' '}
                {pl(c.reservas.sentadas, 'veio', 'vieram')} · {pl(c.reservas.noShow, 'faltou', 'faltaram')}
                {c.reservas.canceladas > 0
                  ? ` · ${pl(c.reservas.canceladas, 'cancelada antes', 'canceladas antes')}`
                  : ''}
              </li>
            )}
            {c.listaEspera > 0 && <li>Lista de espera: {pl(c.listaEspera, 'nome', 'nomes')}</li>}
            {c.quedas.map((k, i) => (
              <li key={`q${i}`}>
                Loja fora do ar às {k.hora} por {k.minutos} min
              </li>
            ))}
            {c.jornadasLongas.length > 0 && (
              <li>
                Jornada acima de 11 h: {c.jornadasLongas.map((j) => `${j.nome.split(' ')[0]} ${horas(j.minutos)}`).join(' · ')}
              </li>
            )}
          </ul>
        </div>
      )}
    </section>
  );
}

export default async function RelatorioDiarioPage(props: { searchParams: Promise<SP> }) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect('/login');
  await exigirPerm(user.id, 'relatorio.read');

  const sp = await props.searchParams;
  const ultimo = ultimoDiaFechado();
  // dia operacional em andamento (vira às 05:00)
  const emAndamento = dateToBrYmd(new Date(Date.now() - 5 * 3600 * 1000));
  const pedido = sp.dia && /^\d{4}-\d{2}-\d{2}$/.test(sp.dia) ? sp.dia : ultimo;
  const dia = pedido > emAndamento ? emAndamento : pedido;

  const filiais = await filiaisDoUsuario(user.id);
  const ids = filiais.map((f) => f.id);
  const comUrl = ids.length
    ? await db
        .select({ id: schema.filial.id, caixaUrl: schema.filial.caixaUrl })
        .from(schema.filial)
        .where(inArray(schema.filial.id, ids))
    : [];
  const urlPorId = new Map(comUrl.map((f) => [f.id, f.caixaUrl]));

  const [casas, orgsDono, folhaMes] = await Promise.all([
    montarRelatorioFiliais(
      filiais.map((f) => ({ id: f.id, nome: f.nome, caixa_url: urlPorId.get(f.id) ?? null })),
      dia,
    ),
    organizacoesDoDono(user.id),
    // folha ÷ faturamento do mês do dia; se falhar, a linha só não aparece
    Promise.all(filiais.map((f) => calcularFolhaFaturamento(f.id, dia.slice(0, 7)).catch(() => null))),
  ]);
  const folhaPorCasa = new Map(folhaMes.filter((x) => x != null).map((x) => [x.filialId, x]));
  const orgDono = orgsDono[0] ?? null;
  const [config, envios, modelo, destinosCasa] = orgDono
    ? await Promise.all([
        lerConfig(orgDono.id),
        ultimosEnvios(orgDono.id),
        estadoDoModelo(),
        destinosDaOrganizacao(orgDono.id),
      ])
    : [null, [], null, []];
  const listaReservas = orgDono ? await destinosReservas(orgDono.id).catch(() => []) : [];

  const totalPdv = casas.reduce((s, c) => s + c.movimento.total, 0);
  const ticketsEvento = casas.reduce((s, c) => s + ticketsDeEvento(c), 0);
  const total = totalPdv + ticketsEvento;
  const contas = casas.reduce((s, c) => s + c.movimento.contas, 0);
  const semana = casas.reduce((s, c) => s + c.semanaPassada.total, 0);
  const demoraItens = casas.reduce((s, c) => s + c.cancelamentos.demora.itens, 0);
  const demoraValor = casas.reduce((s, c) => s + c.cancelamentos.demora.valor, 0);
  const noPonto = casas.reduce((s, c) => s + c.equipe.total, 0);
  const avTotal = casas.reduce((s, c) => s + c.avaliacoes.total, 0);
  const avMedia = avTotal
    ? casas.reduce((s, c) => s + (c.avaliacoes.media ?? 0) * c.avaliacoes.total, 0) / avTotal
    : null;
  const variacao = semana > 0 ? ((total - semana) / semana) * 100 : null;
  const servicoTotal = casas.reduce((s, c) => s + c.movimento.servico, 0);
  const semServicoTotal = casas.reduce(
    (s, c) => {
      const x = c.movimento.semServico;
      return x
        ? {
            contas: s.contas + x.contas,
            deContas: s.deContas + x.deContas,
            valor: s.valor + x.valor,
            contasSp: s.contasSp + x.contasSp,
            deContasSp: s.deContasSp + x.deContasSp,
          }
        : s;
    },
    { contas: 0, deContas: 0, valor: 0, contasSp: 0, deContasSp: 0 },
  );

  return (
    <main className="min-h-screen bg-slate-50">
      <AppHeader userEmail={user.email} />
      <section className="mx-auto max-w-7xl space-y-5 px-6 py-10">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold text-slate-900">Relatório diário das casas</h1>
            <p className="mt-1 text-sm text-slate-500">
              {rotuloDia(dia)} — do dia às 05:00 até as 05:00 do dia seguinte
              {dia === emAndamento ? ' (dia em andamento, números parciais)' : ''}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <Link
              href={`/relatorios/diario?dia=${somaDias(dia, -1)}`}
              className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-slate-700 hover:bg-slate-50"
            >
              ← Dia anterior
            </Link>
            <form action="/relatorios/diario" className="flex items-center gap-2">
              <input
                type="date"
                name="dia"
                defaultValue={dia}
                max={emAndamento}
                className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-slate-700"
              />
              <button type="submit" className="rounded-lg bg-slate-900 px-3 py-2 font-medium text-white hover:bg-slate-700">
                Ver
              </button>
            </form>
            {dia < emAndamento && (
              <Link
                href={`/relatorios/diario?dia=${somaDias(dia, 1)}`}
                className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-slate-700 hover:bg-slate-50"
              >
                Dia seguinte →
              </Link>
            )}
          </div>
        </div>

        {casas.length === 0 ? (
          <p className="text-sm text-slate-500">Nenhuma casa disponível.</p>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
              <KPI
                label="Faturamento das casas"
                valor={brl(total)}
                sub={
                  [
                    ticketsEvento > 0 ? `contas ${brl(totalPdv)} + evento ${brl(ticketsEvento)}` : null,
                    variacao == null ? null : `${variacao >= 0 ? '+' : ''}${variacao.toFixed(0)}% × semana passada (${brl(semana)})`,
                  ]
                    .filter(Boolean)
                    .join(' · ') || undefined
                }
              />
              <KPI label="Contas" valor={int(contas)} sub={contas ? `ticket ${brl(totalPdv / contas)}` : undefined} />
              <KPI label="Equipe no ponto" valor={int(noPonto)} sub="quem bateu ponto no dia" />
              <KPI
                label="Cancelado por demora"
                valor={demoraItens ? pl(demoraItens, 'item', 'itens') : 'nenhum'}
                sub={demoraItens ? brl(demoraValor) : undefined}
                cor={demoraItens ? 'text-rose-700' : 'text-emerald-700'}
              />
              <KPI
                label="Avaliações"
                valor={avMedia != null ? avMedia.toFixed(1).replace('.', ',') : '—'}
                sub={`${avTotal} no dia`}
              />
            </div>

            <Dez comServico={total} semServico={total - servicoTotal} servico={servicoTotal} sem={semServicoTotal} />

            {casas.map((c) => (
              <Casa key={c.filialId} c={c} ff={folhaPorCasa.get(c.filialId) ?? null} />
            ))}
          </>
        )}

        {orgDono && config && modelo && (
          <EnvioCard
            organizacaoId={orgDono.id}
            ativo={config.ativo}
            telefones={config.telefones}
            pontoAberto={config.pontoAberto}
            envios={envios}
            dia={dia}
            diaRotulo={rotuloDia(dia)}
            modelo={modelo}
            textoModelo={TEXTO_MODELO}
            nomesPorCasa={destinosCasa.map((d) => d.nome)}
          />
        )}
        {orgDono && config && (
          <section className="mt-6 rounded-xl border border-slate-200 bg-white p-4">
            <DestinosCasaCard
              organizacaoId={orgDono.id}
              destinos={destinosCasa}
              filiais={filiais.map((f) => ({ id: f.id, nome: f.nome }))}
              ontem={ultimoDiaFechado()}
            />
          </section>
        )}
        {orgDono && config && (
          <section className="mt-6 rounded-xl border border-slate-200 bg-white p-4">
            <DestinosReservasCard
              organizacaoId={orgDono.id}
              destinos={listaReservas}
              filiais={filiais.map((f) => ({ id: f.id, nome: f.nome }))}
            />
          </section>
        )}
      </section>
    </main>
  );
}
