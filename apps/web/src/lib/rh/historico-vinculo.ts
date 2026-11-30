// Histórico de vínculo de cada pessoa — o que se lê ANTES de qualquer conta
// trabalhista (dono 30/11/2026: "se é intermitente é um cálculo, se for CLT é
// outro cálculo, então sempre que for fazer essa conta você observe as mudanças
// que houveram ... ler esse histórico, organizar isso aí para não dar erro").
//
// O cadastro (funcionario) só guarda o regime de HOJE. Quem lê só ele trata o
// ano inteiro como se a pessoa sempre tivesse sido o que é agora — os seis da
// Tabuará que viraram CLT em 01/11/2026 pareceriam CLT desde janeiro. Aqui sai,
// por pessoa, a linha do tempo montada de todas as fontes:
//
//   admissão / desligamento   funcionario.data_admissao / data_desligamento
//   diarista até              fornecedor_folha.diarista_ate (a mensal começa no dia seguinte)
//   troca de regime e salário funcionario_regime_agenda (a_partir, de → para, motivo)
//   afastamento               funcionario_atestado (origem 'inss' = INSS desde o 1º dia)
//   outra casa                mesmo CPF com cadastro em outra filial
//
// E os alertas: o que no histórico pode fazer a conta sair errada. Só leitura.

import { db, schema } from '@concilia/db';
import { and, inArray, isNull } from 'drizzle-orm';
import { afastamentosPorCpf, inicioAposDiariaPorCpf } from '@/lib/rh/folha-mensal-dados';

export type TipoEvento = 'admissao' | 'diarista' | 'regime' | 'salario' | 'afastamento' | 'desligamento' | 'agendado';

export interface EventoVinculo {
  data: string;
  tipo: TipoEvento;
  texto: string;
}

export interface PeriodoVinculo {
  de: string | null;
  /** null = até hoje. */
  ate: string | null;
  regime: string | null;
}

export interface HistoricoVinculo {
  funcionarioId: string;
  nome: string;
  cpf: string | null;
  filialId: string;
  regimeHoje: string | null;
  /** Em que regime a pessoa esteve, em ordem. Só o que a agenda de regime explica. */
  periodos: PeriodoVinculo[];
  /** Tudo que aconteceu, em ordem de data. */
  eventos: EventoVinculo[];
  /** O que pode fazer a conta sair errada. */
  alertas: string[];
  /** O regime do cadastro não bate com a última troca registrada (mudaram na mão, sem data). */
  cadastroDiverge: boolean;
}

