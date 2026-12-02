// 13º salário calculado pelo sistema (dono 30/11/2026: "no futuro, quem vai
// calcular é a gente"). Até aqui o 13º do mensalista vinha só da contabilidade,
// que em 2026 não mandou a 1ª parcela.
//
// Regras:
// - Só CLT mensal. O intermitente já recebe o 13º todo mês (rubrica 9441 da
//   folha mensal), então os meses em que a pessoa foi intermitente não contam.
// - Avo = mês do ano com 15 dias ou mais de serviço como CLT mensal. Conta a
//   partir da admissão que vale pra folha (depois da "diária até"); dias com o
//   INSS (16º dia de afastamento em diante, ou benefício informado) não contam.
// - Os meses que ainda vão chegar contam como trabalhados (até dezembro): se a
//   pessoa sair antes, o acerto é no TRCT.
// - 1ª parcela (até 30/11): metade do 13º, sem desconto.
// - 2ª parcela (até 20/12): 13º inteiro − INSS (tabela própria, separada do
//   salário) − 1ª parcela.
// - Base: salário do cadastro + quebra de caixa + a MÉDIA de hora extra e
//   noturno dos meses do ano que valem avo (dono 02/12/2026: "incluir em todo
//   o sistema todas as verbas de acordo com a lei" — Lei 4.090, Súmula 60 do
//   TST). A 1ª parcela segue sendo metade do salário (sem a média): a média
//   entra na 2ª, como manda a regra do acerto. Gorjeta ainda NÃO entra.
// - IRRF não é calculado: quem passa da faixa de isenção ganha aviso.

import { db, schema } from '@concilia/db';
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { calcularInss, diasDeAfastamento } from '@/lib/rh/folha-mensal';
import { hojeBr } from '@/lib/datas';
import { variaveisDosMesesEmLote } from '@/lib/rh/medias-variaveis-dados';
import { admissaoNaFolha, afastamentosPorCpf, inicioAposDiariaPorCpf, quebraCaixaPorCpf } from '@/lib/rh/folha-mensal-dados';

const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;

/** Dias de serviço no mês pra valer 1/12 (Lei 4.090/62, art. 1º §2º). */
export const DIAS_PRA_VALER_AVO = 15;
/** 13º acima disto pode ter imposto de renda na 2ª parcela (o sistema não calcula). */
export const AVISO_IRRF_ACIMA = 5000;

export interface Parcelas13 {
  /** 13º inteiro proporcional aos avos. */
  integral: number;
  primeira: number;
  inss: number;
  segunda: number;
}

/** Conta pura: base do mês × avos/12, 1ª = metade, 2ª = resto menos o INSS. */
export function calcularParcelas13(base: number, avos: number): Parcelas13 {
  const a = Math.max(0, Math.min(12, Math.trunc(avos)));
  const integral = r2((base * a) / 12);
  const primeira = r2(integral / 2);
  const inss = calcularInss(integral);
  return { integral, primeira, inss, segunda: r2(integral - inss - primeira) };
}

/**
 * Com a média de hora extra e noturno: o 13º inteiro leva a média, a 1ª parcela
 * continua metade do salário (o que já foi pago até 30/11) e a diferença cai na 2ª.
 */
export function calcularParcelas13ComMedia(base: number, media: number, avos: number): Parcelas13 {
  const semMedia = calcularParcelas13(base, avos);
  if (!(media > 0)) return semMedia;
  const a = Math.max(0, Math.min(12, Math.trunc(avos)));
  const integral = r2(semMedia.integral + r2((media * a) / 12));
  const inss = calcularInss(integral);
  return { integral, primeira: semMedia.primeira, inss, segunda: r2(integral - inss - semMedia.primeira) };
}

interface Troca {
  aPartir: string;
  regimeAnterior: string | null;
}

/** Regime no dia: o "anterior" da primeira troca que começa depois dele; sem troca, o do cadastro. */
function regimeNoDia(dia: string, regimeHoje: string | null, trocas: Troca[]): string | null {
  for (const t of trocas) if (t.aPartir > dia) return t.regimeAnterior ?? regimeHoje;
  return regimeHoje;
}

