// TRCT × contracheque do mês da saída (dono 09/12/2026: "Para fazer o TRCT, é
// obrigatório você verificar o contra-cheque, não é uma trava. É que para você
// fazer, você tem que ver o cálculo correto").
//
// O mês da saída não tem recibo próprio: vai inteiro no termo. Então o que o
// termo paga pelo mês trabalhado tem que ser o que o contracheque do mês daria
// (lib/rh/contracheque-mes, `contrachequeDaPessoa`). Caso: Nicollas (Mar,
// intermitente, saída 29/11/2026) — o contracheque de novembro dava líquido
// 1.843,40 e o termo saiu com 6,54.
//
// Cálculo puro (sem banco), pra tela e pra conferência por script.

import type { FolhaCalc, RubricaCalc } from '@/lib/rh/folha-mensal';
import type { TrctCalc, VerbaTrct } from '@/lib/rh/trct';

const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;

/** Verbas do termo que são da rescisão, não do mês trabalhado (CLT mensal). */
const SO_DA_RESCISAO = new Set(['61', '63', '65', '66', '68', '69', '70', '71']);
/** Intermitente: 13º, férias e 1/3 do mês saem no contracheque também. */
const SO_DA_RESCISAO_INTERMITENTE = new Set(['61', '66', '69', '70', '71']);
/** Descontos do contracheque que o termo tira dos dias do saldo. */
const FALTAS = new Set(['FALTAS', 'DSRFALTA', 'HORASFALTA']);
/** INSS do contracheque (mês e 13º) e do termo. */
const INSS_FOLHA = new Set(['998', '825']);
const INSS_TRCT = new Set(['112.1', '112.2']);

export interface ConferenciaContracheque {
  /** O que o contracheque paga pelo mês (proventos − faltas). */
  mesContracheque: number;
  /** O que o termo paga pelo mês (verbas que não são só da rescisão). */
  mesTermo: number;
  diferencaMes: number;
  /** Intermitente: o líquido do termo tem que ser o do contracheque. */
  liquidoContracheque: number;
  liquidoTermo: number;
  diferencaLiquido: number | null;
  inssContracheque: number;
  inssTermo: number;
  bate: boolean;
  /** Linhas do mês, lado a lado, pra tela mostrar. */
  linhasContracheque: RubricaCalc[];
  linhasTermo: VerbaTrct[];
}

export function conferirComContracheque(
  termo: TrctCalc,
  cc: FolhaCalc,
  intermitente: boolean,
): ConferenciaContracheque {
  const soRescisao = intermitente ? SO_DA_RESCISAO_INTERMITENTE : SO_DA_RESCISAO;
  const linhasTermo = termo.verbas.filter(
    (v) => v.tipo === 'P' && v.valor > 0 && !soRescisao.has(v.codigo) && !/banco de horas/i.test(v.descricao),
  );
  const mesTermo = r2(linhasTermo.reduce((s, v) => s + v.valor, 0));
  const faltas = r2(cc.rubricas.filter((r) => r.tipo === 'D' && FALTAS.has(r.codigo)).reduce((s, r) => s + r.valor, 0));
  const mesContracheque = r2(cc.proventos - faltas);
  const diferencaMes = r2(mesTermo - mesContracheque);
  const inssContracheque = r2(cc.rubricas.filter((r) => INSS_FOLHA.has(r.codigo)).reduce((s, r) => s + r.valor, 0));
  const inssTermo = r2(termo.verbas.filter((v) => INSS_TRCT.has(v.codigo)).reduce((s, v) => s + v.valor, 0));
  const diferencaLiquido = intermitente ? r2(termo.liquido - cc.liquido) : null;
  const bate = Math.abs(diferencaMes) < 0.05 && (diferencaLiquido == null || Math.abs(diferencaLiquido) < 0.05);
  return {
    mesContracheque,
    mesTermo,
    diferencaMes,
    liquidoContracheque: cc.liquido,
    liquidoTermo: termo.liquido,
    diferencaLiquido,
    inssContracheque,
    inssTermo,
    bate,
    linhasContracheque: cc.rubricas,
    linhasTermo,
  };
}
