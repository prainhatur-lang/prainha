// Cálculo do TRCT (termo de rescisão) pelo próprio sistema (04/11/2026).
// Cálculo puro, sem banco. Usa o mesmo INSS da folha mensal (lib/rh/folha-mensal).
//
// Regras (CLT):
// - Saldo de salário: salário/30 × dias trabalhados no mês do afastamento
//   (mês inteiro = 30, como a folha do contador).
// - Aviso prévio (dispensa sem justa causa): 30 dias + 3 por ano completo,
//   até 90 (Lei 12.506). Indenizado projeta o fim do contrato pro 13º e férias.
//   Acordo (art. 484-A): metade do aviso indenizado e multa do FGTS de 20%.
//   Pedido de demissão sem cumprir o aviso: pode descontar 30 dias (art. 487 §2).
// - Contrato de experiência: no prazo, sem aviso; antes do prazo pelo
//   empregador paga metade dos dias que faltam (art. 479); pelo empregado,
//   pode descontar até essa metade (art. 480).
// - Intermitente (art. 443 §3º) não tem "termo estipulado": arts. 479 e 480
//   NÃO valem. Convocação aceita e descumprida sem justo motivo = multa de
//   50% da remuneração daquela convocação (art. 452-A §4º), em até 30 dias.
// - 13º proporcional: 1/12 por mês do ano com 15 dias ou mais.
// - Férias proporcionais: 1/12 por mês do período aquisitivo com 15 dias ou
//   mais, mais 1/3. Justa causa perde 13º e férias proporcionais.
// - INSS sobre saldo (e 13º à parte); aviso indenizado, férias indenizadas e
//   1/3 não têm INSS nem IR. FGTS 8% sobre saldo, aviso e 13º.
// - IRRF tabela 2026 com a redução da Lei 15.270/2025 (isento até R$ 5.000).
// - Faltas sem atestado (04/11/2026, vêm do ponto): saem do saldo junto com o
//   DSR das semanas com falta (campo 50 "líquido de N faltas e DSR"); no mês
//   da saída o avo do 13º só conta com 15 dias trabalhados; férias seguem a
//   escala do art. 130 (até 5 = 30 dias, 6–14 = 24, 15–23 = 18, 24–32 = 12).
// - Médias das variáveis (dono 02/12/2026: "as verbas rescisórias têm que
//   calcular todas, como manda a lei"): hora extra, adicional noturno, hora
//   noturna reduzida e os reflexos no DSR pagos com habitualidade integram o
//   13º (Lei 4.090), as férias + 1/3 (CLT art. 142 §§5º e 6º) e o aviso prévio
//   indenizado (art. 487 §5º) — Súmulas 60 e 347 do TST, OJ 394 da SDI-1.
//   Conta do contador: total do período ÷ meses do período = média; média ×
//   avos/12. 13º = ano da saída; férias = período aquisitivo; aviso = últimos
//   12 meses. Entra em `variaveis` (um valor por mês, com o mês da saída).

import { calcularInss } from './folha-mensal';

export type TipoRescisao =
  | 'sem_justa_causa'
  | 'pedido_demissao'
  | 'acordo'
  | 'justa_causa'
  | 'experiencia_fim'
  | 'experiencia_empregador'
  | 'experiencia_empregado';

export type AvisoPrevio = 'indenizado' | 'trabalhado' | 'nao_cumprido' | 'dispensado';

export const TIPO_LABEL: Record<TipoRescisao, string> = {
  sem_justa_causa: 'Dispensa sem justa causa (pela empresa)',
  pedido_demissao: 'Pedido de demissão',
  acordo: 'Acordo entre as partes (art. 484-A)',
  justa_causa: 'Dispensa por justa causa',
  experiencia_fim: 'Fim do contrato de experiência no prazo',
  experiencia_empregador: 'Experiência encerrada antes do prazo pela empresa (art. 479)',
  experiencia_empregado: 'Experiência encerrada antes do prazo pelo empregado (art. 480)',
};

/** Código de afastamento do TRCT / eSocial (campo 26/27 do termo). */
export const CODIGO_AFASTAMENTO: Record<TipoRescisao, string> = {
  sem_justa_causa: 'SJ2',
  pedido_demissao: 'PD0',
  acordo: 'SJ1',
  justa_causa: 'JC2',
  experiencia_fim: 'FT1',
  experiencia_empregador: 'RA2',
  experiencia_empregado: 'RA1',
};

