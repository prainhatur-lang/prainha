// Contracheque do mês por pessoa (dono 09/12/2026: "vamos emitir também os
// contra-cheques pelo WhatsApp de todos, das horas registradas, de acordo com a
// legislação. Só os registrados CLT, intermitente e 12 por 36").
//
// O cálculo é o MESMO da impressão da nossa folha
// (app/rh/folha-contador/nossa/imprimir): ponto + salário do cadastro,
// lib/rh/folha-mensal.ts. Aqui ele vira, por pessoa, a foto do recibo (CLT
// art. 464) + o espelho das batidas do ponto, e diz quem fica de fora e por quê.
//
// Quem entra: tipo (lib/rh/tipo-pessoa) CLT, intermitente ou 12x36 — o 12x36
// é CLT mensal com a jornada "12x36" (nome da rh_jornada) e a folha paga como
// CLT mensal. Diarista e sem registro ficam de fora. O regime do mês vem da
// agenda de regime (comRegimeDoMes) e é conferido com o histórico de vínculo
// (regimeEm): divergência vira aviso na prévia.
//
// O dobro pago "por fora" (banco de horas, lançamento 'pagamento') não é
// contracheque — não entra aqui.

import { db, schema } from '@concilia/db';
import { and, eq, gte, inArray, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import { comRegimeDoMes } from '@/lib/rh/regime-no-mes';
import { feriadosAPagarPorCpf } from '@/lib/rh/feriado-trabalhado';
import { faltasDoMesPorCpf } from '@/lib/rh/folha-faltas';
import { calcularFolhaMensal, type FolhaCalc, type RegimeFolha } from '@/lib/rh/folha-mensal';
import {
  admissaoNaFolha,
  afastamentosPorCpf,
  ajudaCustoPorCpf,
  consignadoPorCpf,
  diferencaSalarialPorCpf,
  horasDoMesPorCpf,
  inicioAposDiariaPorCpf,
  planoSaudePorCpf,
  quebraCaixaPorCpf,
  salarioFamiliaPorCpf,
} from '@/lib/rh/folha-mensal-dados';
import { proximosFeriados } from '@/lib/reservas/feriados';
import { tiposDasPessoas, type TipoPessoa } from '@/lib/rh/tipo-pessoa';
import { historicoVinculo, nomeRegime, regimeEm } from '@/lib/rh/historico-vinculo';
import { celular11 } from '@/lib/whatsapp-nao-enviar';
import { hojeBr } from '@/lib/datas';

const MESES = ['', 'janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
export const nomeCompetencia = (comp: string) => {
  const [a, m] = comp.split('-');
  return `${MESES[Number(m)] ?? m}/${a}`;
};
export const ultimoDiaCompetencia = (comp: string) => {
  const [a, m] = comp.split('-').map(Number);
  return `${comp}-${String(new Date(Date.UTC(a, m, 0)).getUTCDate()).padStart(2, '0')}`;
};

export type TipoContracheque = 'clt' | 'intermitente' | '12x36';
export const TIPOS_COM_CONTRACHEQUE: TipoPessoa[] = ['clt', 'intermitente', '12x36'];

/** Um dia do espelho: as batidas (HH:MM) e as horas que a folha contou. */
export interface DiaEspelho {
  dia: string;
  batidas: Array<{ hora: string; tipo: 'entrada' | 'saida'; casa?: string | null }>;
  /** minutos que a folha pagou nesse dia (0 = dia com batida que não conta, ex.: intervalo pendente) */
  min: number;
  noturnoMin: number;
  fonte: 'ponto' | 'stelanto' | null;
}

/** Foto do recibo que vai pro link público (jsonb contracheque_envio.calculo). */
export interface FotoContracheque {
  versao: 1;
  competencia: string;
  casa: string;
  empresa: string;
  cnpj: string | null;
  /** Quem paga, pelo nome do dia a dia (E.B. Serviços, Prainha Bar, Lelis...):
   *  vai na mensagem. Ausente nas fotos antigas (usa a casa). */
  empregador?: string;
  nome: string;
  cpf: string | null;
  matricula: string | null;
  cargo: string | null;
  cbo: string | null;
  admissao: string | null;
  regime: RegimeFolha;
  tipo: TipoContracheque;
  salarioBase: number;
  calc: FolhaCalc;
  espelho: DiaEspelho[];
  geradoEm: string;
}

export interface PessoaComContracheque {
  funcionarioId: string;
  nome: string;
  tipo: TipoContracheque;
  telefone: string | null;
  /** O que pode fazer o recibo sair errado (regime divergente, alertas do histórico). */
  avisos: string[];
  foto: FotoContracheque;
}

export interface PessoaSemContracheque {
  funcionarioId: string;
  nome: string;
  motivo: string;
}

export async function contrachequesDoMes(
  filialId: string,
  comp: string,
): Promise<{ dentro: PessoaComContracheque[]; fora: PessoaSemContracheque[]; casa: string }> {
  const ini = `${comp}-01`;
  const fim = ultimoDiaCompetencia(comp);
  const hoje = hojeBr();
  const diaTipo = fim < hoje ? fim : hoje;

  const [fil] = await db.select({ nome: schema.filial.nome }).from(schema.filial).where(eq(schema.filial.id, filialId));
  const casa = fil?.nome ?? '';

  // Empregador pelo CNPJ de registro: o nome do cadastro de empresas (filial) e
  // a razão social como o contador escreve (a ficha tem "EB SERVIÇOS" e
  // "E.B.SERVICOS" pro mesmo CNPJ). Quem recebe pela E.B. recebe da E.B.
  const nomePorCnpj = new Map<string, string>();
  for (const r of await db.select({ nome: schema.filial.nome, cnpj: schema.filial.cnpj }).from(schema.filial)) {
    const c = (r.cnpj ?? '').replace(/\D/g, '');
    if (c.length === 14 && !/^0+$/.test(c)) nomePorCnpj.set(c, r.nome);
  }
  const razaoPorCnpj = new Map<string, string>();
  for (const r of (await db.execute(sql`
    SELECT DISTINCT ON (regexp_replace(cnpj, '\D', '', 'g')) regexp_replace(cnpj, '\D', '', 'g') AS cnpj, empresa
      FROM folha_contador WHERE cnpj IS NOT NULL AND empresa IS NOT NULL
     ORDER BY regexp_replace(cnpj, '\D', '', 'g'), competencia DESC
  `)) as unknown as { cnpj: string; empresa: string }[]) razaoPorCnpj.set(r.cnpj, r.empresa);

  const todos = await comRegimeDoMes(
    await db
      .select()
      .from(schema.funcionario)
      .where(and(eq(schema.funcionario.filialId, filialId), isNotNull(schema.funcionario.regimeSalarial))),
    ini,
  );
  const ativos = todos
    .filter((f) => (!f.dataAdmissao || f.dataAdmissao <= fim) && (!f.dataDesligamento || f.dataDesligamento >= ini))
    .sort((a, b) => a.nome.localeCompare(b.nome));

  const fora: PessoaSemContracheque[] = [];
  const ids = ativos.map((f) => f.id);
  const [tipos, hist] = await Promise.all([tiposDasPessoas(ids, diaTipo), historicoVinculo(ids, hoje)]);

  const doMes = ativos.filter((f) => {
    const tipo = tipos.get(f.id) ?? 'outros';
    if (!TIPOS_COM_CONTRACHEQUE.includes(tipo)) {
      fora.push({
        funcionarioId: f.id,
        nome: f.nome,
        motivo: tipo === 'diarista' ? 'diarista (sem carteira)' : 'sem registro (sem folha do contador nem empresa de registro na ficha)',
      });
      return false;
    }
    if (f.regimeSalarial !== 'clt_mensal' && f.regimeSalarial !== 'intermitente_hora') {
      fora.push({ funcionarioId: f.id, nome: f.nome, motivo: `regime no mês: ${nomeRegime(f.regimeSalarial)}` });
      return false;
    }
    if (!Number(f.salarioBase)) {
      fora.push({ funcionarioId: f.id, nome: f.nome, motivo: 'sem salário na ficha' });
      return false;
    }
    // Saiu no mês: o mês vai inteiro no termo de rescisão (TRCT), não em recibo
    // de salário. Caso (Mar, 11/2026): garçom intermitente que saiu no mês
    // recebeu recibo de novembro com um líquido que nunca foi pago assim.
    if (f.dataDesligamento && f.dataDesligamento >= ini && f.dataDesligamento <= fim) {
      fora.push({
        funcionarioId: f.id,
        nome: f.nome,
        motivo: `saiu em ${f.dataDesligamento.split('-').reverse().join('/')}: o mês é pago na rescisão (TRCT)`,
      });
      return false;
    }
    return true;
  });

  const cpfs = [...new Set(doMes.map((f) => f.cpf).filter((c): c is string => !!c))];
  const [aposDiaria, horas, feriados, salFamilia, ajudaCusto, afast, quebraCaixa, planoSaude, difSalarial, faltas, consignado, feriadoTrab, batidas] =
    await Promise.all([
      inicioAposDiariaPorCpf(cpfs),
      horasDoMesPorCpf(cpfs, ini, fim),
      proximosFeriados(ini, 31).then((l) => l.map((f) => f.data)),
      salarioFamiliaPorCpf(cpfs, comp),
      ajudaCustoPorCpf(cpfs, comp),
      afastamentosPorCpf(cpfs, ini, fim),
      quebraCaixaPorCpf(cpfs, comp),
      planoSaudePorCpf(cpfs, comp),
      diferencaSalarialPorCpf(cpfs, comp),
      faltasDoMesPorCpf(cpfs, ini, fim),
      consignadoPorCpf(cpfs, comp),
      feriadosAPagarPorCpf(cpfs, comp),
      batidasDoMesPorCpf(cpfs, ini, fim, filialId),
    ]);

  const dentro: PessoaComContracheque[] = [];
  const geradoEm = new Date().toISOString();
  for (const f of doMes) {
    const cpf = f.cpf;
    const regime = f.regimeSalarial as RegimeFolha;
    const dias = cpf ? horas.get(cpf) ?? [] : [];
    const calc = calcularFolhaMensal({
      regime,
      salario: Number(f.salarioBase),
      comp,
      admissao: admissaoNaFolha(f.dataAdmissao, cpf ? aposDiaria.get(cpf) : null),
      desligamento: f.dataDesligamento,
      dias,
      feriados,
      salarioFamilia: cpf ? salFamilia.get(cpf) : null,
      ajudaCusto: cpf ? ajudaCusto.get(cpf) : null,
      quebraCaixa: cpf ? quebraCaixa.get(cpf) : null,
      planoSaude: cpf ? planoSaude.get(cpf) : null,
      consignado: cpf ? consignado.get(cpf) : null,
      diferencaSalarial: cpf ? difSalarial.get(cpf) : null,
      afastamentos: cpf ? afast.get(cpf) : null,
      faltas: cpf ? faltas.get(cpf) : null,
      feriadoTrabalhado: cpf ? feriadoTrab.get(cpf) ?? null : null,
      troca: f.trocaNoMes ?? null,
    });
    // Sem provento no mês (intermitente sem convocação, afastado pelo INSS o mês
    // todo, desligado que recebe pela rescisão): não há recibo de pagamento.
    if (!(calc.proventos > 0)) {
      const porque = calc.avisos.find((a) => /INSS|rescis|Sem ponto/i.test(a));
      fora.push({ funcionarioId: f.id, nome: f.nome, motivo: `nada a receber no mês${porque ? `: ${porque}` : ''}` });
      continue;
    }

    const avisos: string[] = [];
    const h = hist.get(f.id);
    if (h) {
      const doHist = regimeEm(h, ini);
      if (doHist && doHist !== regime) {
        avisos.push(`regime no histórico em ${nomeCompetencia(comp)}: ${nomeRegime(doHist)}; a folha calculou como ${nomeRegime(regime)}`);
      }
      avisos.push(...h.alertas);
    }

    // Espelho: todo dia com batida ou com hora contada.
    const porDia = new Map<string, DiaEspelho>();
    for (const d of dias) porDia.set(d.dia, { dia: d.dia, batidas: [], min: d.min, noturnoMin: d.noturnoMin, fonte: d.fonte ?? null });
    for (const b of (cpf ? batidas.get(cpf) : null) ?? []) {
      const d = porDia.get(b.dia) ?? { dia: b.dia, batidas: [], min: 0, noturnoMin: 0, fonte: null };
      d.batidas.push({ hora: b.hora, tipo: b.tipo, casa: b.casa });
      porDia.set(b.dia, d);
    }
    const espelho = [...porDia.values()].sort((a, b) => a.dia.localeCompare(b.dia));

    // 12x36 vem da jornada; fora isso, o regime do mês decide (a última folha do
    // contador pode estar com o vínculo antigo).
    const cnpjReg = (f.cnpjRegistro ?? '').replace(/\D/g, '');
    const tipo: TipoContracheque = tipos.get(f.id) === '12x36' ? '12x36' : regime === 'intermitente_hora' ? 'intermitente' : 'clt';
    dentro.push({
      funcionarioId: f.id,
      nome: f.nome,
      tipo,
      telefone: celular11(f.telefone),
      avisos,
      foto: {
        versao: 1,
        competencia: comp,
        casa,
        empresa: razaoPorCnpj.get(cnpjReg) || f.empresaRegistro || casa,
        cnpj: f.cnpjRegistro ?? null,
        empregador: nomePorCnpj.get(cnpjReg) || f.empresaRegistro || casa,
        nome: f.nome,
        cpf: f.cpf ?? null,
        matricula: f.matriculaFolha ?? null,
        cargo: f.cargoRegistro || f.cargo || null,
        cbo: f.cbo ?? null,
        admissao: f.dataAdmissao ?? null,
        regime,
        tipo,
        salarioBase: Number(f.salarioBase),
        calc,
        espelho,
        geradoEm,
      },
    });
  }
  return { dentro, fora, casa };
}

/** Batidas do mês por CPF (todas as casas), HH:MM no horário de Brasília. */
async function batidasDoMesPorCpf(
  cpfs: string[],
  ini: string,
  fim: string,
  filialDaFolha: string,
): Promise<Map<string, Array<{ dia: string; hora: string; tipo: 'entrada' | 'saida'; casa: string | null }>>> {
  const out = new Map<string, Array<{ dia: string; hora: string; tipo: 'entrada' | 'saida'; casa: string | null }>>();
  if (!cpfs.length) return out;
  const linhas = await db
    .select({
      cpf: schema.funcionario.cpf,
      dia: schema.pontoBatida.diaOperacional,
      quando: schema.pontoBatida.quando,
      tipo: schema.pontoBatida.tipo,
      filialId: schema.pontoBatida.filialId,
      casa: schema.filial.nome,
    })
    .from(schema.pontoBatida)
    .innerJoin(schema.funcionario, eq(schema.funcionario.id, schema.pontoBatida.funcionarioId))
    .innerJoin(schema.filial, eq(schema.filial.id, schema.pontoBatida.filialId))
    .where(
      and(
        inArray(schema.funcionario.cpf, cpfs),
        gte(schema.pontoBatida.diaOperacional, ini),
        lte(schema.pontoBatida.diaOperacional, fim),
        isNull(schema.pontoBatida.excluidaEm),
      ),
    );
  linhas.sort((a, b) => +new Date(a.quando) - +new Date(b.quando));
  const fmt = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hour12: false });
  for (const l of linhas) {
    if (!l.cpf) continue;
    const lista = out.get(l.cpf) ?? [];
    lista.push({
      dia: String(l.dia),
      hora: fmt.format(new Date(l.quando)),
      tipo: l.tipo === 'saida' ? 'saida' : 'entrada',
      casa: l.filialId === filialDaFolha ? null : l.casa,
    });
    out.set(l.cpf, lista);
  }
  return out;
}

