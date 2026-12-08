// Folha mensal calculada pelo próprio sistema (29/10/2026), pra comparar com
// a do contador (folha_contador). Cálculo puro, sem banco.
//
// Regras tiradas da folha de setembro/2026 do contador e conferidas
// centavo a centavo nos contracheques:
// - CLT: DIAS NORMAIS = salário/30 × dias no mês (30 no mês inteiro; mês
//   pela metade conta da admissão ao fim). Adicional noturno 20% sobre a hora
//   noturna real, hora noturna reduzida (ficta) a hora × 1,2 × 1,5, e reflexo
//   no DSR = domingos e feriados ÷ dias úteis do mês.
// - Intermitente: horas × valor-hora, DSR 1/6, férias 1/12, 1/3 de férias,
//   13º 1/12. O INSS do mês sai sem o 13º; o 13º tem INSS próprio.
// - INSS progressivo 2026, cada faixa truncada no centavo. FGTS 8% truncado,
//   com o 13º separado.
// Salário-família, ajuda de custo e plano de saúde (09/11/2026) vêm da
// última folha do contador. O que o sistema não sabe (afastamento,
// rescisão, IRRF) fica de fora e aparece como diferença.

/**
 * Decisão do dono 05/11/2026 ("só retira o add noturno, pode deixar o ponto
 * normal", "não avisa nada"): a nossa folha mensal não paga adicional noturno
 * nem avisa horas noturnas. O ponto continua igual (o espelho ainda mostra a
 * hora noturna). Mesma linha da folha semanal (PAGAR_NOTURNO_NA_FOLHA_SEMANAL,
 * 27/10). Voltar = true.
 */

/** Teto de remuneração mensal pro salário-família (2026, informado pelo contador em 10/11/2026). */
export const TETO_SALARIO_FAMILIA = 1980.38;
/** Valor de uma cota de salário-família em 2026 (o que o contador paga na rubrica 995). */
export const COTA_SALARIO_FAMILIA = 67.54;
export const PAGAR_NOTURNO_NA_FOLHA_MENSAL = false;
/**
 * Dono 06/11/2026: "a partir do próximo mês ... gerar o adicional noturno para
 * quem for celetista. Intermitente não tem adicional noturno." O CLT volta a
 * receber noturno da competência 2026-11 em diante (outubro fica como foi
 * lançado). Intermitente continua sem.
 */
export const NOTURNO_CLT_A_PARTIR = '2026-11';
const pagaNoturnoClt = (comp: string) => PAGAR_NOTURNO_NA_FOLHA_MENSAL || comp >= NOTURNO_CLT_A_PARTIR;

export type RegimeFolha = 'clt_mensal' | 'intermitente_hora';

export interface DiaHoras {
  dia: string; // YYYY-MM-DD (dia operacional)
  min: number; // minutos trabalhados
  noturnoMin: number; // minutos reais entre 22h e 5h
  fonte: 'ponto' | 'stelanto';
}

export interface RubricaCalc {
  codigo: string;
  descricao: string;
  referencia: number;
  valor: number;
  tipo: 'P' | 'D';
}

export interface FolhaCalc {
  regime: RegimeFolha;
  horas: number;
  horasNoturnas: number;
  diasNoMes: number;
  diasComPonto: number;
  rubricas: RubricaCalc[];
  proventos: number;
  descontos: number;
  liquido: number;
  baseInss: number;
  fgts: number;
  avisos: string[];
}

/** Faixas do INSS 2026 (teto de cada faixa, alíquota). */
export const FAIXAS_INSS_2026: [number, number][] = [
  [1621.0, 0.075],
  [2902.84, 0.09],
  [4354.27, 0.12],
  [8475.55, 0.14],
];

const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;
const tr2 = (x: number) => Math.floor(x * 100 + 1e-6) / 100;

