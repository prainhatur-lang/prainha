// Faltas do ponto na folha mensal CLT (dono 04/12/2026: "Aida no concilia não tem
// 4 faltas do ponto" / "Folga trabalhada compensa").
//
// Falta = dia de TRABALHO na escala do mês (/rh/escala-mensal, com a troca de folga
// do tablet), sem batida em casa nenhuma (pelo CPF) e sem atestado que abone.
// Semana de segunda a domingo: folga da escala que a pessoa TRABALHOU compensa uma
// falta da mesma semana (a mais antiga primeiro). O que sobra desconta o dia, e a
// semana que ficou com falta perde o DSR (Lei 605/49, art. 6º) — 1 dia por semana.
// Falta que sobrou na semana ainda compensa com folga trabalhada de outra semana do
// mesmo mês que ficou sem uso (dono 05/12/2026: "Sim, compensar no mês").
// Dia em que NINGUÉM bateu ponto na casa da escala (casa fechada ou ponto fora do
// ar — Tabuará, dom 15/11/2026: 7 escalados, nenhuma batida) não é falta de ninguém.
// Dia sem linha na escala não vira falta. Quem não bateu ponto nenhum no mês fica
// de fora (não usa ponto: o salário sai inteiro, como antes). Só conta até ontem.
//
// Falta compensada com HORAS a mais (dono 07/12/2026, caso Arleide nov/26: "Sim,
// compensa"): linha `compensa_falta` no banco de horas (minutos 0, não mexe no saldo,
// porque o banco já tira o dia sem batida e soma a hora a mais) no dia da falta — o
// dia não desconta e, sem outra falta na semana, o DSR fica. Linha `desconto_folha`
// (minutos POSITIVOS, devolve ao banco o que a folha cobrou) com dia dentro do mês:
// as horas que as horas a mais não cobriram saem como horas na folha (`descontoMin`).
//
// Falta paga pelo SALDO do banco de horas (dono 09/12/2026, caso Cláudio nov/26: "tinha
// umas horas a mais, então a gente precisava bater essas horas, banco de horas. Não é
// para descontar"): a falta que sobrou depois das folgas trabalhadas sai do banco de
// horas da pessoa, se o saldo no fim do mês cobre. O banco já tirou o dia sem batida
// (lista "sem batida" de /rh/banco-horas), então aqui só se confere que, com as faltas
// tiradas, o saldo do fim do mês fica >= 0 — a mais antiga primeiro. A coberta não
// desconta o dia nem o DSR da semana (sem outra falta descontada). O que o saldo não
// cobre segue descontando como antes. Sem linha nova no banco: ele já está certo.
//
// O TRCT segue com a conta dele (lib/rh/trct-faltas.ts) — aqui é só a folha mensal.

import { db, schema } from '@concilia/db';
import { and, gte, inArray, isNull, lte } from 'drizzle-orm';
import { diasAtrasBr, hojeBr } from '@/lib/datas';
import { trocasForaDaEscala } from '@/lib/rh/troca-folga';
import { montarBancoHoras } from '@/lib/rh/banco-horas-linhas';

export interface FaltasFolha {
  /** Dias de falta que sobraram depois da compensação (YYYY-MM-DD). */
  faltas: string[];
  /** Um dia por semana que ficou com falta: a data da primeira falta que sobrou. */
  dsr: string[];
  /** Faltas compensadas por folga trabalhada (da mesma semana ou, sobrando, de outra semana do mês). */
  compensadas: { falta: string; folga: string; porHoras?: boolean }[];
  /** Minutos que faltaram e saem como horas na folha (linhas `desconto_folha` do banco). */
  descontoMin?: number;
  /** Saldo do banco de horas no fim do mês (minutos), quando foi consultado pra pagar falta (09/12/2026). */
  bancoSaldoFimMin?: number;
}

/** Tipos do banco de horas usados aqui (07/12/2026). */
export const BANCO_TIPO_COMPENSA_FALTA = 'compensa_falta';
export const BANCO_TIPO_DESCONTO_FOLHA = 'desconto_folha';

function mais(data: string, n: number): string {
  const [a, m, d] = data.split('-').map(Number);
  return new Date(Date.UTC(a!, m! - 1, d! + n)).toISOString().slice(0, 10);
}
function segundaDa(data: string): string {
  const [a, m, d] = data.split('-').map(Number);
  const dow = (new Date(Date.UTC(a!, m! - 1, d!)).getUTCDay() + 6) % 7;
  return mais(data, -dow);
}