/**
 * Contracheque do mês de UMA pessoa, com as mesmas entradas do recibo
 * (contrachequesDoMes): ponto, regime do mês pela agenda, salário-família, ajuda
 * de custo, quebra de caixa, plano de saúde, consignado, diferença da CCT,
 * atestados, faltas e feriado trabalhado. Não barra quem saiu no mês: é daqui
 * que o TRCT tira o mês da saída (dono 09/12/2026: "para fazer o TRCT, é
 * obrigatório verificar o contra-cheque... você tem que ver o cálculo correto").
 * `desligamento`: a data da saída do termo (a ficha pode ainda não ter).
 * null = sem CPF, sem salário ou regime fora da folha mensal.
 */
export async function contrachequeDaPessoa(
  funcionarioId: string,
  comp: string,
  desligamento?: string | null,
): Promise<FolhaCalc | null> {
  const ini = `${comp}-01`;
  const fim = ultimoDiaCompetencia(comp);
  const [linha] = await db.select().from(schema.funcionario).where(eq(schema.funcionario.id, funcionarioId)).limit(1);
  if (!linha?.cpf) return null;
  const [f] = await comRegimeDoMes([linha], ini);
  const cpf = linha.cpf;
  if (f.regimeSalarial !== 'clt_mensal' && f.regimeSalarial !== 'intermitente_hora') return null;
  if (!Number(f.salarioBase)) return null;
  const cpfs = [cpf];
  const [aposDiaria, horas, feriados, salFamilia, ajudaCusto, afast, quebraCaixa, planoSaude, difSalarial, faltas, consignado, feriadoTrab] =
    await Promise.all([
      inicioAposDiariaPorCpf(cpfs),
      horasDoMesPorCpf(cpfs, ini, fim),
      proximosFeriados(ini, 31).then((l) => l.map((x) => x.data)),
      salarioFamiliaPorCpf(cpfs, comp),
      ajudaCustoPorCpf(cpfs, comp),
      afastamentosPorCpf(cpfs, ini, fim),
      quebraCaixaPorCpf(cpfs, comp),
      planoSaudePorCpf(cpfs, comp),
      diferencaSalarialPorCpf(cpfs, comp),
      faltasDoMesPorCpf(cpfs, ini, fim),
      consignadoPorCpf(cpfs, comp),
      feriadosAPagarPorCpf(cpfs, comp),
    ]);
  return calcularFolhaMensal({
    regime: f.regimeSalarial as RegimeFolha,
    salario: Number(f.salarioBase),
    comp,
    admissao: admissaoNaFolha(f.dataAdmissao, aposDiaria.get(cpf)),
    desligamento: desligamento ?? f.dataDesligamento,
    dias: horas.get(cpf) ?? [],
    feriados,
    salarioFamilia: salFamilia.get(cpf),
    ajudaCusto: ajudaCusto.get(cpf),
    quebraCaixa: quebraCaixa.get(cpf),
    planoSaude: planoSaude.get(cpf),
    consignado: consignado.get(cpf),
    diferencaSalarial: difSalarial.get(cpf),
    afastamentos: afast.get(cpf),
    faltas: faltas.get(cpf),
    feriadoTrabalhado: feriadoTrab.get(cpf) ?? null,
    troca: f.trocaNoMes ?? null,
  });
}