/** INSS progressivo, faixa por faixa truncada no centavo (como o contador). */
export function calcularInss(base: number, faixas = FAIXAS_INSS_2026): number {
  let total = 0;
  let anterior = 0;
  for (const [teto, aliq] of faixas) {
    if (base > anterior) total += tr2((Math.min(base, teto) - anterior) * aliq);
    anterior = teto;
  }
  return r2(total);
}

function ultimoDia(comp: string): number {
  const [a, m] = comp.split('-').map(Number);
  return new Date(Date.UTC(a, m, 0)).getUTCDate();
}

/** Dias de descanso (domingos + feriados) e dias úteis do mês, contados até `ate`
 *  quando a pessoa sai no meio do mês. Norma do dono (02/12/2026, pela memória de
 *  cálculo do contador na rescisão do Cauã Pablo, saída 27/11/2026: 6 ÷ 21): o
 *  reflexo no DSR = valor das horas ÷ dias úteis × dias não úteis, e na rescisão
 *  só entram os dias até a saída. */
export function diasDsr(comp: string, feriados: string[], ate?: string | null): { descanso: number; uteis: number } {
  const [a, m] = comp.split('-').map(Number);
  const ult = ultimoDia(comp);
  const n = ate && ate.startsWith(comp) ? Math.min(ult, Number(ate.slice(8, 10)) || ult) : ult;
  const fer = new Set(feriados.filter((f) => f.startsWith(comp)));
  let descanso = 0;
  for (let d = 1; d <= n; d++) {
    const ymd = `${comp}-${String(d).padStart(2, '0')}`;
    if (new Date(Date.UTC(a, m - 1, d)).getUTCDay() === 0 || fer.has(ymd)) descanso++;
  }
  return { descanso, uteis: n - descanso };
}

/** Domingos + feriados ÷ dias úteis (fator do reflexo no DSR). Com `ate`, conta
 *  só até o dia da saída. */
export function fatorDsr(comp: string, feriados: string[], ate?: string | null): number {
  const { descanso, uteis } = diasDsr(comp, feriados, ate);
  return uteis > 0 ? descanso / uteis : 0;
}

const somaDias = (ymd: string, k: number) => {
  const [a, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(a!, m! - 1, d! + k)).toISOString().slice(0, 10);
};

/** Dias de afastamento no mês, em mês comercial de 30 dias (dia 31 não conta; fevereiro
 *  completa até 30). Atestados colados (o seguinte começa até o dia depois do fim) viram um
 *  afastamento só. `casa` = até o 15º dia; `inss` = do 16º em diante. */
export function diasDeAfastamento(
  periodos: { inicio: string; fim: string; inss?: boolean }[],
  ini: string,
  fim: string,
  n: number,
): { casa: number; inss: number; casaLongo: number } {
  const ord = [...periodos].filter((p) => p.inicio <= p.fim).sort((a, b) => a.inicio.localeCompare(b.inicio));
  // `inssMarcado` = início do 1º período marcado como INSS (benefício informado pelo dono):
  // dali em diante é INSS, mesmo antes do 16º dia (dono 09/11/2026: Máxima, casa pagou
  // 13–26/10 e o INSS assumiu em 27/10).
  const juntos: { inicio: string; fim: string; inssMarcado?: string }[] = [];
  for (const p of ord) {
    const u = juntos[juntos.length - 1];
    if (u && p.inicio <= somaDias(u.fim, 1)) {
      if (p.fim > u.fim) u.fim = p.fim;
      if (p.inss && (!u.inssMarcado || p.inicio < u.inssMarcado)) u.inssMarcado = p.inicio;
    } else juntos.push(p.inss ? { inicio: p.inicio, fim: p.fim, inssMarcado: p.inicio } : { inicio: p.inicio, fim: p.fim });
  }
  const fimMes = `${ini.slice(0, 7)}-${String(n).padStart(2, '0')}`;
  let casa = 0;
  let inss = 0;
  let casaLongo = 0;
  for (const p of juntos) {
    const inss16 = somaDias(p.inicio, 15);
    const inssDesde = p.inssMarcado && p.inssMarcado < inss16 ? p.inssMarcado : inss16;
    // Afastamento que passa do 15º dia: os dias pagos pela casa saem em rubrica
    // própria e não entram na base do INSS (dono 06/11/2026: "só tributa sob 12 dias
    // trabalhados, devido o afastamento superior a 15 dias").
    const longo = p.fim >= inssDesde;
    const casaAntes = casa;
    for (let d = p.inicio > ini ? p.inicio : ini; d <= p.fim && d <= fim; d = somaDias(d, 1)) {
      if (Number(d.slice(8, 10)) > 30) continue;
      if (d >= inssDesde) inss++;
      else casa++;
    }
    // Fevereiro: afastado no último dia completa o mês comercial.
    if (n < 30 && p.fim >= fimMes && fim === fimMes && fimMes >= p.inicio) {
      if (fimMes >= inssDesde) inss += 30 - n;
      else casa += 30 - n;
    }
    if (longo) casaLongo += casa - casaAntes;
  }
  return { casa, inss, casaLongo };
}