const brData = (ymd: string) => `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}/${ymd.slice(0, 4)}`;
const brl = (v: string | number | null) =>
  v == null ? null : Number(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const diaAntes = (ymd: string) => {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};

export function nomeRegime(r: string | null): string {
  if (r === 'clt_mensal') return 'CLT mensal';
  if (r === 'intermitente_hora') return 'intermitente';
  return r ?? 'sem regime no cadastro';
}

/** Eventos que caem dentro do período (as duas pontas contam). */
export function mudancasNoPeriodo(h: HistoricoVinculo, ini: string, fim: string): EventoVinculo[] {
  return h.eventos.filter((e) => e.data >= ini && e.data <= fim);
}

/** "intermitente até 31/10/2026 → CLT mensal desde 01/11/2026" (uma linha pra tela). */
export function resumoRegime(h: HistoricoVinculo): string {
  if (h.periodos.length <= 1) return `${nomeRegime(h.regimeHoje)}${h.periodos[0]?.de ? ` desde ${brData(h.periodos[0].de)}` : ''}`;
  return h.periodos
    .map((p) => (p.ate ? `${nomeRegime(p.regime)} até ${brData(p.ate)}` : `${nomeRegime(p.regime)} desde ${brData(p.de!)}`))
    .join(' → ');
}

/** Regime no dia, pelo histórico (não pelo cadastro de hoje). */
export function regimeEm(h: HistoricoVinculo, dia: string): string | null {
  for (const p of h.periodos) if ((!p.de || dia >= p.de) && (!p.ate || dia <= p.ate)) return p.regime;
  return h.regimeHoje;
}

export async function historicoVinculo(funcionarioIds: string[], hoje: string): Promise<Map<string, HistoricoVinculo>> {
  const saida = new Map<string, HistoricoVinculo>();
  if (funcionarioIds.length === 0) return saida;
  const funcs = await db.select().from(schema.funcionario).where(inArray(schema.funcionario.id, funcionarioIds));
  const cpfs = [...new Set(funcs.map((f) => f.cpf).filter((c): c is string => !!c))];
  const [agendas, aposDiaria, afast, outros] = await Promise.all([
    db
      .select()
      .from(schema.funcionarioRegimeAgenda)
      .where(and(inArray(schema.funcionarioRegimeAgenda.funcionarioId, funcionarioIds), isNull(schema.funcionarioRegimeAgenda.canceladoEm))),
    inicioAposDiariaPorCpf(cpfs),
    afastamentosPorCpf(cpfs, '2000-01-01', '2099-12-31'),
    cpfs.length
      ? db
          .select({
            id: schema.funcionario.id,
            cpf: schema.funcionario.cpf,
            filialId: schema.funcionario.filialId,
            regime: schema.funcionario.regimeSalarial,
            admissao: schema.funcionario.dataAdmissao,
            desligamento: schema.funcionario.dataDesligamento,
          })
          .from(schema.funcionario)
          .where(inArray(schema.funcionario.cpf, cpfs))
      : Promise.resolve([]),
  ]);
  const filiais = await db.select({ id: schema.filial.id, nome: schema.filial.nome }).from(schema.filial);
  const nomeFilial = new Map(filiais.map((f) => [f.id, f.nome]));

  for (const f of funcs) {
    const eventos: EventoVinculo[] = [];
    const alertas: string[] = [];
    const minhas = agendas.filter((a) => a.funcionarioId === f.id).sort((a, b) => a.aPartir.localeCompare(b.aPartir));
    const valendo = minhas.filter((a) => a.aPartir <= hoje);
    const futuras = minhas.filter((a) => a.aPartir > hoje);

    if (f.dataAdmissao) eventos.push({ data: f.dataAdmissao, tipo: 'admissao', texto: 'Admissão no cadastro' });
    else alertas.push('Sem data de admissão no cadastro: a conta trata como se estivesse desde sempre.');

    const apos = f.cpf ? aposDiaria.get(f.cpf) : null;
    if (apos) {
      eventos.push({
        data: diaAntes(apos),
        tipo: 'diarista',
        texto: `Diarista até aqui (recebeu diária na folha semanal); a folha mensal começa em ${brData(apos)}`,
      });
      if (f.dataAdmissao && apos > f.dataAdmissao)
        alertas.push(`Foi diarista até ${brData(diaAntes(apos))}: os dias antes disso já foram pagos por diária e não entram na conta mensal.`);
    }

    for (const a of valendo) {
      const mudouRegime = a.regimeAnterior !== a.regimeSalarial;
      const mudouSalario = a.salarioBase != null && Number(a.salarioBase) !== Number(a.salarioAnterior ?? NaN);
      const partes: string[] = [];
      if (mudouRegime) partes.push(`${nomeRegime(a.regimeAnterior)} → ${nomeRegime(a.regimeSalarial)}`);
      if (mudouSalario) partes.push(`salário ${brl(a.salarioAnterior) ?? '—'} → ${brl(a.salarioBase)}`);
      if (partes.length === 0) partes.push(`${nomeRegime(a.regimeSalarial)} (sem mudança registrada)`);
      eventos.push({
        data: a.aPartir,
        tipo: mudouRegime ? 'regime' : 'salario',
        texto: partes.join(', ') + (a.motivo ? ` — ${a.motivo}` : ''),
      });
      if (!a.aplicadoEm) alertas.push(`Troca de ${brData(a.aPartir)} já venceu e não foi aplicada no cadastro: o regime/salário de hoje pode estar atrasado.`);
      if (mudouRegime && a.aPartir.slice(8, 10) !== '01')
        alertas.push(`Trocou de regime no meio do mês (${brData(a.aPartir)}): esse mês se divide — parte ${nomeRegime(a.regimeAnterior)}, parte ${nomeRegime(a.regimeSalarial)}.`);
    }
    for (const a of futuras)
      eventos.push({
        data: a.aPartir,
        tipo: 'agendado',
        texto: `Agendado: ${nomeRegime(a.regimeSalarial)}${a.salarioBase != null ? `, salário ${brl(a.salarioBase)}` : ''}${a.motivo ? ` — ${a.motivo}` : ''}`,
      });

    for (const af of (f.cpf ? afast.get(f.cpf) : null) ?? [])
      eventos.push({
        data: af.inicio,
        tipo: 'afastamento',
        texto: `${af.inss ? 'Afastado pelo INSS' : 'Atestado'} de ${brData(af.inicio)} a ${brData(af.fim)}${af.inss ? ' (sem salário desde o 1º dia)' : ''}`,
      });

    if (f.dataDesligamento) eventos.push({ data: f.dataDesligamento, tipo: 'desligamento', texto: 'Desligamento' });
    else if (!f.ativo) alertas.push('Inativo no cadastro, mas sem data de desligamento.');

    // Períodos de regime: só as trocas de regime que já valem.
    const trocas = valendo.filter((a) => a.regimeAnterior !== a.regimeSalarial);
    const periodos: PeriodoVinculo[] = [];
    let de: string | null = f.dataAdmissao;
    let regime: string | null = trocas[0]?.regimeAnterior ?? f.regimeSalarial;
    for (const t of trocas) {
      if (!de || t.aPartir > de) periodos.push({ de, ate: diaAntes(t.aPartir), regime });
      de = t.aPartir;
      regime = t.regimeSalarial;
    }
    periodos.push({ de, ate: f.dataDesligamento, regime });

    if (regime !== f.regimeSalarial)
      alertas.push(
        `O cadastro diz ${nomeRegime(f.regimeSalarial)}, mas a última troca registrada deixou ${nomeRegime(regime)}: alguém mudou o regime direto no cadastro, sem data. Descobrir QUANDO mudou antes de calcular.`,
      );
    if (f.regimeSalarial === 'clt_mensal' && !(Number(f.salarioBase) > 0)) alertas.push('CLT mensal sem salário no cadastro.');
    if (!f.cpf) alertas.push('Sem CPF no cadastro: diarista, afastamento e outras casas não foram conferidos.');

    for (const o of outros) {
      if (o.cpf !== f.cpf || o.id === f.id) continue;
      alertas.push(
        `Tem outro cadastro em ${nomeFilial.get(o.filialId) ?? 'outra casa'} (${nomeRegime(o.regime)}${o.admissao ? `, desde ${brData(o.admissao)}` : ''}${o.desligamento ? `, saiu em ${brData(o.desligamento)}` : ''}): conferir se a conta deve somar ou separar as casas.`,
      );
    }

    eventos.sort((a, b) => a.data.localeCompare(b.data));
    saida.set(f.id, {
      funcionarioId: f.id,
      nome: f.nome,
      cpf: f.cpf,
      filialId: f.filialId,
      regimeHoje: f.regimeSalarial,
      periodos,
      eventos,
      alertas,
      cadastroDiverge: regime !== f.regimeSalarial,
    });
  }
  return saida;
}

/** Histórico de todo mundo de uma casa (ativos e quem saiu de `desde` pra cá). */
export async function historicoVinculoDaCasa(filialId: string, hoje: string, desde?: string): Promise<HistoricoVinculo[]> {
  const funcs = await db
    .select({ id: schema.funcionario.id, filialId: schema.funcionario.filialId, desligamento: schema.funcionario.dataDesligamento })
    .from(schema.funcionario)
    .where(inArray(schema.funcionario.filialId, [filialId]));
  const ids = funcs.filter((f) => !f.desligamento || !desde || f.desligamento >= desde).map((f) => f.id);
  const m = await historicoVinculo(ids, hoje);
  return [...m.values()].sort((a, b) => a.nome.localeCompare(b.nome));
}