/**
 * Dias de serviço como CLT mensal em cada mês do ano (índice 0 = janeiro).
 * `trocas` em ordem de data. `ate` corta em quem tem data de saída.
 */
export function diasCltPorMes(input: {
  ano: number;
  admissao: string | null;
  ate?: string | null;
  regimeHoje: string | null;
  trocas: Troca[];
  afastamentos?: { inicio: string; fim: string; inss?: boolean }[] | null;
}): number[] {
  const saida: number[] = [];
  for (let m = 1; m <= 12; m++) {
    const comp = `${input.ano}-${String(m).padStart(2, '0')}`;
    const n = new Date(Date.UTC(input.ano, m, 0)).getUTCDate();
    let dias = 0;
    for (let d = 1; d <= n; d++) {
      const dia = `${comp}-${String(d).padStart(2, '0')}`;
      if (input.admissao && dia < input.admissao) continue;
      if (input.ate && dia > input.ate) continue;
      if (regimeNoDia(dia, input.regimeHoje, input.trocas) === 'clt_mensal') dias++;
    }
    if (dias > 0 && input.afastamentos?.length) {
      const af = diasDeAfastamento(input.afastamentos, `${comp}-01`, `${comp}-${String(n).padStart(2, '0')}`, n);
      dias = Math.max(0, dias - af.inss);
    }
    saida.push(dias);
  }
  return saida;
}

export interface Linha13 extends Parcelas13 {
  funcionarioId: string;
  nome: string;
  cpf: string | null;
  cargo: string | null;
  empresaRegistro: string | null;
  /** Primeiro dia que conta como CLT mensal no ano (pra mostrar). */
  contaDesde: string | null;
  salario: number;
  quebraCaixa: number;
  base: number;
  /** Média mensal de hora extra e noturno nos meses do ano que valem avo. */
  mediaVariaveis: number;
  /** Total de hora extra e noturno do ano e em quantos meses foi dividido. */
  variaveisTotal: number;
  variaveisMeses: number;
  avos: number;
  /** Dias de serviço como CLT mensal em cada mês (0 = jan). */
  diasPorMes: number[];
  avisos: string[];
}

export interface Fora13 {
  nome: string;
  motivo: string;
}

export interface DecimoTerceiroDaCasa {
  ano: number;
  linhas: Linha13[];
  /** Quem não entra na lista e por quê (intermitente, saiu, diarista, sem salário). */
  fora: Fora13[];
  totais: { integral: number; primeira: number; inss: number; segunda: number };
}

const brData = (ymd: string) => `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}/${ymd.slice(0, 4)}`;