export function calcularFolhaMensal(input: {
  regime: RegimeFolha;
  /** R$/mês (CLT) ou R$/hora (intermitente). */
  salario: number;
  comp: string; // YYYY-MM
  admissao: string | null;
  desligamento: string | null;
  dias: DiaHoras[];
  feriados: string[];
  /** Cotas de salário-família (copiadas da última folha do contador). Não entra no INSS nem no FGTS. */
  salarioFamilia?: { cotas: number; valorCota: number; origem?: 'ficha' | 'cadastro' } | null;
  /** Ajuda de custo fixa (copiada da última folha do contador). Não entra no INSS nem no FGTS. */
  ajudaCusto?: { codigo: string; descricao: string; valor: number }[] | null;
  /** Atestados (afastamento) da pessoa, YYYY-MM-DD. CLT: até o 15º dia seguido a casa
   *  paga; do 16º em diante é o INSS e sai do salário (05/11/2026, caso Máxima). */
  afastamentos?: { inicio: string; fim: string; inss?: boolean }[] | null;
  /** Quebra de caixa (copiada da última folha do contador, ex. 221 CLT 6% / 8907
   *  intermitente). Entra no INSS e no FGTS (06/11/2026, faltou na da Arleide).
   *  CLT: referência % sobre os dias pagos; intermitente: valor fixo do contador. */
  quebraCaixa?: { codigo: string; descricao: string; referencia: number; valor: number } | null;
  /** Plano de saúde (desconto fixo copiado da última folha do contador, ex. 8111). */
  planoSaude?: { codigo: string; descricao: string; valor: number }[] | null;
  /** Parcelas de empréstimo consignado (Crédito do Trabalhador) do mês: a
   *  empresa desconta no contracheque e paga junto com a guia do FGTS. */
  consignado?: { codigo: string; descricao: string; valor: number }[] | null;
  /** Parcela da diferença de salários da CCT (ex. 8294), lida da folha do contador
   *  do MESMO mês. Entra no INSS e no FGTS (10/11/2026, faltou na do Cláudio em out). */
  diferencaSalarial?: { codigo: string; descricao: string; valor: number }[] | null;
  /** Troca de regime no meio do mês (agenda "proporcional"): até a véspera no
   *  regime de `regime`/`salario`, de `aPartir` em diante no novo. */
  troca?: { aPartir: string; regime: RegimeFolha; salario: number } | null;
  /** Feriado trabalhado que esta folha paga (lib/rh/feriado-trabalhado,
   *  `feriadosAPagarPorCpf`, dono 08/12/2026). CLT: feriado sem folga em 60 dias,
   *  horas × (salário/220) × 2. Intermitente: o adicional de 100% sobre as horas
   *  do feriado (as horas em si já saem na 9435). Entra no INSS e no FGTS. */
  feriadoTrabalhado?: { feriado: string; nome: string; minutos: number; regime: string; valor: number }[] | null;
  /** Faltas do ponto (lib/rh/folha-faltas, `faltasDoMesPorCpf`), só CLT mensal: dia de
   *  trabalho da escala sem batida e sem atestado, já descontada a folga trabalhada na
   *  mesma semana. Desconta o dia + 1 DSR por semana que ficou com falta (04/12/2026). */
  faltas?: {
    faltas: string[];
    dsr: string[];
    compensadas?: { falta: string; folga: string; porHoras?: boolean }[];
    /** Horas que faltaram e as horas a mais não cobriram (07/12/2026): sai salário/220 por hora. */
    descontoMin?: number;
  } | null;
}): FolhaCalc {
  if (input.troca) {
    const dividido = calcularComTroca(input, input.troca);
    if (dividido) return dividido;
  }
  const { regime, salario, comp } = input;
  const n = ultimoDia(comp);
  const inicioMes = `${comp}-01`;
  const fimMes = `${comp}-${String(n).padStart(2, '0')}`;
  const ini = input.admissao && input.admissao > inicioMes ? input.admissao : inicioMes;
  const fim = input.desligamento && input.desligamento < fimMes ? input.desligamento : fimMes;
  const avisos: string[] = [];
  const dias = input.dias.filter((d) => d.dia >= ini && d.dia <= fim);
  const min = dias.reduce((s, d) => s + d.min, 0);
  const noturnoMin = dias.reduce((s, d) => s + d.noturnoMin, 0);
  const horas = r2(min / 60);
  const horasNoturnas = r2(noturnoMin / 60);
  const rub: RubricaCalc[] = [];
  const P = (codigo: string, descricao: string, referencia: number, valor: number) => {
    if (valor > 0) rub.push({ codigo, descricao, referencia, valor: r2(valor), tipo: 'P' });
  };
  const D = (codigo: string, descricao: string, referencia: number, valor: number) => {
    if (valor > 0) rub.push({ codigo, descricao, referencia, valor: r2(valor), tipo: 'D' });
  };

  // Feriado trabalhado (08/12/2026): uma rubrica por feriado; devolve o total.
  const lancarFeriados = (): number => {
    const lista = (input.feriadoTrabalhado ?? []).filter((x) => x.valor > 0);
    if (lista.length === 0) return 0;
    const br = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;
    for (const x of lista) {
      const desc = x.regime === 'clt_mensal' ? `FERIADO ${br(x.feriado)} SEM FOLGA (DOBRO)` : `FERIADO ${br(x.feriado)} TRABALHADO 100%`;
      P('FERIADO', desc, r2(x.minutos / 60), x.valor);
    }
    avisos.push(
      `Feriado trabalhado: ${lista
        .map((x) => `${br(x.feriado)} ${x.nome} (${x.regime === 'clt_mensal' ? 'sem folga em 60 dias, em dobro' : 'intermitente, adicional 100%'})`)
        .join('; ')}. A folga marcada em /rh/feriados tira o dia daqui.`,
    );
    return r2(lista.reduce((s, x) => s + r2(x.valor), 0));
  };

  let diasNoMes = 0;
  let baseInss = 0;
  let fgts = 0;
  let descontoFaltas = 0;

  if (ini > fim) {
    avisos.push('Fora do período do mês (admissão depois ou desligamento antes).');
  } else if (regime === 'clt_mensal') {
    const [, , dIni] = ini.split('-').map(Number);
    const [, , dFim] = fim.split('-').map(Number);
    diasNoMes = ini === inicioMes && fim === fimMes ? 30 : Math.min(30, dFim - dIni + 1);
    const af = input.afastamentos?.length ? diasDeAfastamento(input.afastamentos, ini, fim, n) : null;
    const diasInss = af ? Math.min(diasNoMes, af.inss) : 0;
    const diasAfastCasa = af ? Math.min(diasNoMes - diasInss, af.casaLongo) : 0;
    const salDias = r2((salario / 30) * (diasNoMes - diasInss - diasAfastCasa));
    P('8781', 'DIAS NORMAIS', diasNoMes - diasInss - diasAfastCasa, salDias);
    if (input.quebraCaixa) {
      const q = input.quebraCaixa;
      P(q.codigo, q.descricao, q.referencia, q.referencia > 0 ? salDias * (q.referencia / 100) : q.valor);
    }
    if (af && af.casa > 0) avisos.push(`Atestado: ${af.casa} dia(s) no mês até o 15º dia de afastamento, pagos pela casa.`);
    if (diasInss > 0) avisos.push(`Afastado: ${diasInss} dia(s) do 16º dia em diante ficam com o INSS e saem do salário.`);

    if (pagaNoturnoClt(comp) && noturnoMin > 0) {
      const hora = r2(salario / 220);
      const hn = noturnoMin / 60;
      const adic = r2(r2(hn) * hora * 0.2);
      const ficta = hn * (60 / 52.5 - 1);
      const vFicta = r2(ficta * r2(hora * 1.2 * 1.5));
      const fator = fatorDsr(comp, input.feriados, fim < fimMes ? fim : null);
      P('25', 'ADICIONAL NOTURNO (INFOR)', horasNoturnas, adic);
      P('219', 'HORA NOTURNA REDUZIDA', r2(ficta), vFicta);
      P('250', 'REFLEXO EXTRAS DSR', 0, vFicta * fator);
      P('854', 'REFLEXO ADIC. NOTURNO DSR', 0, adic * fator);
    }
    for (const x of input.diferencaSalarial ?? []) P(x.codigo, x.descricao, x.valor, x.valor);
    lancarFeriados();
    baseInss = r2(rub.filter((x) => x.tipo === 'P').reduce((s, x) => s + x.valor, 0));
    // Faltas do ponto (dono 04/12/2026, caso Aida): o dia sem batida que a folga
    // trabalhada da semana não cobriu + o DSR da semana. Sai do salário e da base
    // do INSS e do FGTS. Nunca passa dos dias pagos no mês.
    if (input.faltas) {
      const noPeriodo = (d: string) => d >= ini && d <= fim;
      const diasPagos = diasNoMes - diasInss - diasAfastCasa;
      const datas = input.faltas.faltas.filter(noPeriodo);
      const nFaltas = Math.min(datas.length, diasPagos);
      const nDsr = Math.min(input.faltas.dsr.filter(noPeriodo).length, diasPagos - nFaltas);
      const vFaltas = r2((salario / 30) * nFaltas);
      const vDsr = r2(r2((salario / 30) * (nFaltas + nDsr)) - vFaltas);
      D('FALTAS', 'FALTAS (PONTO)', nFaltas, vFaltas);
      D('DSRFALTA', 'DSR DA SEMANA COM FALTA', nDsr, vDsr);
      // Horas que faltaram depois de compensar a falta com as horas a mais (07/12/2026).
      const hFalta = r2(Math.max(0, input.faltas.descontoMin ?? 0) / 60);
      const vHorasFalta = hFalta > 0 ? r2(Math.min(hFalta * r2(salario / 220), (salario / 30) * Math.max(0, diasPagos - nFaltas - nDsr))) : 0;
      if (vHorasFalta > 0) D('HORASFALTA', 'HORAS NÃO TRABALHADAS', hFalta, vHorasFalta);
      descontoFaltas = r2(vFaltas + vDsr + vHorasFalta);
      baseInss = r2(Math.max(0, baseInss - descontoFaltas));
      const br = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;
      if (nFaltas > 0) {
        avisos.push(
          `Faltas pelo ponto: ${datas.map(br).join(', ')} (${nFaltas} dia${nFaltas > 1 ? 's' : ''}) + DSR de ${nDsr} semana${nDsr === 1 ? '' : 's'} = ${nFaltas + nDsr} dia(s) descontado(s). Foi folga trocada ou atestado? Corrija no ponto do dia.`,
        );
      }
      const compHoras = (input.faltas.compensadas ?? []).filter((c) => noPeriodo(c.falta) && c.porHoras);
      if (compHoras.length > 0 || vHorasFalta > 0) {
        avisos.push(
          `Falta compensada com as horas a mais do mês (banco de horas)${compHoras.length > 0 ? `: ${compHoras.map((c) => br(c.falta)).join(', ')}` : ''}${vHorasFalta > 0 ? `; o que as horas não cobriram sai como ${hFalta.toFixed(2).replace('.', ',')} h não trabalhadas` : ''}.`,
        );
      }
      const comp = (input.faltas.compensadas ?? []).filter((c) => noPeriodo(c.falta) && !c.porHoras);
      if (comp.length > 0) {
        avisos.push(`Falta compensada por folga trabalhada na semana ou no mês (sem desconto): ${comp.map((c) => `${br(c.falta)} (trabalhou a folga de ${br(c.folga)})`).join(', ')}.`);
      }
    }
    D('998', 'I.N.S.S.', 0, calcularInss(baseInss));
    // Até o 15º dia de afastamento longo: paga a casa, sem INSS, com FGTS.
    const vAfastCasa = diasAfastCasa > 0 ? r2((salario / 30) * diasAfastCasa) : 0;
    P('9523', 'DIAS AFAST IGUAL/INF 15 DIA', diasAfastCasa, vAfastCasa);
    fgts = tr2((baseInss + vAfastCasa) * 0.08);
    if (dias.length === 0) avisos.push('Sem ponto no mês: salário sai inteiro pelos dias de contrato.');
  } else {
    const h = r2(horas * salario);
    const dsr = r2(h / 6);
    const ferias = r2((h + dsr) / 12);
    const terco = r2(ferias / 3);
    const dec = r2((h + dsr) / 12);
    P('9435', 'HORAS TRAB INTERMITENTE', horas, h);
    P('9438', 'DSR HORISTA INTERMITENTE 1/6', 16.67, dsr);
    P('9442', 'FERIAS PROPORC TRAB INTERMITENTE', 0, ferias);
    P('9443', '1/3 FERIAS PROPORC TRAB INTERMITENTE', 0, terco);
    P('9441', '13 SALARIO TRAB INTERMITENTE', 0, dec);
    const quebra = input.quebraCaixa && h > 0 ? r2(input.quebraCaixa.valor) : 0;
    if (input.quebraCaixa) P(input.quebraCaixa.codigo, input.quebraCaixa.descricao, input.quebraCaixa.referencia, quebra);
    let dif = 0;
    for (const x of input.diferencaSalarial ?? []) {
      P(x.codigo, x.descricao, x.valor, x.valor);
      dif += x.valor > 0 ? r2(x.valor) : 0;
    }
    const fer = lancarFeriados();
    const semDec = r2(h + dsr + ferias + terco + quebra + dif + fer);
    baseInss = r2(semDec + dec);
    D('998', 'I.N.S.S.', 0, calcularInss(semDec));
    D('825', 'INSS 13o SALARIO', 0, calcularInss(dec));
    fgts = r2(tr2(semDec * 0.08) + tr2(dec * 0.08));
    if (PAGAR_NOTURNO_NA_FOLHA_MENSAL && horasNoturnas > 0) avisos.push(`${horasNoturnas.toLocaleString('pt-BR')} h noturnas no ponto — o contador não paga noturno no intermitente.`);
    if (dias.length === 0) avisos.push('Sem ponto no mês: intermitente sem horas não recebe.');
  }

  // Intermitente sem nenhuma hora no mês não tem remuneração, então não tem
  // salário-família (dono 04/12/2026, caso Geovana Querino, Bar, 11/2026: zero
  // horas e a folha mostrava R$ 67,54 a pagar, só a cota). CLT mensal segue igual.
  const intermitenteSemHoras = regime !== 'clt_mensal' && min <= 0;
  if (ini <= fim && intermitenteSemHoras && input.salarioFamilia && input.salarioFamilia.cotas > 0) {
    avisos.push('Sem salário-família: intermitente sem horas no mês não recebe a cota.');
  }
  if (ini <= fim && !intermitenteSemHoras && input.salarioFamilia && input.salarioFamilia.cotas > 0) {
    const sf = input.salarioFamilia;
    // Teto do salário-família (contador 10/11/2026, caso Maria Daniele): só tem
    // direito quem ganha no mês até o teto. A remuneração é a soma dos proventos
    // do mês, sem o 13º do intermitente.
    const remuneracao = r2(rub.filter((x) => x.tipo === 'P' && x.codigo !== '9441').reduce((s, x) => s + x.valor, 0) - descontoFaltas);
    if (remuneracao <= TETO_SALARIO_FAMILIA) {
      P('995', 'SALARIO FAMILIA', sf.cotas, sf.cotas * sf.valorCota);
      if (sf.origem === 'ficha') avisos.push(`Salário-família pela ficha de admissão: ${sf.cotas} filho(s) com menos de 14 anos (ainda sem folha do contador).`);
      if (sf.origem === 'cadastro') avisos.push(`Salário-família pelos filhos marcados na ficha do funcionário: ${sf.cotas} cota(s).`);
    } else {
      avisos.push(
        `Sem salário-família: remuneração de R$ ${remuneracao.toLocaleString('pt-BR', { minimumFractionDigits: 2 })} passa do teto de R$ ${TETO_SALARIO_FAMILIA.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}.`,
      );
    }
  }
  if (ini <= fim && input.ajudaCusto) {
    for (const a of input.ajudaCusto) P(a.codigo, a.descricao, a.valor, a.valor);
  }
  if (ini <= fim && input.planoSaude) {
    for (const p of input.planoSaude) D(p.codigo, p.descricao, 0, p.valor);
  }
  // Empréstimo consignado (Crédito do Trabalhador): durante o contrato a empresa
  // desconta a parcela e recolhe junto com a guia do FGTS; quem saiu no mês
  // recebe pela rescisão e quita o empréstimo direto com a financeira (contador,
  // 04/12/2026) — a folha do mês não desconta e avisa.
  if (ini <= fim && input.consignado?.length) {
    const total = r2(input.consignado.reduce((t, x) => t + x.valor, 0));
    const brl = total.toLocaleString('pt-BR', { minimumFractionDigits: 2 });
    if (input.desligamento && input.desligamento >= inicioMes && input.desligamento <= fimMes) {
      avisos.push(`Tem empréstimo consignado (R$ ${brl} por mês): com o desligamento, a quitação é do funcionário com a financeira.`);
    } else {
      for (const c of input.consignado) D(c.codigo, c.descricao, 0, c.valor);
      avisos.push(`Empréstimo consignado descontado: R$ ${brl} — a empresa paga junto com a guia do FGTS.`);
    }
  }
  if (input.desligamento && input.desligamento >= inicioMes && input.desligamento <= fimMes) {
    avisos.push(`Desligado em ${input.desligamento.split('-').reverse().join('/')}: o contador paga o mês pela rescisão.`);
  }

  const proventos = r2(rub.filter((x) => x.tipo === 'P').reduce((s, x) => s + x.valor, 0));
  const descontos = r2(rub.filter((x) => x.tipo === 'D').reduce((s, x) => s + x.valor, 0));
  return {
    regime,
    horas,
    // Desligado (05/11/2026): a tela não mostra mais "h noturnas".
    // CLT de 2026-11 em diante mostra as horas noturnas pagas.
    horasNoturnas: PAGAR_NOTURNO_NA_FOLHA_MENSAL || (regime === 'clt_mensal' && pagaNoturnoClt(comp)) ? horasNoturnas : 0,
    diasNoMes,
    diasComPonto: dias.filter((d) => d.min > 0).length,
    rubricas: rub,
    proventos,
    descontos,
    liquido: r2(proventos - descontos),
    baseInss,
    fgts,
    avisos,
  };
}

