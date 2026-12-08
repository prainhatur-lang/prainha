// Escala do mês (pedido do dono 19/10/2026): grade pessoa × dia pra marcar as
// folgas. 6x1 (Prainha Bar: 2 folgas) — o domingo de folga conta como folga da semana; domingo pela CCT
// (homem 1 a cada 5, mulher a cada 2 semanas). O VT da quinzena conta os dias
// de trabalho daqui. Conta em lib/rh/escala-mensal.ts.

import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { exigirPerm } from '@/lib/exigir-perm';
import { podeUsuario } from '@/lib/permissoes-runtime';
import { filiaisDoUsuario } from '@/lib/filiais';
import { escolherFilial } from '@/lib/filial-ativa';
import { AppHeader } from '@/components/app-header';
import { hojeBr } from '@/lib/datas';
import { folgasPorSemana, montarEscalaMes, regraDaCasa } from '@/lib/rh/escala-mensal';
import { EscalaGrade } from './grade';
import { PendenciasEscalaAviso } from './pendencias';
import { pendenciasEscala, type PendenciasEscala } from '@/lib/rh/escala-pendencias';
import { atestadosNoPeriodo, diasDeAtestado } from '@/lib/rh/atestado';
import { trocasFolgaRecentes, type TrocaFolga } from '@/lib/rh/troca-folga';
import { somarDias } from '@/lib/rh/dia-operacional';
import { escalaMudou, refazerEscalaDaCasa, type EscalaRefeita } from '@/lib/rh/escala-refazer';

export const dynamic = 'force-dynamic';

interface SP {
  filialId?: string;
  mes?: string;
}

const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

function outroMes(mes: string, n: number): string {
  const [a, m] = mes.split('-').map(Number);
  const t = a * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
}

function nomeMes(mes: string): string {
  const [a, m] = mes.split('-').map(Number);
  return `${MESES[m - 1]} ${a}`;
}