/** Campo 22 do TRCT oficial (texto da causa do afastamento). */
export const CAUSA_AFASTAMENTO: Record<TipoRescisao, string> = {
  sem_justa_causa: 'Despedida sem justa causa, pelo empregador',
  pedido_demissao: 'Rescisão contratual a pedido do empregado',
  acordo: 'Rescisão por acordo entre as partes (art. 484-A da CLT)',
  justa_causa: 'Despedida por justa causa, pelo empregador',
  experiencia_fim: 'Extinção normal do contrato de trabalho por prazo determinado',
  experiencia_empregador: 'Rescisão antecipada, pelo empregador, do contrato de trabalho por prazo determinado',
  experiencia_empregado: 'Rescisão antecipada, pelo empregado, do contrato de trabalho por prazo determinado',
};

export const AVISO_LABEL: Record<AvisoPrevio, string> = {
  indenizado: 'Indenizado',
  trabalhado: 'Trabalhado',
  nao_cumprido: 'Não cumprido (descontar do empregado)',
  dispensado: 'Dispensado pela empresa (sem desconto)',
};

export function tipoTemAviso(t: TipoRescisao): boolean {
  return t === 'sem_justa_causa' || t === 'pedido_demissao' || t === 'acordo';
}
export function tipoEhExperiencia(t: TipoRescisao): boolean {
  return t === 'experiencia_fim' || t === 'experiencia_empregador' || t === 'experiencia_empregado';
}

export interface VerbaTrct {
  codigo: string;
  descricao: string;
  referencia: string;
  valor: number;
  tipo: 'P' | 'D';
}

export interface ExtraTrct {
  descricao: string;
  valor: number;
  tipo: 'P' | 'D';
  /** Provento que entra no INSS, FGTS e IR (ex.: adicional noturno do mês). */
  tributavel?: boolean;
  /** Código da rubrica no TRCT oficial (ex.: '55' adicional noturno). */
  codigo?: string;
}

export interface TrctInput {
  salario: number;
  admissao: string; // YYYY-MM-DD
  afastamento: string; // último dia trabalhado
  tipo: TipoRescisao;
  aviso: AvisoPrevio;
  /** Fim previsto do contrato de experiência. */
  fimExperiencia?: string | null;
  /** Experiência encerrada pelo empregado: descontar a indenização do art. 480. */
  descontarArt480?: boolean;
  /** Contrato intermitente: sem prazo estipulado, arts. 479/480 não se aplicam. */
  intermitente?: boolean;
  /**
   * Intermitente: o mês da saída pela folha (horas do ponto × valor da hora, DSR 1/6,
   * férias + 1/3 e 13º proporcionais do mês). Com isso o termo NÃO trata o valor da
   * hora como salário mensal (caso Nicollas, Mar, 30/11/2026: R$ 7,59/h virou "22 dias"
   * = R$ 5,87 e as 188,78 h de novembro ficaram sem pagar). Sem valor = conta antiga.
   */
  mesIntermitente?: MesIntermitenteTrct | null;
  /**
   * Virou CLT mensal depois de um período como intermitente: 13º e férias só contam
   * a partir daqui (o intermitente já recebeu os dois proporcionais a cada pagamento —
   * skill conta-trabalhista). Aviso e FGTS seguem pela admissão. Sem valor = admissão.
   */
  inicioAvos?: string | null;
  /** Períodos de férias vencidas não gozadas (0, 1 ou 2). */
  feriasVencidas?: number;
  /** 13º já adiantado no ano (1ª parcela). */
  adiantamento13?: number;
  dependentesIr?: number;
  /** Saldo do FGTS na conta pra multa (se não souber, o sistema estima). */
  saldoFgts?: number | null;
  extras?: ExtraTrct[];
  /** Salário-família do mês (cotas × valor, proporcional aos dias). Fora do INSS. */
  salarioFamilia?: number;
  /** Faltas sem justificativa no mês da saída (dias). */
  faltas?: number;
  /** DSR perdido pelas semanas com falta (dias). */
  dsrPerdidos?: number;
  /** Faltas no período aquisitivo das férias (art. 130). Sem valor = as do mês. */
  faltasFerias?: number;
  /**
   * Variáveis de cada mês (hora extra, noturno, hora reduzida e reflexos no DSR),
   * com o mês da saída. Entram pela média no 13º, férias + 1/3 e aviso indenizado.
   */
  variaveis?: VariavelTrct[];
}