const diaAntes = (ymd: string) => {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};

// Mês da troca dividido em duas partes (dono 09/11/2026: José e Manuel da Mar
// viraram 12x36 no meio de out, "retroativo a partir do ponto de 12h"). Cada
// parte sai pela conta do seu regime; o INSS é um só, sobre o total do mês.
function calcularComTroca(
  input: Parameters<typeof calcularFolhaMensal>[0],
  troca: { aPartir: string; regime: RegimeFolha; salario: number },
): FolhaCalc | null {
  const inicioMes = `${input.comp}-01`;
  const fimMes = `${input.comp}-${String(ultimoDia(input.comp)).padStart(2, '0')}`;
  if (troca.aPartir <= inicioMes || troca.aPartir > fimMes) return null;
  if (input.admissao && input.admissao >= troca.aPartir) return null;
  if (input.desligamento && input.desligamento < troca.aPartir) return null;
  const vespera = diaAntes(troca.aPartir);
  const antes = calcularFolhaMensal({
    ...input,
    troca: null,
    desligamento: vespera,
    salarioFamilia: null,
    ajudaCusto: null,
    planoSaude: null,
    consignado: null,
    quebraCaixa: null,
    diferencaSalarial: null,
    feriadoTrabalhado: null,
  });
  const depois = calcularFolhaMensal({
    ...input,
    troca: null,
    regime: troca.regime,
    salario: troca.salario,
    admissao: troca.aPartir,
  });
  const INSS = new Set(['998', '825']);
  const rub = [...antes.rubricas, ...depois.rubricas].filter((x) => !INSS.has(x.codigo));
  const dec = r2(rub.filter((x) => x.codigo === '9441').reduce((s, x) => s + x.valor, 0));
  const baseInss = r2(antes.baseInss + depois.baseInss);
  const inss = calcularInss(r2(baseInss - dec));
  const inssDec = dec > 0 ? calcularInss(dec) : 0;
  if (inss > 0) rub.push({ codigo: '998', descricao: 'I.N.S.S.', referencia: 0, valor: r2(inss), tipo: 'D' });
  if (inssDec > 0) rub.push({ codigo: '825', descricao: 'INSS 13o SALARIO', referencia: 0, valor: r2(inssDec), tipo: 'D' });
  const br = (d: string) => d.split('-').reverse().slice(0, 2).join('/');
  const nomeReg = (r: RegimeFolha) => (r === 'clt_mensal' ? 'salário mensal' : 'por hora');
  const avisos = [
    `Regime trocado em ${br(troca.aPartir)}: até ${br(vespera)} ${nomeReg(input.regime)}, de ${br(troca.aPartir)} em diante ${nomeReg(troca.regime)} proporcional.`,
    ...antes.avisos.filter((a) => !a.startsWith('Desligado em')),
    ...depois.avisos,
  ];
  const proventos = r2(rub.filter((x) => x.tipo === 'P').reduce((s, x) => s + x.valor, 0));
  const descontos = r2(rub.filter((x) => x.tipo === 'D').reduce((s, x) => s + x.valor, 0));
  return {
    regime: troca.regime,
    horas: r2(antes.horas + depois.horas),
    horasNoturnas: r2(antes.horasNoturnas + depois.horasNoturnas),
    diasNoMes: depois.diasNoMes,
    diasComPonto: antes.diasComPonto + depois.diasComPonto,
    rubricas: rub,
    proventos,
    descontos,
    liquido: r2(proventos - descontos),
    baseInss,
    fgts: r2(antes.fgts + depois.fgts),
    avisos,
  };
}
