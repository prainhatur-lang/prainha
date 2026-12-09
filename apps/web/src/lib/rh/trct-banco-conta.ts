// Banco de horas no TRCT: a conta (sem banco de dados, usada na tela).
//
// Regra do dono (30/11/2026, TRCT de Cauã: "abate nas horas do banco de horas"):
// falta de quem tem saldo no banco não desconta salário nem perde o DSR — sai
// das horas — e o que sobra do banco entra na rescisão no 56.1, hora extra a 50%.
//
// O saldo do banco JÁ vem sem os dias que ficaram sem batida (o dia previsto e
// não trabalhado entra negativo no movimento). Por isso, antes de abater, o
// dia volta pro saldo: abater de novo por cima contaria a falta duas vezes.

import type { FaltasDoPonto } from '@/lib/rh/trct-faltas';
import { MIN_DIA_ESCALA_MES } from '@/lib/rh/banco-horas';

export interface BancoTrct {
  /** Último dia que entrou na conta. */
  ate: string;
  saldoMin: number;
  inicialMin: number | null;
  /** Saldo negativo do Stelanto sem conferência, já tirado do saldoMin (dono 09/12/2026). */
  stelantoPendenteMin?: number;
  acertosMin: number;
  contaDesde: string | null;
  jornadaNome: string | null;
  /** Dias com batida incompleta: não entraram na conta, o saldo pode mudar. */
  incompletos: number;
  /** Dias com mais de 6h sem intervalo batido: contam 0 até acertar o ponto. */
  semIntervaloDias: number;
  /** Dias previstos sem batida no mês da saída, já debitados do saldo. */
  semBatida: { dia: string; min: number }[];
  /** 12x36: o previsto é por dia da semana e não acompanha a escala — não liga sozinho. */
  doze36: boolean;
}

export interface AbatimentoBanco {
  /** Faltas do ponto que o banco cobriu, e as horas que elas gastaram. */
  cobertas: number;
  gastoMin: number;
  /** Faltas que o banco não cobriu: descontam no TRCT como sempre. */
  faltas: number;
  dsr: number;
  /** Dias contados como falta pelo ponto que na jornada da pessoa são folga. */
  folgaJornada: number;
  /** Saldo que sobra depois das faltas: vai pro 56.1. */
  extraMin: number;
}

export function abaterFaltasNoBanco(fp: FaltasDoPonto | null, banco: BancoTrct): AbatimentoBanco {
  const debitado = new Map(banco.semBatida.map((x) => [x.dia, x.min]));
  const foraDoBanco = (d: string) => d > banco.ate || (banco.contaDesde != null && d < banco.contaDesde);
  // As faltas de cada semana: primeiro os dias que o banco debitou, depois os que
  // ele não chegou a ver (antes de começar a conta ou depois do último dia). Dia
  // que o banco viu e não debitou não tinha hora prevista: é folga da jornada.
  const semanas = (fp?.semanas ?? []).map((s) => {
    const dias = s.semPonto.filter((d) => !s.folgas.includes(d));
    const custos = [
      ...dias.filter((d) => debitado.has(d)).map((d) => ({ min: debitado.get(d)!, volta: debitado.get(d)! })),
      ...dias.filter((d) => !debitado.has(d) && foraDoBanco(d)).map(() => ({ min: MIN_DIA_ESCALA_MES, volta: 0 })),
    ].slice(0, s.faltas);
    return { custos, dsr: s.dsr };
  });
  const custos = semanas.flatMap((s) => s.custos);
  // Só volta pro saldo o dia que o banco tinha mesmo debitado.
  let saldo = banco.saldoMin + custos.reduce((t, c) => t + c.volta, 0);
  // O banco cobre da falta mais antiga pra mais nova; o DSR só se perde na
  // semana que ainda ficou com falta.
  let cobertas = 0;
  let gastoMin = 0;
  let faltas = 0;
  let dsr = 0;
  for (const s of semanas) {
    let ficou = 0;
    for (const c of s.custos) {
      if (faltas + ficou === 0 && saldo >= c.min) {
        saldo -= c.min;
        gastoMin += c.min;
        cobertas++;
      } else ficou++;
    }
    faltas += ficou;
    if (ficou > 0) dsr += s.dsr;
  }
  return {
    cobertas,
    gastoMin,
    faltas,
    dsr,
    folgaJornada: (fp?.faltas ?? 0) - custos.length,
    extraMin: Math.max(0, Math.round(saldo)),
  };
}

/** Hora extra a 50% sobre o salário-hora (salário ÷ 220). */
export function valorHoraExtra50(salario: number, min: number): number {
  return Math.round(((salario / 220) * 1.5 * min * 100) / 60) / 100;
}