export interface MesIntermitenteTrct {
  horas: number;
  valorHora: number;
  valorHoras: number;
  dsr: number;
  ferias: number;
  terco: number;
  decimo: number;
}

export interface VariavelTrct {
  comp: string; // AAAA-MM
  valor: number;
}

/** Como a média das variáveis entrou em cada verba (pra tela mostrar a conta). */
export interface MediasTrct {
  /** Média mensal do ano da saída (total ÷ avos) e o que ela rendeu no 13º. */
  total13: number;
  media13: number;
  valor13: number;
  /** Média mensal do período aquisitivo e o que rendeu nas férias (sem o 1/3). */
  totalFerias: number;
  mediaFerias: number;
  valorFerias: number;
  /** 1/3 sobre as médias das férias. */
  valorTerco: number;
  /** Média dos últimos 12 meses e o que rendeu no aviso indenizado. */
  mediaAviso: number;
  valorAviso: number;
  /** Tudo que as médias somaram ao termo. */
  total: number;
}

/** Dias de férias pelo art. 130 da CLT conforme as faltas do período. */
export function diasFeriasArt130(faltas: number): number {
  if (faltas <= 5) return 30;
  if (faltas <= 14) return 24;
  if (faltas <= 23) return 18;
  if (faltas <= 32) return 12;
  return 0;
}

export interface TrctCalc {
  verbas: VerbaTrct[];
  proventos: number;
  descontos: number;
  liquido: number;
  diasAviso: number;
  fimProjetado: string;
  avos13: number;
  avosFerias: number;
  diasSaldo: number;
  /** Dias tirados do saldo (faltas + DSR perdido). */
  faltasDsr: number;
  /** Dias de férias de direito pelo art. 130 (30 sem faltas). */
  diasFerias: number;
  baseInss: number;
  baseInss13: number;
  fgtsMes: number;
  fgts13: number;
  saldoFgtsEstimado: number;
  multaFgtsPct: number;
  multaFgts: number;
  dataLimite: string;
  avisos: string[];
  /** Médias das variáveis; null quando não há variável nenhuma. */
  medias: MediasTrct | null;
}

const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;
const tr2 = (x: number) => Math.floor(x * 100 + 1e-6) / 100;

function toUtc(ymd: string): Date {
  const [a, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(a, m - 1, d));
}
function ymd(d: Date): string {
  return d.toISOString().slice(0, 10);
}
export function somarDiasYmd(data: string, n: number): string {
  const d = toUtc(data);
  d.setUTCDate(d.getUTCDate() + n);
  return ymd(d);
}
function diasEntre(a: string, b: string): number {
  return Math.round((toUtc(b).getTime() - toUtc(a).getTime()) / 86400000);
}
function ultimoDiaMes(a: number, m: number): number {
  return new Date(Date.UTC(a, m, 0)).getUTCDate();
}
/** Mesma data N meses depois (dia 31 cai no último dia do mês). */
function somarMeses(data: string, n: number): string {
  const [a, m, d] = data.split('-').map(Number);
  const tot = m - 1 + n;
  const na = a + Math.floor(tot / 12);
  const nm = (tot % 12 + 12) % 12 + 1;
  const nd = Math.min(d, ultimoDiaMes(na, nm));
  return `${na}-${String(nm).padStart(2, '0')}-${String(nd).padStart(2, '0')}`;
}
export function anosCompletos(admissao: string, fim: string): number {
  let n = 0;
  while (somarMeses(admissao, 12 * (n + 1)) <= somarDiasYmd(fim, 1)) n++;
  return n;
}