export default async function EscalaMensalPage(props: { searchParams: Promise<SP> }) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect('/login');
  await exigirPerm(user.id, 'folha_equipe.read');

  const filiais = await filiaisDoUsuario(user.id);
  const sp = await props.searchParams;
  const filialSelecionada = await escolherFilial(filiais, sp.filialId);
  if (!filialSelecionada) {
    return (
      <main className="min-h-screen bg-slate-50">
        <AppHeader userEmail={user.email} />
        <p className="mx-auto max-w-3xl px-6 py-10 text-sm text-slate-500">Nenhuma filial disponível.</p>
      </main>
    );
  }
  const filial = filialSelecionada;

  const hoje = hojeBr();
  const mes = sp.mes && /^\d{4}-(0[1-9]|1[0-2])$/.test(sp.mes) ? sp.mes : hoje.slice(0, 7);
  // Entrou ou saiu → a escala se refaz ANTES de montar a grade (30/11/2026).
  // Extra — falhou, a grade sai como estava.
  const refeita = await refazerEscalaDaCasa(filial.id, hoje, user.id).catch((e): EscalaRefeita | null => {
    console.error('[escala-mensal] refazer:', e);
    return null;
  });
  const [escala, podeEditar, pendencias] = await Promise.all([
    montarEscalaMes(filial.id, mes, hoje),
    podeUsuario(user.id, 'funcionario.update'),
    // Pendências (31/10/2026): extra — falhou, a grade sai sem o aviso.
    pendenciasEscala(filial.id, hoje).catch((e): PendenciasEscala | null => {
      console.error('[escala-mensal] pendências:', e);
      return null;
    }),
  ]);
  // Atestados do mês (21/10/2026): 🩺 no dia e não conta como divergência.
  const diaAtestado = diasDeAtestado(
    await atestadosNoPeriodo(escala.pessoas.map((p) => p.funcionarioId), escala.dias[0] ?? `${mes}-01`, escala.dias[escala.dias.length - 1] ?? `${mes}-31`),
  );
  const atestados: Record<string, string[]> = {};
  for (const chave of diaAtestado.keys()) {
    const [fid, dia] = chave.split('|');
    (atestados[fid] ??= []).push(dia);
  }
  const link = (m: string) => `?filialId=${filial.id}&mes=${m}`;
  // Trocas de folga feitas no tablet (05/11/2026): extra — falhou, a tela sai sem.
  const trocas = await trocasFolgaRecentes(filial.id, somarDias(hoje, -30)).catch((e): TrocaFolga[] => {
    console.error('[escala-mensal] trocas:', e);
    return [];
  });
  const dm = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;

  return (
    <main className="min-h-screen bg-slate-50">
      <div className="print:hidden">
        <AppHeader userEmail={user.email} />
      </div>

      <section className="mx-auto max-w-[1600px] px-4 py-8">
        <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-slate-900">Escala do mês — {nomeMes(mes)}</h1>
            <p className="mt-1 text-sm text-slate-600">
              {filial.nome} · {regraDaCasa(folgasPorSemana(filial.id))} · domingo:
              homem folga 1 a cada 5, mulher a cada 2 semanas
            </p>
          </div>
          <div className="flex items-center gap-2 text-sm print:hidden">
            <a href={link(outroMes(mes, -1))} className="rounded-md border border-slate-200 bg-white px-3 py-1.5 text-slate-600 hover:bg-slate-50">
              ← {nomeMes(outroMes(mes, -1))}
            </a>
            <a href={link(outroMes(mes, 1))} className="rounded-md border border-slate-200 bg-white px-3 py-1.5 text-slate-600 hover:bg-slate-50">
              {nomeMes(outroMes(mes, 1))} →
            </a>
            <a
              href={`/rh/vale-transporte?filialId=${filial.id}`}
              className="rounded-md border border-slate-200 bg-white px-3 py-1.5 text-slate-600 hover:bg-slate-50"
            >
              Vale transporte
            </a>
            <a
              href={`/rh/feriados?filialId=${filial.id}`}
              className="rounded-md border border-slate-200 bg-white px-3 py-1.5 text-slate-600 hover:bg-slate-50"
            >
              Folga de feriado
            </a>
          </div>
        </div>

        {filiais.length > 1 && (
          <div className="mb-4 flex flex-wrap gap-2 print:hidden">
            {filiais.map((f) => {
              const active = f.id === filial.id;
              return (
                <a
                  key={f.id}
                  href={`?filialId=${f.id}&mes=${mes}`}
                  className={`rounded-md border px-3 py-1.5 text-sm ${
                    active
                      ? 'border-blue-500 bg-blue-50 text-blue-700 font-medium'
                      : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  {f.nome}
                </a>
              );
            })}
          </div>
        )}

        {refeita && escalaMudou(refeita) && (
          <div className="mb-4 rounded-xl border border-sky-200 bg-sky-50 p-3 text-xs text-sky-900">
            <p className="font-semibold">Escala refeita agora</p>
            <ul className="mt-1 list-disc space-y-0.5 pl-4">
              {refeita.saidas.map((s) => (
                <li key={s.funcionarioId}>
                  {s.nome} saiu{s.desligamento ? ` em ${s.desligamento.slice(8, 10)}/${s.desligamento.slice(5, 7)}` : ''}: tirado(a) de{' '}
                  {s.dias.length} {s.dias.length === 1 ? 'dia' : 'dias'} — falta decidir quem cobre (abaixo).
                </li>
              ))}
              {refeita.voltas.map((v) => (
                <li key={v.funcionarioId}>
                  {v.nome} voltou: {v.dias} {v.dias === 1 ? 'dia devolvido' : 'dias devolvidos'} à escala.
                </li>
              ))}
              {refeita.entradas.map((n) => (
                <li key={n.funcionarioId}>
                  {n.nome} entrou: escalado(a) pela folga fixa de {n.de.slice(8, 10)}/{n.de.slice(5, 7)} a {n.ate.slice(8, 10)}/
                  {n.ate.slice(5, 7)} — confira na grade.
                </li>
              ))}
            </ul>
          </div>
        )}

        {refeita && refeita.semFolga.length > 0 && (
          <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
            <p className="font-semibold">Entrou sem folga fixa — escala não gerada</p>
            <ul className="mt-1 list-disc space-y-0.5 pl-4">
              {refeita.semFolga.map((s) => (
                <li key={s.funcionarioId}>
                  {s.nome}
                  {s.cargo ? ` (${s.cargo})` : ''} entrou em {s.admissao.slice(8, 10)}/{s.admissao.slice(5, 7)}: sem jornada fixa
                  nem ponto pra saber o dia da folga, a sugestão sairia sem folga na semana. Marque a folga na grade e salve.
                </li>
              ))}
            </ul>
          </div>
        )}

        {pendencias && <PendenciasEscalaAviso filialId={filial.id} pendencias={pendencias} podeEditar={podeEditar} />}

        <EscalaGrade
          key={`${filial.id}-${mes}`}
          filialId={filial.id}
          mes={mes}
          hoje={hoje}
          dias={escala.dias}
          pessoas={escala.pessoas}
          podeEditar={podeEditar}
          atestados={atestados}
        />

        <div className="mt-8 rounded-lg border border-slate-200 bg-white p-4 print:hidden">
          <h2 className="text-lg font-semibold text-slate-900">🔁 Trocas de folga (tablet do ponto)</h2>
          <p className="mt-1 text-sm text-slate-600">
            Quem foi barrado na entrada troca a folga com um colega no tablet (até 10 dias). A entrada já passa na hora;
            o colega confirma no tablet quando bater o ponto. Confirmada, a escala dos dois muda sozinha aqui na grade.
          </p>
          {trocas.length === 0 ? (
            <p className="mt-3 text-sm text-slate-500">Nenhuma troca nos últimos 30 dias.</p>
          ) : (
            <div className="mt-3 overflow-x-auto">
              <table className="min-w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-left text-slate-500">
                    <th className="py-2 pr-4">Pediu</th>
                    <th className="py-2 pr-4">Trabalha no lugar de</th>
                    <th className="py-2 pr-4">Dia que trabalha</th>
                    <th className="py-2 pr-4">Dia que folga (colega cobre)</th>
                    <th className="py-2 pr-4">Situação</th>
                    <th className="py-2 pr-4">Feita em</th>
                  </tr>
                </thead>
                <tbody>
                  {trocas.map((t) => (
                    <tr key={t.id} className="border-b border-slate-100">
                      <td className="py-2 pr-4 font-medium text-slate-800">{t.solicitante}</td>
                      <td className="py-2 pr-4 text-slate-700">{t.colega}</td>
                      <td className="py-2 pr-4">{dm(t.diaTrabalha)}</td>
                      <td className="py-2 pr-4">{dm(t.diaDevolve)}</td>
                      <td className="py-2 pr-4">
                        {t.status === 'confirmada' ? (
                          <span className="rounded bg-green-100 px-2 py-0.5 text-green-800">
                            ✓ confirmada{t.respondidaEm ? ` ${t.respondidaEm}` : ''}
                            {t.escalaAplicada ? ' · escala mudada' : ''}
                          </span>
                        ) : t.status === 'recusada' ? (
                          <span className="rounded bg-red-100 px-2 py-0.5 text-red-800">
                            ✗ colega recusou{t.respondidaEm ? ` ${t.respondidaEm}` : ''}
                          </span>
                        ) : (
                          <span className="rounded bg-amber-100 px-2 py-0.5 text-amber-800">⏳ esperando o colega</span>
                        )}
                      </td>
                      <td className="py-2 pr-4 text-slate-500">{t.criadaEm}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    </main>
  );
}