export async function decimoTerceiroDaCasa(filialId: string, ano: number): Promise<DecimoTerceiroDaCasa> {
  const ini = `${ano}-01-01`;
  const fim = `${ano}-12-31`;
  const funcs = (
    await db
      .select()
      .from(schema.funcionario)
      .where(and(eq(schema.funcionario.filialId, filialId), isNotNull(schema.funcionario.regimeSalarial)))
  ).filter((f) => (!f.dataAdmissao || f.dataAdmissao <= fim) && (!f.dataDesligamento || f.dataDesligamento >= ini));
  const vazio = { ano, linhas: [], fora: [], totais: { integral: 0, primeira: 0, inss: 0, segunda: 0 } };
  if (funcs.length === 0) return vazio;

  const ids = funcs.map((f) => f.id);
  const cpfs = [...new Set(funcs.map((f) => f.cpf).filter((c): c is string => !!c))];
  const fids = [...new Set(funcs.map((f) => f.fornecedorId).filter((x): x is string => !!x))];
  const [agendas, aposDiaria, afast, quebra, papeis] = await Promise.all([
    db
      .select({
        funcionarioId: schema.funcionarioRegimeAgenda.funcionarioId,
        aPartir: schema.funcionarioRegimeAgenda.aPartir,
        regimeAnterior: schema.funcionarioRegimeAgenda.regimeAnterior,
      })
      .from(schema.funcionarioRegimeAgenda)
      .where(and(inArray(schema.funcionarioRegimeAgenda.funcionarioId, ids), isNull(schema.funcionarioRegimeAgenda.canceladoEm))),
    inicioAposDiariaPorCpf(cpfs),
    afastamentosPorCpf(cpfs, ini, fim),
    quebraCaixaPorCpf(cpfs, `${ano}-12`),
    fids.length
      ? db
          .select({ fornecedorId: schema.fornecedorFolha.fornecedorId, papel: schema.fornecedorFolha.papel })
          .from(schema.fornecedorFolha)
          .where(inArray(schema.fornecedorFolha.fornecedorId, fids))
      : Promise.resolve([] as { fornecedorId: string; papel: string | null }[]),
  ]);
  const trocasPor = new Map<string, Troca[]>();
  for (const a of agendas) {
    const l = trocasPor.get(a.funcionarioId) ?? [];
    l.push({ aPartir: a.aPartir, regimeAnterior: a.regimeAnterior });
    trocasPor.set(a.funcionarioId, l);
  }
  for (const l of trocasPor.values()) l.sort((x, y) => x.aPartir.localeCompare(y.aPartir));
  const diaristas = new Set(papeis.filter((p) => p.papel === 'diarista').map((p) => p.fornecedorId));

  const linhas: Linha13[] = [];
  const fora: Fora13[] = [];
  for (const f of funcs) {
    if (f.dataDesligamento) {
      fora.push({ nome: f.nome, motivo: `Saiu em ${brData(f.dataDesligamento)} — o 13º proporcional vai dentro da rescisão (TRCT); não se paga separado.` });
      continue;
    }
    if (f.fornecedorId && diaristas.has(f.fornecedorId)) {
      fora.push({ nome: f.nome, motivo: 'Diarista no sistema — não tem 13º pela folha.' });
      continue;
    }
    const trocas = trocasPor.get(f.id) ?? [];
    const admissao = admissaoNaFolha(f.dataAdmissao, f.cpf ? aposDiaria.get(f.cpf) : null);
    const diasPorMes = diasCltPorMes({
      ano,
      admissao,
      regimeHoje: f.regimeSalarial,
      trocas,
      afastamentos: f.cpf ? afast.get(f.cpf) : null,
    });
    const avos = diasPorMes.filter((d) => d >= DIAS_PRA_VALER_AVO).length;
    if (f.regimeSalarial !== 'clt_mensal') {
      // Hoje intermitente: o 13º dele sai todo mês na folha. Se foi CLT em parte do ano, avisa.
      const mesesClt = avos;
      fora.push({
        nome: f.nome,
        motivo:
          mesesClt > 0
            ? `Intermitente hoje (13º sai todo mês na folha), mas foi CLT mensal em ${mesesClt} mês(es) de ${ano} — conferir o 13º desses meses.`
            : 'Intermitente — o 13º já sai todo mês na folha.',
      });
      continue;
    }
    const salario = Number(f.salarioBase) || 0;
    if (!(salario > 0)) {
      fora.push({ nome: f.nome, motivo: 'CLT mensal sem salário no cadastro — preencher pra calcular.' });
      continue;
    }
    if (avos === 0) {
      fora.push({ nome: f.nome, motivo: `Nenhum mês de ${ano} com ${DIAS_PRA_VALER_AVO} dias ou mais como CLT mensal.` });
      continue;
    }
    const q = f.cpf ? quebra.get(f.cpf) : null;
    const quebraCaixa = q ? r2(q.referencia > 0 ? salario * (q.referencia / 100) : q.valor) : 0;
    const base = r2(salario + quebraCaixa);
    const p = calcularParcelas13(base, avos);
    const avisos: string[] = [];
    const primeiroMes = diasPorMes.findIndex((d) => d >= DIAS_PRA_VALER_AVO);
    const contaDesde =
      admissao && admissao >= ini
        ? admissao
        : trocas.find((t) => t.aPartir >= ini && t.aPartir <= fim && t.regimeAnterior !== 'clt_mensal')?.aPartir ?? null;
    if (trocas.some((t) => t.aPartir > ini && t.aPartir <= fim && t.regimeAnterior === 'intermitente_hora'))
      avisos.push('Foi intermitente em parte do ano: esses meses já tiveram o 13º na folha e não contam aqui.');
    const perdidos = diasPorMes
      .map((d, i) => ({ d, i }))
      .filter((x) => x.i > primeiroMes && x.d < DIAS_PRA_VALER_AVO);
    if (perdidos.length > 0) avisos.push(`${perdidos.length} mês(es) sem avo por afastamento pelo INSS ou troca de regime.`);
    if (p.integral > AVISO_IRRF_ACIMA) avisos.push('13º acima de R$ 5.000: pode ter imposto de renda na 2ª parcela (o sistema não calcula).');
    if (!f.dataAdmissao) avisos.push('Sem data de admissão no cadastro: contou o ano inteiro.');
    if (!f.cpf) avisos.push('Sem CPF no cadastro: afastamento e quebra de caixa não foram conferidos.');
    linhas.push({
      funcionarioId: f.id,
      nome: f.nome,
      cpf: f.cpf,
      cargo: f.cargoRegistro ?? f.cargo,
      empresaRegistro: f.empresaRegistro,
      contaDesde,
      salario,
      quebraCaixa,
      base,
      mediaVariaveis: 0,
      variaveisTotal: 0,
      variaveisMeses: 0,
      avos,
      diasPorMes,
      avisos,
      ...p,
    });
  }
  // Média de hora extra e noturno do ano: contracheque do mês ou, sem ele, as
  // horas do ponto no salário de hoje. Só os meses que valem avo, até o mês
  // corrente; divide pelos meses com avo já decorridos.
  const hoje = hojeBr();
  const ate = fim < hoje ? fim : hoje;
  const compAte = ate.slice(0, 7);
  try {
    const admissaoDe = new Map(funcs.map((f) => [f.id, f.dataAdmissao]));
    const variaveis = await variaveisDosMesesEmLote(
      linhas.map((l) => ({ id: l.funcionarioId, cpf: l.cpf, salario: l.salario, admissao: admissaoDe.get(l.funcionarioId) ?? ini })),
      ate,
      { incluirMesDeAte: true, desde: `${ano}-01` },
    );
    for (const l of linhas) {
      const meses = variaveis.get(l.funcionarioId) ?? [];
      const valeAvo = (comp: string) => comp.startsWith(`${ano}-`) && (l.diasPorMes[Number(comp.slice(5)) - 1] ?? 0) >= DIAS_PRA_VALER_AVO;
      const total = r2(meses.filter((m) => valeAvo(m.comp)).reduce((s, m) => s + m.valor, 0));
      const decorridos = l.diasPorMes.filter((d, i) => d >= DIAS_PRA_VALER_AVO && `${ano}-${String(i + 1).padStart(2, '0')}` <= compAte).length;
      if (!(total > 0) || decorridos === 0) continue;
      l.variaveisTotal = total;
      l.variaveisMeses = decorridos;
      l.mediaVariaveis = r2(total / decorridos);
      Object.assign(l, calcularParcelas13ComMedia(l.base, l.mediaVariaveis, l.avos));
      if (l.integral > AVISO_IRRF_ACIMA && !l.avisos.some((x) => x.startsWith('13º acima')))
        l.avisos.push('13º acima de R$ 5.000: pode ter imposto de renda na 2ª parcela (o sistema não calcula).');
    }
  } catch {
    // sem a média, as linhas ficam como antes (só salário)
  }
  linhas.sort((a, b) => a.nome.localeCompare(b.nome));
  fora.sort((a, b) => a.nome.localeCompare(b.nome));
  const soma = (k: keyof Parcelas13) => r2(linhas.reduce((s, l) => s + l[k], 0));
  return { ano, linhas, fora, totais: { integral: soma('integral'), primeira: soma('primeira'), inss: soma('inss'), segunda: soma('segunda') } };
}