/** Avos do 13º: meses do ano do fim com 15 dias ou mais de contrato. */
export function avos13(admissao: string, fim: string): number {
  const [a] = fim.split('-').map(Number);
  let n = 0;
  for (let m = 1; m <= 12; m++) {
    const ini = `${a}-${String(m).padStart(2, '0')}-01`;
    const ult = `${a}-${String(m).padStart(2, '0')}-${String(ultimoDiaMes(a, m)).padStart(2, '0')}`;
    const de = admissao > ini ? admissao : ini;
    const ate = fim < ult ? fim : ult;
    if (de > ate) continue;
    if (diasEntre(de, ate) + 1 >= 15) n++;
  }
  return n;
}

/** Avos de férias proporcionais no período aquisitivo em curso. */
export function avosFerias(admissao: string, fim: string): { avos: number; inicioPeriodo: string } {
  const anos = anosCompletos(admissao, fim);
  const inicioPeriodo = somarMeses(admissao, 12 * anos);
  let n = 0;
  for (let k = 0; k < 12; k++) {
    const de = somarMeses(inicioPeriodo, k);
    if (de > fim) break;
    const ateMes = somarDiasYmd(somarMeses(inicioPeriodo, k + 1), -1);
    const ate = fim < ateMes ? fim : ateMes;
    if (diasEntre(de, ate) + 1 >= 15) n++;
  }
  return { avos: Math.min(n, 12), inicioPeriodo };
}

/** IRRF mensal 2026 (tabela + redução da Lei 15.270/2025). Base já sem INSS. */
export function calcularIrrf(rendimento: number, inss: number, dependentes = 0): number {
  const legal = inss + dependentes * 189.59;
  const deducao = Math.max(legal, 607.2);
  const base = Math.max(0, rendimento - deducao);
  const faixas: [number, number, number][] = [
    [2428.8, 0, 0],
    [2826.65, 0.075, 182.16],
    [3751.05, 0.15, 394.16],
    [4664.68, 0.225, 675.49],
    [Infinity, 0.275, 908.73],
  ];
  let imposto = 0;
  for (const [teto, aliq, ded] of faixas) {
    if (base <= teto) {
      imposto = base * aliq - ded;
      break;
    }
  }
  imposto = Math.max(0, imposto);
  let reducao = 0;
  if (rendimento <= 5000) reducao = 312.89;
  else if (rendimento <= 7350) reducao = 978.62 - 0.133145 * rendimento;
  return r2(Math.max(0, imposto - Math.min(imposto, reducao)));
}