/** Banco de horas do mês somando os cadastros da pessoa: saldo no fim e o que tirou de cada dia sem batida. */
async function bancoDoMes(
  cadastros: { id: string; filialId: string }[],
  mes: string,
): Promise<{ saldoFimMin: number; tirou: Map<string, number> } | null> {
  if (cadastros.length === 0) return null;
  let achou = false;
  let saldoFimMin = 0;
  const tirou = new Map<string, number>();
  for (const c of cadastros) {
    try {
      const b = await montarBancoHoras(c.filialId, hojeBr(), mes, { funcionarioId: c.id });
      const linha = b.linhas.find((l) => l.id === c.id);
      const m = linha?.mes;
      if (!m) continue;
      achou = true;
      // Saldo negativo do Stelanto não conferido não trava a falta (dono 09/12/2026).
      saldoFimMin += m.saldoFimMin - (linha.stelantoPendenteMin ?? 0);
      for (const d of m.semBatidaLista ?? []) tirou.set(d.dia, (tirou.get(d.dia) ?? 0) + d.min);
    } catch (e) {
      console.error('[folha-faltas] banco de horas:', e);
    }
  }
  return achou ? { saldoFimMin, tirou } : null;
}

export async function faltasDoMesPorCpf(cpfs: string[], ini: string, fim: string): Promise<Map<string, FaltasFolha>> {
  const saida = new Map<string, FaltasFolha>();
  if (cpfs.length === 0) return saida;
  const ontem = diasAtrasBr(1);
  // Semana inteira em volta do mês, pra compensação valer na semana que atravessa o mês.
  const de = segundaDa(ini);
  const domFim = mais(segundaDa(fim), 6);
  const ate = domFim < ontem ? domFim : ontem;
  if (de > ate) return saida;

  const funcs = await db
    .select({ id: schema.funcionario.id, cpf: schema.funcionario.cpf, filialId: schema.funcionario.filialId })
    .from(schema.funcionario)
    .where(inArray(schema.funcionario.cpf, cpfs));
  const cpfDoFunc = new Map<string, string>();
  for (const f of funcs) if (f.cpf) cpfDoFunc.set(f.id, f.cpf);
  const cadastrosDoCpf = new Map<string, { id: string; filialId: string }[]>();
  for (const f of funcs) {
    if (!f.cpf || !f.filialId) continue;
    const l = cadastrosDoCpf.get(f.cpf) ?? [];
    l.push({ id: f.id, filialId: f.filialId });
    cadastrosDoCpf.set(f.cpf, l);
  }
  const ids = [...cpfDoFunc.keys()];
  if (ids.length === 0) return saida;

  const [batidas, escala, atestados, trocas, acertos] = await Promise.all([
    db
      .selectDistinct({ funcionarioId: schema.pontoBatida.funcionarioId, dia: schema.pontoBatida.diaOperacional })
      .from(schema.pontoBatida)
      .where(
        and(
          inArray(schema.pontoBatida.funcionarioId, ids),
          isNull(schema.pontoBatida.excluidaEm),
          gte(schema.pontoBatida.diaOperacional, de),
          lte(schema.pontoBatida.diaOperacional, ate),
        ),
      ),
    db
      .select({ funcionarioId: schema.rhEscalaDia.funcionarioId, filialId: schema.rhEscalaDia.filialId, dia: schema.rhEscalaDia.dia, folga: schema.rhEscalaDia.folga })
      .from(schema.rhEscalaDia)
      .where(and(inArray(schema.rhEscalaDia.funcionarioId, ids), gte(schema.rhEscalaDia.dia, de), lte(schema.rhEscalaDia.dia, ate))),
    db
      .select({
        funcionarioId: schema.funcionarioAtestado.funcionarioId,
        de: schema.funcionarioAtestado.dataInicio,
        ate: schema.funcionarioAtestado.dataFim,
        abona: schema.funcionarioAtestado.abona,
        origem: schema.funcionarioAtestado.origem,
      })
      .from(schema.funcionarioAtestado)
      .where(
        and(
          inArray(schema.funcionarioAtestado.funcionarioId, ids),
          isNull(schema.funcionarioAtestado.canceladoEm),
          lte(schema.funcionarioAtestado.dataInicio, ate),
          gte(schema.funcionarioAtestado.dataFim, de),
        ),
      ),
    trocasForaDaEscala(ids, de, ate).catch((e) => {
      console.error('[folha-faltas] trocas de folga:', e);
      return new Map<string, Map<string, boolean>>();
    }),
    db
      .select({
        funcionarioId: schema.bancoHorasLancamento.funcionarioId,
        dia: schema.bancoHorasLancamento.dia,
        minutos: schema.bancoHorasLancamento.minutos,
        tipo: schema.bancoHorasLancamento.tipo,
      })
      .from(schema.bancoHorasLancamento)
      .where(
        and(
          inArray(schema.bancoHorasLancamento.funcionarioId, ids),
          inArray(schema.bancoHorasLancamento.tipo, [BANCO_TIPO_COMPENSA_FALTA, BANCO_TIPO_DESCONTO_FOLHA]),
          gte(schema.bancoHorasLancamento.dia, de < ini ? de : ini),
          lte(schema.bancoHorasLancamento.dia, fim),
        ),
      ),
  ]);
  const compensaHoras = new Set<string>();
  const descontoMin = new Map<string, number>();
  for (const a of acertos) {
    const cpf = cpfDoFunc.get(a.funcionarioId);
    if (!cpf) continue;
    const dia = String(a.dia);
    if (a.tipo === BANCO_TIPO_COMPENSA_FALTA) compensaHoras.add(`${cpf}|${dia}`);
    else if (dia >= ini && dia <= fim && a.minutos > 0) descontoMin.set(cpf, (descontoMin.get(cpf) ?? 0) + a.minutos);
  }

  // Casa sem batida nenhuma no dia: o dia de trabalho daquela escala não conta.
  const casas = [...new Set(escala.map((e) => e.filialId).filter((x): x is string => !!x))];
  const casaAbriu = new Set<string>();
  if (casas.length > 0) {
    const dias = await db
      .selectDistinct({ filialId: schema.pontoBatida.filialId, dia: schema.pontoBatida.diaOperacional })
      .from(schema.pontoBatida)
      .where(
        and(
          inArray(schema.pontoBatida.filialId, casas),
          isNull(schema.pontoBatida.excluidaEm),
          gte(schema.pontoBatida.diaOperacional, de),
          lte(schema.pontoBatida.diaOperacional, ate),
        ),
      );
    for (const d of dias) casaAbriu.add(`${d.filialId}|${d.dia}`);
  }

  // Por CPF: dia com batida; dia de trabalho / de folga na escala; dia coberto por atestado.
  const bateu = new Map<string, Set<string>>();
  const trabalho = new Map<string, Set<string>>();
  const folga = new Map<string, Set<string>>();
  const por = (m: Map<string, Set<string>>, cpf: string) => {
    let s = m.get(cpf);
    if (!s) m.set(cpf, (s = new Set<string>()));
    return s;
  };
  for (const b of batidas) {
    const cpf = cpfDoFunc.get(b.funcionarioId);
    if (cpf && b.dia) por(bateu, cpf).add(String(b.dia));
  }
  // Escala por cadastro (a troca do tablet troca o dia daquele cadastro); depois junta
  // por CPF: trabalha em alguma casa = dia de trabalho; senão, folga marcada = folga.
  const escPorFunc = new Map<string, Map<string, boolean>>();
  for (const e of escala) {
    const m = escPorFunc.get(e.funcionarioId) ?? new Map<string, boolean>();
    // Dia de trabalho numa casa que não teve ponto nenhum: fica sem linha (nem falta, nem folga).
    if (!e.folga && e.filialId && !casaAbriu.has(`${e.filialId}|${e.dia}`)) continue;
    m.set(String(e.dia), e.folga);
    escPorFunc.set(e.funcionarioId, m);
  }
  for (const [fid, dias] of trocas) {
    const m = escPorFunc.get(fid) ?? new Map<string, boolean>();
    for (const [dia, f] of dias) m.set(dia, f);
    escPorFunc.set(fid, m);
  }
  for (const [fid, dias] of escPorFunc) {
    const cpf = cpfDoFunc.get(fid);
    if (!cpf) continue;
    for (const [dia, f] of dias) por(f ? folga : trabalho, cpf).add(dia);
  }
  const coberto = (cpf: string, dia: string) =>
    atestados.some(
      (a) => cpfDoFunc.get(a.funcionarioId) === cpf && (a.abona !== false || a.origem === 'inss') && String(a.de) <= dia && dia <= String(a.ate),
    );

  for (const cpf of new Set(cpfs)) {
    const pontos = bateu.get(cpf);
    // Sem ponto nenhum no mês: não usa ponto, não tem falta a tirar daqui.
    if (!pontos || ![...pontos].some((d) => d >= ini && d <= fim)) continue;
    const trab = trabalho.get(cpf) ?? new Set<string>();
    const folg = folga.get(cpf) ?? new Set<string>();
    const r: FaltasFolha = { faltas: [], dsr: [], compensadas: [] };
    const sobras: string[] = [];
    const folgasSemUso: string[] = [];
    for (let seg = de; seg <= ate; seg = mais(seg, 7)) {
      const faltou: string[] = [];
      const folgaTrabalhada: string[] = [];
      for (let d = seg; d <= mais(seg, 6) && d <= ate; d = mais(d, 1)) {
        if (trab.has(d)) {
          if (!pontos.has(d) && !coberto(cpf, d)) faltou.push(d);
        } else if (folg.has(d) && pontos.has(d)) folgaTrabalhada.push(d);
      }
      const n = Math.min(faltou.length, folgaTrabalhada.length);
      for (let i = 0; i < n; i++) r.compensadas.push({ falta: faltou[i]!, folga: folgaTrabalhada[i]! });
      sobras.push(...faltou.slice(n));
      folgasSemUso.push(...folgaTrabalhada.slice(n));
    }
    // Falta que sobrou na semana: compensa com folga trabalhada de OUTRA semana do
    // mesmo mês que ficou sem uso (dono 05/12/2026: "Sim, compensar no mês" — quem
    // trabalhou no mês mais folgas do que faltou não tem falta). A mais antiga primeiro.
    const noMes = (d: string) => d >= ini && d <= fim;
    const folgasDoMes = folgasSemUso.filter(noMes);
    const restam: string[] = [];
    for (const f of sobras) {
      const folgaDoMes = noMes(f) ? folgasDoMes.shift() : undefined;
      if (folgaDoMes) r.compensadas.push({ falta: f, folga: folgaDoMes });
      else if (compensaHoras.has(`${cpf}|${f}`)) r.compensadas.push({ falta: f, folga: f, porHoras: true });
      else restam.push(f);
    }
    // Falta que sobrou: paga pelo saldo do banco de horas, se cobre (dono 09/12/2026).
    const restamNoMes = restam.filter(noMes);
    if (restamNoMes.length > 0) {
      const banco = await bancoDoMes(cadastrosDoCpf.get(cpf) ?? [], ini.slice(0, 7));
      if (banco) {
        r.bancoSaldoFimMin = banco.saldoFimMin;
        // Saldo sem as faltas que o banco já tirou; cada falta coberta gasta o que o banco tirou dela.
        let saldo = banco.saldoFimMin + restamNoMes.reduce((s, f) => s + (banco.tirou.get(f) ?? 0), 0);
        const pagas = new Set<string>();
        for (const f of restamNoMes) {
          const custo = banco.tirou.get(f);
          if (custo === undefined || saldo - custo < 0) break;
          saldo -= custo;
          pagas.add(f);
          r.compensadas.push({ falta: f, folga: f, porHoras: true });
        }
        if (pagas.size > 0) {
          const ficam = restam.filter((f) => !pagas.has(f));
          restam.length = 0;
          restam.push(...ficam);
        }
      }
    }
    // O que sobra desconta o dia; cada semana que ficou com falta perde 1 DSR.
    const semanasComFalta = new Set<string>();
    for (const f of restam) {
      r.faltas.push(f);
      const sem = segundaDa(f);
      if (!semanasComFalta.has(sem)) {
        semanasComFalta.add(sem);
        r.dsr.push(f);
      }
    }
    // Só o que é do mês (a semana em volta serviu pra compensar).
    r.faltas = r.faltas.filter((d) => d >= ini && d <= fim);
    r.dsr = r.dsr.filter((d) => d >= ini && d <= fim);
    r.compensadas = r.compensadas.filter((c) => c.falta >= ini && c.falta <= fim);
    const dMin = descontoMin.get(cpf) ?? 0;
    if (dMin > 0) r.descontoMin = dMin;
    if (r.faltas.length > 0 || r.compensadas.length > 0 || dMin > 0) saida.set(cpf, r);
  }
  return saida;
}