export function calcularTrct(input: TrctInput): TrctCalc {
  const { salario, admissao, afastamento, tipo } = input;
  const avisos: string[] = [];
  const verbas: VerbaTrct[] = [];
  const P = (codigo: string, descricao: string, referencia: string, valor: number) => {
    if (valor > 0) verbas.push({ codigo, descricao, referencia, valor: r2(valor), tipo: 'P' });
  };
  const D = (codigo: string, descricao: string, referencia: string, valor: number) => {
    if (valor > 0) verbas.push({ codigo, descricao, referencia, valor: r2(valor), tipo: 'D' });
  };
  // Intermitente com o mês pela folha: a base mensal é o que ele ganhou no mês
  // (horas + DSR), nunca o valor da hora.
  const mi = input.intermitente && input.mesIntermitente ? input.mesIntermitente : null;
  const baseMensal = mi ? r2(mi.valorHoras + mi.dsr) : salario;
  const diaria = baseMensal / 30;

  // Saldo de salário.
  const [aa, mm, dd] = afastamento.split('-').map(Number);
  const inicioMes = `${aa}-${String(mm).padStart(2, '0')}-01`;
  const deSaldo = admissao > inicioMes ? admissao : inicioMes;
  const mesInteiro = deSaldo === inicioMes && dd === ultimoDiaMes(aa, mm);
  const diasMes = mesInteiro ? 30 : Math.min(30, diasEntre(deSaldo, afastamento) + 1);
  const faltas = Math.max(0, Math.floor(input.faltas ?? 0));
  const dsrPerdidos = Math.max(0, Math.floor(input.dsrPerdidos ?? 0));
  const faltasDsr = Math.min(diasMes, faltas + dsrPerdidos);
  const diasSaldo = diasMes - faltasDsr;
  const saldo = mi ? r2(mi.valorHoras + mi.dsr) : r2(diaria * diasSaldo);
  const brlH = (x: number) => x.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (mi) {
    // Intermitente recebe pelas horas do ponto (as faltas já não viraram hora).
    P('50', 'Saldo de salário (horas do mês, intermitente)', `${brlH(mi.horas)} h × R$ ${brlH(mi.valorHora)}`, mi.valorHoras);
    P('59', 'DSR sobre as horas (1/6)', '1/6', mi.dsr);
    avisos.push('Intermitente: o mês da saída vai pelas horas do ponto (mesma conta da folha), com férias + 1/3 e 13º proporcionais do mês.');
  } else {
    P(
      '50',
      'Saldo de salário',
      faltasDsr > 0 ? `${diasSaldo} dias (${diasMes} − ${faltas} falta(s) − ${dsrPerdidos} DSR)` : `${diasSaldo} dias`,
      saldo,
    );
  }

  // Extras tributáveis entram no saldo (INSS/FGTS/IR).
  let extrasTrib = 0;
  for (const e of input.extras ?? []) {
    if (!(e.valor > 0)) continue;
    if (e.tipo === 'P') {
      P(e.codigo || '95', e.descricao || 'Outros proventos', e.tributavel ? 'tributável' : '', e.valor);
      if (e.tributavel) extrasTrib += r2(e.valor);
    }
  }

  P('62', 'Salário-família', '', input.salarioFamilia ?? 0);

  // Aviso prévio.
  const anos = anosCompletos(admissao, afastamento);
  let diasAviso = 0;
  let fimProjetado = afastamento;
  let avisoIndenizado = 0;
  let mediaAviso = 0;
  let avisoMedia = 0;
  if (tipoTemAviso(tipo)) {
    if (tipo === 'pedido_demissao') {
      diasAviso = 30;
      if (input.aviso === 'nao_cumprido' && mi) {
        // Intermitente: o aviso (Portaria 349/2018, art. 5º) é pela média dos últimos
        // 12 meses, não pelo mês da saída — o termo não desconta sozinho.
        avisos.push('Intermitente com aviso não cumprido: o termo NÃO desconta o aviso sozinho (a base é a média dos últimos 12 meses, Portaria 349/2018). Se for descontar, lance à mão nos descontos.');
      } else if (input.aviso === 'nao_cumprido') D('103', 'Aviso prévio não cumprido (art. 487 §2)', '30 dias', salario);
      if (input.aviso === 'indenizado') avisos.push('No pedido de demissão a empresa não paga aviso: use "não cumprido" ou "dispensado".');
    } else {
      diasAviso = Math.min(90, 30 + 3 * anos);
      if (input.aviso === 'indenizado') {
        const dias = tipo === 'acordo' ? Math.round(diasAviso / 2) : diasAviso;
        avisoIndenizado = r2(diaria * dias);
        P('69', tipo === 'acordo' ? 'Aviso prévio indenizado (metade, art. 484-A)' : 'Aviso prévio indenizado', `${dias} dias`, avisoIndenizado);
        // Média das variáveis dos últimos 12 meses (art. 487 §5º).
        const compFim = afastamento.slice(0, 7);
        const compIni12 = somarMeses(`${compFim}-01`, -11).slice(0, 7);
        const compDe = admissao.slice(0, 7) > compIni12 ? admissao.slice(0, 7) : compIni12;
        const nMeses = (Number(compFim.slice(0, 4)) - Number(compDe.slice(0, 4))) * 12 + Number(compFim.slice(5, 7)) - Number(compDe.slice(5, 7)) + 1;
        const tot = (input.variaveis ?? []).reduce((s, v) => (v.valor > 0 && v.comp >= compDe && v.comp <= compFim ? s + v.valor : s), 0);
        mediaAviso = nMeses > 0 ? r2(tot / nMeses) : 0;
        avisoMedia = r2((mediaAviso / 30) * dias);
        P('69', 'Média de hora extra e noturno no aviso prévio', `${dias} dias da média de R$ ${mediaAviso.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, avisoMedia);
        avisoIndenizado = r2(avisoIndenizado + avisoMedia);
        fimProjetado = somarDiasYmd(afastamento, diasAviso);
      }
    }
  }

  // Contrato de experiência antes do prazo.
  if ((tipo === 'experiencia_empregador' || tipo === 'experiencia_empregado') && input.intermitente) {
    avisos.push('Intermitente não tem prazo estipulado: arts. 479 e 480 não se aplicam (nenhuma indenização lançada). Use pedido de demissão ou dispensa; convocação aceita e descumprida = multa de 50% (art. 452-A §4º).');
  } else if (tipo === 'experiencia_empregador' || tipo === 'experiencia_empregado') {
    if (!input.fimExperiencia || input.fimExperiencia <= afastamento) {
      avisos.push('Informe o fim previsto do contrato de experiência (depois da saída).');
    } else {
      const faltam = diasEntre(afastamento, input.fimExperiencia);
      const metade = r2(diaria * faltam / 2);
      if (tipo === 'experiencia_empregador') {
        P('61', 'Indenização art. 479 CLT (metade dos dias restantes)', `${faltam}/2 dias`, metade);
      } else if (input.descontarArt480) {
        D('104', 'Indenização art. 480 CLT (metade dos dias restantes)', `${faltam}/2 dias`, metade);
      }
    }
  }

  // 13º e férias. Quem foi intermitente antes conta só desde que virou CLT mensal.
  const perdeProporcionais = tipo === 'justa_causa';
  const baseAvos = input.inicioAvos && input.inicioAvos > admissao && input.inicioAvos <= afastamento ? input.inicioAvos : admissao;
  if (baseAvos !== admissao) {
    avisos.push(`13º e férias contados desde ${baseAvos.split('-').reverse().join('/')} (CLT mensal): antes, como intermitente, já recebia os dois a cada pagamento.`);
  }
  let a13Trab = perdeProporcionais ? 0 : avos13(baseAvos, afastamento);
  let a13Proj = perdeProporcionais ? 0 : avos13(baseAvos, fimProjetado);
  // Mês da saída: o avo só vale com 15 dias de trabalho (faltas não contam).
  if (faltas > 0 && a13Trab > 0 && !mi) {
    const diasCorridos = diasEntre(deSaldo, afastamento) + 1;
    if (diasCorridos >= 15 && diasCorridos - faltas < 15) {
      a13Trab -= 1;
      a13Proj -= 1;
      avisos.push(`Com ${faltas} falta(s), o mês da saída ficou com menos de 15 dias trabalhados e perdeu o avo do 13º.`);
    }
  }
  // Médias das variáveis: soma dos meses de `de` a `ate` (AAAA-MM, inclusive).
  const vars = (input.variaveis ?? []).filter((v) => v.valor > 0 && /^\d{4}-\d{2}$/.test(v.comp));
  const somaVars = (de: string, ate: string) => r2(vars.reduce((s, v) => (v.comp >= de && v.comp <= ate ? s + v.valor : s), 0));
  const compAf = afastamento.slice(0, 7);
  const brl = (x: number) => x.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  if (mi) {
    // O intermitente recebe 13º e férias a cada pagamento: aqui só os do mês da saída.
    a13Trab = 0;
    a13Proj = 0;
  }
  const decSal = mi ? r2(mi.decimo) : r2((salario / 12) * a13Trab);
  const decAvisoSal = r2((baseMensal / 12) * Math.max(0, a13Proj - a13Trab));
  P('63', mi ? '13º salário proporcional do mês (intermitente)' : '13º salário proporcional', mi ? 'do mês' : `${a13Trab}/12`, decSal);
  P('70', '13º salário (aviso prévio indenizado)', `${a13Proj - a13Trab}/12`, decAvisoSal);
  const total13 = a13Trab > 0 ? somaVars(`${aa}-01`, compAf) : 0;
  const media13 = a13Trab > 0 ? r2(total13 / a13Trab) : 0;
  const decMedia = r2((media13 / 12) * a13Trab);
  const decAvisoMedia = r2((media13 / 12) * Math.max(0, a13Proj - a13Trab));
  P('63', 'Média de hora extra e noturno no 13º', `${a13Trab}/12 da média de R$ ${brl(media13)}`, decMedia);
  P('70', 'Média de hora extra e noturno no 13º (aviso)', `${a13Proj - a13Trab}/12 da média de R$ ${brl(media13)}`, decAvisoMedia);
  const dec = r2(decSal + decMedia);
  const decAviso = r2(decAvisoSal + decAvisoMedia);

  const fer = perdeProporcionais || mi ? { avos: 0, inicioPeriodo: baseAvos } : avosFerias(baseAvos, afastamento);
  const ferProj = perdeProporcionais || mi ? fer : avosFerias(baseAvos, fimProjetado);
  const faltasFerias = Math.max(0, Math.floor(input.faltasFerias ?? faltas));
  const diasFerias = diasFeriasArt130(faltasFerias);
  const fatorFerias = diasFerias / 30;
  if (diasFerias < 30 && !mi) avisos.push(`${faltasFerias} falta(s) no período aquisitivo: férias de ${diasFerias} dias (art. 130 da CLT).`);
  const feriasProp = mi ? r2(mi.ferias) : r2((salario / 12) * fer.avos * fatorFerias);
  const avosProjExtra = ferProj.inicioPeriodo === fer.inicioPeriodo ? Math.max(0, ferProj.avos - fer.avos) : 12 - fer.avos + ferProj.avos;
  const feriasAviso = r2((baseMensal / 12) * avosProjExtra * fatorFerias);
  const venc = Math.max(0, Math.min(2, input.feriasVencidas ?? 0));
  const feriasVenc = r2(salario * venc);
  P('66', 'Férias vencidas', `${venc} período(s)`, feriasVenc);
  P('65', mi ? 'Férias proporcionais do mês (intermitente)' : 'Férias proporcionais', mi ? 'do mês' : diasFerias < 30 ? `${fer.avos}/12 de ${diasFerias} dias` : `${fer.avos}/12`, feriasProp);
  P('71', 'Férias (aviso prévio indenizado)', `${avosProjExtra}/12`, feriasAviso);
  // Médias nas férias: período aquisitivo em curso (total ÷ avos) e, nas
  // vencidas, a média de cada período completo (total ÷ 12).
  const compPeriodo = fer.inicioPeriodo.slice(0, 7);
  const totalFerias = fer.avos > 0 ? somaVars(compPeriodo, compAf) : 0;
  const mediaFerias = fer.avos > 0 ? r2(totalFerias / fer.avos) : 0;
  const feriasPropMedia = r2((mediaFerias / 12) * fer.avos * fatorFerias);
  const feriasAvisoMedia = r2((mediaFerias / 12) * avosProjExtra * fatorFerias);
  let feriasVencMedia = 0;
  for (let k = 1; k <= venc; k++) {
    const de = somarMeses(fer.inicioPeriodo, -12 * k).slice(0, 7);
    const ate = somarMeses(fer.inicioPeriodo, -12 * (k - 1) - 1).slice(0, 7);
    feriasVencMedia += r2(somaVars(de, ate) / 12);
  }
  feriasVencMedia = r2(feriasVencMedia);
  P('66', 'Média de hora extra e noturno nas férias vencidas', `${venc} período(s)`, feriasVencMedia);
  P('65', 'Média de hora extra e noturno nas férias', `${fer.avos}/12 da média de R$ ${brl(mediaFerias)}`, feriasPropMedia);
  P('71', 'Média de hora extra e noturno nas férias (aviso)', `${avosProjExtra}/12 da média de R$ ${brl(mediaFerias)}`, feriasAvisoMedia);
  const feriasMedias = r2(feriasVencMedia + feriasPropMedia + feriasAvisoMedia);
  const tercoMedias = r2(feriasMedias / 3);
  P('68', 'Terço constitucional de férias', '1/3', mi ? r2(mi.terco + (feriasVenc + feriasAviso + feriasMedias) / 3) : r2((feriasVenc + feriasProp + feriasAviso + feriasMedias) / 3));
  if (tipo === 'justa_causa' && venc === 0 && anos >= 1) avisos.push('Justa causa ainda paga férias vencidas, se houver: confira se tem período não gozado.');
  if (anos >= 1 && venc === 0 && !perdeProporcionais) avisos.push(`Tem ${anos} ano(s) de casa: confira se há férias vencidas não gozadas.`);

  // Descontos legais.
  // Intermitente: férias + 1/3 do mês entram no INSS como na folha do contador
  // (rubricas 9442/9443), pro termo bater com o contracheque do mês.
  const baseInss = mi ? r2(saldo + extrasTrib + mi.ferias + mi.terco) : r2(saldo + extrasTrib);
  const inss = calcularInss(baseInss);
  D('112.1', 'Previdência social', '', inss);
  const baseInss13 = dec;
  const inss13 = calcularInss(baseInss13);
  D('112.2', 'Previdência social 13º salário', '', inss13);
  const ir = calcularIrrf(baseInss, inss, input.dependentesIr ?? 0);
  D('114.1', 'IRRF', '', ir);
  const ir13 = calcularIrrf(r2(dec + decAviso), inss13, input.dependentesIr ?? 0);
  D('114.2', 'IRRF sobre 13º salário', '', ir13);
  if (input.adiantamento13 && input.adiantamento13 > 0) D('102', 'Adiantamento de 13º salário', '', input.adiantamento13);
  for (const e of input.extras ?? []) {
    if (e.valor > 0 && e.tipo === 'D') D(e.codigo || '115', e.descricao || 'Outros descontos', '', e.valor);
  }

  // FGTS.
  const fgtsMes = tr2((baseInss + avisoIndenizado) * 0.08);
  const fgts13 = tr2((dec + decAviso) * 0.08);
  const meses = Math.max(0, Math.round(diasEntre(admissao, afastamento) / 30.4375));
  const saldoFgtsEstimado = r2(baseMensal * 0.08 * Math.max(0, meses - 1) + (baseMensal / 12) * 0.08 * Math.max(0, meses - 1) + fgtsMes + fgts13);
  const multaFgtsPct =
    tipo === 'sem_justa_causa' || tipo === 'experiencia_empregador' ? 0.4 : tipo === 'acordo' ? 0.2 : 0;
  const baseMulta = input.saldoFgts && input.saldoFgts > 0 ? input.saldoFgts : saldoFgtsEstimado;
  const multaFgts = r2(baseMulta * multaFgtsPct);
  if (multaFgtsPct > 0 && !(input.saldoFgts && input.saldoFgts > 0)) {
    avisos.push('Multa do FGTS calculada sobre saldo ESTIMADO: confira o extrato do FGTS da pessoa (sai na guia GRRF/FGTS Digital, fora do TRCT).');
  }

  const proventos = r2(verbas.filter((v) => v.tipo === 'P').reduce((s, v) => s + v.valor, 0));
  let descontos = r2(verbas.filter((v) => v.tipo === 'D').reduce((s, v) => s + v.valor, 0));
  // Desconto não passa do que a pessoa tem a receber (art. 477 §5 limita a compensação).
  if (descontos > proventos) {
    avisos.push(`Descontos (${descontos.toFixed(2)}) passam dos proventos: o termo fecha em zero, a diferença não é cobrada.`);
    verbas.push({ codigo: '99', descricao: 'Ajuste do saldo devedor', referencia: '', valor: r2(descontos - proventos), tipo: 'P' });
  }
  const provFinal = r2(verbas.filter((v) => v.tipo === 'P').reduce((s, v) => s + v.valor, 0));
  descontos = r2(verbas.filter((v) => v.tipo === 'D').reduce((s, v) => s + v.valor, 0));

  return {
    verbas,
    proventos: provFinal,
    descontos,
    liquido: r2(provFinal - descontos),
    diasAviso,
    fimProjetado,
    avos13: a13Proj,
    avosFerias: fer.avos + avosProjExtra,
    diasSaldo,
    faltasDsr,
    diasFerias,
    baseInss,
    baseInss13,
    fgtsMes,
    fgts13,
    saldoFgtsEstimado,
    multaFgtsPct,
    multaFgts,
    // Pagamento em até 10 dias do fim do contrato (art. 477 §6).
    dataLimite: somarDiasYmd(afastamento, 10),
    avisos,
    medias:
      vars.length > 0
        ? {
            total13,
            media13,
            valor13: r2(decMedia + decAvisoMedia),
            totalFerias,
            mediaFerias,
            valorFerias: feriasMedias,
            valorTerco: tercoMedias,
            mediaAviso,
            valorAviso: avisoMedia,
            total: r2(decMedia + decAvisoMedia + feriasMedias + tercoMedias + avisoMedia),
          }
        : null,
  };
}
