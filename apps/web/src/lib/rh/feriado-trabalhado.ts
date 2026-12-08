// Feriado trabalhado: folga em até 60 dias ou o dia em dobro na folha.
//
// Dono, 08/12/2026: "vamos controlar a compensação do feriado". Regra (CCT
// SINDHOTRE cl. 5/6 + Súmula 146 TST): quem trabalhou no feriado ganha 1 dia
// de folga em até 60 dias. Sem a folga no prazo, as horas daquele dia saem em
// dobro na folha mensal (além do salário, que já paga o dia).
//
//  - CLT mensal (no DIA do feriado, pelo histórico de vínculo): uma linha
//    `pendente` com prazo = feriado + 60. O gerente marca a folga na tela
//    /rh/feriados → vira folga na escala (rh_escala_dia) e a linha sai da
//    folha. Passou o prazo sem folga: a folha do mês do prazo paga
//    horas × (salário/220) × 2 (rubrica FERIADO TRABALHADO).
//  - Intermitente: não tem folga fixa. As horas do feriado já saem na 9435;
//    a folha do mês do feriado paga o adicional de 100% (horas × valor-hora).
//  - Diarista, sem regime ou dia antes do "diarista até": fora.
//
// A folha nunca paga linha antes de FERIADO_PAGA_DESDE: as folhas de 10 e
// 11/2026 já foram fechadas e pagas; o que ficou de antes cai em 12/2026.

import { db, schema } from '@concilia/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { proximosFeriados } from '@/lib/reservas/feriados';
import { horasDoMesPorCpf, inicioAposDiariaPorCpf } from './folha-mensal-dados';
import { historicoVinculo, regimeEm } from './historico-vinculo';

/** Dias pra dar a folga (CCT SINDHOTRE). */
export const FERIADO_PRAZO_DIAS = 60;
/** Quantos dias antes do prazo o relatório diário começa a avisar. */
export const FERIADO_AVISO_DIAS = 10;
/** Primeira competência em que a folha paga feriado (as anteriores já foram pagas). */
export const FERIADO_PAGA_DESDE = '2026-12';
/** Desde quando o ponto próprio é confiável pra descobrir quem trabalhou
 *  (troca do Stelanto: Mar 28/09, Bar e Tabuará 01/10/2026). */
export const FERIADO_DETECTA_DESDE = '2026-10-01';

const REGIMES = new Set(['clt_mensal', 'intermitente_hora']);

function addDias(ymd: string, n: number): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function diasEntre(de: string, ate: string): number {
  return Math.round((Date.parse(`${ate}T12:00:00Z`) - Date.parse(`${de}T12:00:00Z`)) / 86400000);
}
const r2 = (v: number) => Math.round(v * 100) / 100;
const brData = (ymd: string) => `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}/${ymd.slice(0, 4)}`;

function linhas<T>(res: unknown): T[] {
  return (Array.isArray(res) ? res : ((res as { rows?: unknown[] }).rows ?? [])) as T[];
}

/** Feriados (nacionais + Sergipe/Aracaju) de `de` até `ate`, as duas pontas. */
export async function feriadosEntre(de: string, ate: string): Promise<{ data: string; nome: string }[]> {
  if (ate < de) return [];
  return (await proximosFeriados(de, diasEntre(de, ate))).map((f) => ({ data: f.data, nome: f.nome }));
}

/** Em que competência a folha paga a linha (só vale pra status pendente). */
export function competenciaDoPagamento(l: { regime: string; feriado: string; prazo: string }): string {
  const base = (l.regime === 'clt_mensal' ? l.prazo : l.feriado).slice(0, 7);
  return base < FERIADO_PAGA_DESDE ? FERIADO_PAGA_DESDE : base;
}

/** Valor que a folha paga: CLT = horas × hora × 2; intermitente = horas × hora (o adicional; as horas já saem na 9435). */
export function valorDoFeriado(l: { regime: string; minutos: number; valorHora: number }): number {
  const horas = l.minutos / 60;
  return r2(horas * l.valorHora * (l.regime === 'clt_mensal' ? 2 : 1));
}

/**
 * Procura no ponto quem trabalhou em feriado e grava uma linha por pessoa e
 * feriado (idempotente). Linha já existente só tem minutos/regime/valor
 * atualizados enquanto está pendente; folga marcada e cancelamento ficam.
 * Feriado de hoje não entra (o dia ainda não fechou).
 */
export async function detectarFeriadosTrabalhados(opts: {
  hoje: string;
  filialId?: string | null;
  desde?: string;
}): Promise<{ novas: number; atualizadas: number }> {
  const desde = opts.desde ?? FERIADO_DETECTA_DESDE;
  const feriados = await feriadosEntre(desde, addDias(opts.hoje, -1));
  if (feriados.length === 0) return { novas: 0, atualizadas: 0 };
  const nomeDoFeriado = new Map(feriados.map((f) => [f.data, f.nome]));

  const datas = sql.join(feriados.map((f) => sql`${f.data}::date`), sql`, `);
  const filtroCasa = opts.filialId ? sql`AND b.filial_id = ${opts.filialId}::uuid` : sql``;
  const achados = linhas<{ funcionario_id: string; filial_id: string; dia: string; batidas: number }>(
    await db.execute(sql`
      SELECT b.funcionario_id, b.filial_id, b.dia_operacional::text AS dia, count(*)::int AS batidas
        FROM ponto_batida b
       WHERE b.excluida_em IS NULL
         AND b.dia_operacional IN (${datas})
         ${filtroCasa}
       GROUP BY 1, 2, 3
    `),
  );
  if (achados.length === 0) return { novas: 0, atualizadas: 0 };

  const ids = [...new Set(achados.map((a) => a.funcionario_id))];
  const funcs = await db
    .select({
      id: schema.funcionario.id,
      cpf: schema.funcionario.cpf,
      salario: schema.funcionario.salarioBase,
    })
    .from(schema.funcionario)
    .where(inArray(schema.funcionario.id, ids));
  const fDe = new Map(funcs.map((f) => [f.id, f]));
  const agenda = await db
    .select({
      funcionarioId: schema.funcionarioRegimeAgenda.funcionarioId,
      aPartir: schema.funcionarioRegimeAgenda.aPartir,
      salarioAnterior: schema.funcionarioRegimeAgenda.salarioAnterior,
      salarioBase: schema.funcionarioRegimeAgenda.salarioBase,
      canceladoEm: schema.funcionarioRegimeAgenda.canceladoEm,
    })
    .from(schema.funcionarioRegimeAgenda)
    .where(inArray(schema.funcionarioRegimeAgenda.funcionarioId, ids));
  const hist = await historicoVinculo(ids, opts.hoje);
  const cpfs = [...new Set(funcs.map((f) => f.cpf).filter((c): c is string => !!c))];
  const aposDiaria = await inicioAposDiariaPorCpf(cpfs);

  /** Salário (mensal ou por hora) no dia, pela agenda: a última troca até o dia diz quanto
   *  passou a ser; sem ela, a 1ª troca DEPOIS do dia diz quanto era antes; sem nenhuma, o
   *  cadastro. (Cadastro mexido sem data — ex.: volta pra intermitente com a troca pra CLT
   *  aplicada — não pode dar hora de CLT a R$ 8.) */
  const salarioEm = (funcId: string, dia: string): number => {
    const ate = agenda
      .filter((a) => a.funcionarioId === funcId && !a.canceladoEm && a.aPartir <= dia && a.salarioBase != null)
      .sort((a, b) => b.aPartir.localeCompare(a.aPartir))[0];
    if (ate) return Number(ate.salarioBase);
    const depois = agenda
      .filter((a) => a.funcionarioId === funcId && !a.canceladoEm && a.aPartir > dia && a.salarioAnterior != null)
      .sort((a, b) => a.aPartir.localeCompare(b.aPartir))[0];
    return Number(depois ? depois.salarioAnterior : fDe.get(funcId)?.salario ?? 0);
  };

  // Uma linha por CPF e feriado: fica o cadastro com mais batidas no dia.
  const porCpfDia = new Map<string, (typeof achados)[number]>();
  for (const a of achados) {
    const cpf = fDe.get(a.funcionario_id)?.cpf;
    if (!cpf) continue;
    const k = `${cpf}|${a.dia}`;
    const atual = porCpfDia.get(k);
    if (!atual || a.batidas > atual.batidas) porCpfDia.set(k, a);
  }

  // Minutos do dia (pareados como na folha), feriado a feriado.
  const porDia = new Map<string, string[]>();
  for (const k of porCpfDia.keys()) {
    const [cpf, dia] = k.split('|');
    porDia.set(dia, [...(porDia.get(dia) ?? []), cpf]);
  }
  const minutos = new Map<string, number>();
  for (const [dia, lista] of porDia) {
    const horas = await horasDoMesPorCpf(lista, dia, dia);
    for (const [cpf, ds] of horas) minutos.set(`${cpf}|${dia}`, ds.filter((d) => d.dia === dia).reduce((s, d) => s + d.min, 0));
  }

  let novas = 0;
  let atualizadas = 0;
  for (const [k, a] of porCpfDia) {
    const [cpf, dia] = k.split('|');
    const min = Math.round(minutos.get(k) ?? 0);
    if (min <= 0) continue;
    const apos = aposDiaria.get(cpf);
    if (apos && dia < apos) continue; // ainda era diarista
    const h = hist.get(a.funcionario_id);
    const regime = h ? regimeEm(h, dia) : null;
    if (!regime || !REGIMES.has(regime)) continue;
    const salario = salarioEm(a.funcionario_id, dia);
    const valorHora = regime === 'clt_mensal' ? r2(salario / 220) : r2(salario);
    const r = linhas<{ novo: boolean }>(
      await db.execute(sql`
        INSERT INTO feriado_trabalhado (funcionario_id, filial_id, feriado, nome, minutos, regime, valor_hora, prazo)
        VALUES (${a.funcionario_id}::uuid, ${a.filial_id}::uuid, ${dia}::date, ${nomeDoFeriado.get(dia) ?? 'Feriado'},
                ${min}, ${regime}, ${valorHora}, ${addDias(dia, FERIADO_PRAZO_DIAS)}::date)
        ON CONFLICT (funcionario_id, feriado) DO UPDATE
           SET minutos = excluded.minutos, regime = excluded.regime, valor_hora = excluded.valor_hora,
               atualizado_em = now()
         WHERE feriado_trabalhado.status = 'pendente'
           AND (feriado_trabalhado.minutos, feriado_trabalhado.regime, feriado_trabalhado.valor_hora)
               IS DISTINCT FROM (excluded.minutos, excluded.regime, excluded.valor_hora)
        RETURNING (xmax = 0) AS novo
      `),
    );
    if (r[0]?.novo) novas++;
    else if (r.length) atualizadas++;
  }
  return { novas, atualizadas };
}

export interface FeriadoLinha {
  id: string;
  funcionarioId: string;
  nome: string;
  ativo: boolean;
  feriado: string;
  feriadoNome: string;
  minutos: number;
  regime: string;
  valorHora: number;
  prazo: string;
  status: 'pendente' | 'folga' | 'cancelado';
  folgaDia: string | null;
  observacao: string | null;
  /** A folga marcada continua na escala? (null = sem folga marcada) */
  folgaNaEscala: boolean | null;
  /** O que a folha paga, se continuar pendente. */
  valor: number;
  pagaEm: string;
}

/** Linhas da casa, as pendentes primeiro, por prazo. */
export async function listarFeriadosDaCasa(filialId: string, desde?: string): Promise<FeriadoLinha[]> {
  const rows = linhas<{
    id: string; funcionario_id: string; nome: string; ativo: boolean; feriado: string; feriado_nome: string;
    minutos: number; regime: string; valor_hora: string; prazo: string; status: FeriadoLinha['status'];
    folga_dia: string | null; observacao: string | null; na_escala: boolean | null;
  }>(
    await db.execute(sql`
      SELECT t.id, t.funcionario_id, f.nome, (f.ativo AND f.data_desligamento IS NULL) AS ativo,
             t.feriado::text AS feriado, t.nome AS feriado_nome, t.minutos, t.regime, t.valor_hora::text AS valor_hora,
             t.prazo::text AS prazo, t.status, t.folga_dia::text AS folga_dia, t.observacao,
             CASE WHEN t.folga_dia IS NULL THEN NULL
                  ELSE COALESCE((SELECT e.folga FROM rh_escala_dia e WHERE e.funcionario_id = t.funcionario_id AND e.dia = t.folga_dia), false)
             END AS na_escala
        FROM feriado_trabalhado t
        JOIN funcionario f ON f.id = t.funcionario_id
       WHERE t.filial_id = ${filialId}::uuid
         ${desde ? sql`AND t.feriado >= ${desde}::date` : sql``}
       ORDER BY (t.status = 'pendente') DESC, t.prazo, f.nome
    `),
  );
  return rows.map((r) => {
    const base = { regime: r.regime, minutos: Number(r.minutos), valorHora: Number(r.valor_hora), feriado: r.feriado, prazo: r.prazo };
    return {
      id: r.id,
      funcionarioId: r.funcionario_id,
      nome: r.nome,
      ativo: !!r.ativo,
      feriado: r.feriado,
      feriadoNome: r.feriado_nome,
      minutos: base.minutos,
      regime: r.regime,
      valorHora: base.valorHora,
      prazo: r.prazo,
      status: r.status,
      folgaDia: r.folga_dia,
      observacao: r.observacao,
      folgaNaEscala: r.na_escala,
      valor: valorDoFeriado(base),
      pagaEm: competenciaDoPagamento(base),
    };
  });
}

async function linhaPorId(id: string) {
  const [l] = await db.select().from(schema.feriadoTrabalhado).where(eq(schema.feriadoTrabalhado.id, id)).limit(1);
  return l ?? null;
}

/**
 * Marca a folga do feriado: o dia vira folga na escala da casa. Só CLT
 * mensal, só depois do feriado e até o prazo, só em dia que era de trabalho
 * (folga que já existia não compensa nada) e sem ponto batido nesse dia.
 */
export async function marcarFolgaDoFeriado(
  id: string,
  dia: string,
  usuarioId: string,
): Promise<{ ok: true } | { ok: false; erro: string }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dia)) return { ok: false, erro: 'Data inválida.' };
  const l = await linhaPorId(id);
  if (!l) return { ok: false, erro: 'Linha não encontrada.' };
  if (l.regime !== 'clt_mensal') return { ok: false, erro: 'Intermitente não tem folga fixa: o feriado sai em dobro na folha.' };
  if (l.status === 'cancelado') return { ok: false, erro: 'Linha cancelada.' };
  if (dia <= l.feriado) return { ok: false, erro: 'A folga tem que ser depois do feriado.' };
  if (dia > l.prazo) return { ok: false, erro: `Passou do prazo (${brData(l.prazo)}): esse feriado sai em dobro na folha.` };

  const [esc] = await db
    .select({ folga: schema.rhEscalaDia.folga })
    .from(schema.rhEscalaDia)
    .where(and(eq(schema.rhEscalaDia.funcionarioId, l.funcionarioId), eq(schema.rhEscalaDia.dia, dia)))
    .limit(1);
  if (esc?.folga && l.folgaDia !== dia) {
    return { ok: false, erro: `${brData(dia)} já é folga na escala: escolha um dia de trabalho.` };
  }
  const ponto = linhas<{ n: number }>(
    await db.execute(sql`
      SELECT count(*)::int AS n FROM ponto_batida
       WHERE funcionario_id = ${l.funcionarioId}::uuid AND dia_operacional = ${dia}::date AND excluida_em IS NULL
    `),
  );
  if ((ponto[0]?.n ?? 0) > 0) return { ok: false, erro: `Tem ponto batido em ${brData(dia)}: não foi folga.` };

  await db.transaction(async (tx) => {
    // Folga anterior desta linha volta a ser dia de trabalho.
    if (l.folgaDia && l.folgaDia !== dia) {
      await tx
        .update(schema.rhEscalaDia)
        .set({ folga: false, atualizadoEm: new Date(), atualizadoPor: usuarioId })
        .where(and(eq(schema.rhEscalaDia.funcionarioId, l.funcionarioId), eq(schema.rhEscalaDia.dia, l.folgaDia)));
    }
    await tx
      .insert(schema.rhEscalaDia)
      .values({ funcionarioId: l.funcionarioId, dia, filialId: l.filialId, folga: true, vago: false, atualizadoPor: usuarioId })
      .onConflictDoUpdate({
        target: [schema.rhEscalaDia.funcionarioId, schema.rhEscalaDia.dia],
        set: { folga: true, vago: false, atualizadoEm: new Date(), atualizadoPor: usuarioId },
      });
    await tx
      .update(schema.feriadoTrabalhado)
      .set({ status: 'folga', folgaDia: dia, atualizadoEm: new Date(), atualizadoPor: usuarioId })
      .where(eq(schema.feriadoTrabalhado.id, id));
  });
  return { ok: true };
}

/** Tira a folga marcada: o dia volta a ser de trabalho e a linha volta a pendente. */
export async function desmarcarFolgaDoFeriado(id: string, usuarioId: string): Promise<{ ok: true } | { ok: false; erro: string }> {
  const l = await linhaPorId(id);
  if (!l) return { ok: false, erro: 'Linha não encontrada.' };
  if (l.status !== 'folga' || !l.folgaDia) return { ok: false, erro: 'Essa linha não tem folga marcada.' };
  const folgaDia = l.folgaDia;
  await db.transaction(async (tx) => {
    await tx
      .update(schema.rhEscalaDia)
      .set({ folga: false, atualizadoEm: new Date(), atualizadoPor: usuarioId })
      .where(and(eq(schema.rhEscalaDia.funcionarioId, l.funcionarioId), eq(schema.rhEscalaDia.dia, folgaDia)));
    await tx
      .update(schema.feriadoTrabalhado)
      .set({ status: 'pendente', folgaDia: null, atualizadoEm: new Date(), atualizadoPor: usuarioId })
      .where(eq(schema.feriadoTrabalhado.id, id));
  });
  return { ok: true };
}

/** Cancela (não trabalhou de fato, ponto errado) ou reabre uma linha. */
export async function cancelarFeriado(id: string, cancelar: boolean, motivo: string | null, usuarioId: string) {
  const l = await linhaPorId(id);
  if (!l) return { ok: false as const, erro: 'Linha não encontrada.' };
  if (cancelar && l.status === 'folga') return { ok: false as const, erro: 'Tire a folga antes de cancelar.' };
  await db
    .update(schema.feriadoTrabalhado)
    .set({
      status: cancelar ? 'cancelado' : 'pendente',
      observacao: cancelar ? motivo || l.observacao : l.observacao,
      atualizadoEm: new Date(),
      atualizadoPor: usuarioId,
    })
    .where(eq(schema.feriadoTrabalhado.id, id));
  return { ok: true as const };
}

export interface FeriadoAPagar {
  feriado: string;
  nome: string;
  minutos: number;
  regime: string;
  valor: number;
}

/** Feriados pendentes que a folha da competência paga, por CPF (somando os cadastros do CPF). */
export async function feriadosAPagarPorCpf(cpfs: string[], comp: string): Promise<Map<string, FeriadoAPagar[]>> {
  const saida = new Map<string, FeriadoAPagar[]>();
  if (cpfs.length === 0 || comp < FERIADO_PAGA_DESDE) return saida;
  const rows = await db
    .select({
      cpf: schema.funcionario.cpf,
      feriado: schema.feriadoTrabalhado.feriado,
      nome: schema.feriadoTrabalhado.nome,
      minutos: schema.feriadoTrabalhado.minutos,
      regime: schema.feriadoTrabalhado.regime,
      valorHora: schema.feriadoTrabalhado.valorHora,
      prazo: schema.feriadoTrabalhado.prazo,
    })
    .from(schema.feriadoTrabalhado)
    .innerJoin(schema.funcionario, eq(schema.funcionario.id, schema.feriadoTrabalhado.funcionarioId))
    .where(and(inArray(schema.funcionario.cpf, cpfs), eq(schema.feriadoTrabalhado.status, 'pendente')));
  for (const r of rows) {
    if (!r.cpf) continue;
    const base = { regime: r.regime, minutos: r.minutos, valorHora: Number(r.valorHora), feriado: r.feriado, prazo: r.prazo };
    if (competenciaDoPagamento(base) !== comp) continue;
    const lista = saida.get(r.cpf) ?? [];
    if (lista.some((x) => x.feriado === r.feriado)) continue;
    lista.push({ feriado: r.feriado, nome: r.nome, minutos: r.minutos, regime: r.regime, valor: valorDoFeriado(base) });
    saida.set(r.cpf, lista);
  }
  for (const l of saida.values()) l.sort((a, b) => a.feriado.localeCompare(b.feriado));
  return saida;
}

export interface FeriadoVencendo {
  nome: string;
  feriado: string;
  feriadoNome: string;
  prazo: string;
  /** Negativo = venceu (vai pra folha em dobro). */
  diasRestantes: number;
}

/** CLT ativo com feriado sem folga e prazo em até FERIADO_AVISO_DIAS dias (ou vencido no mês ainda não pago). */
export async function feriadosVencendoDaCasa(filialId: string, hoje: string): Promise<FeriadoVencendo[]> {
  const limite = addDias(hoje, FERIADO_AVISO_DIAS);
  const rows = linhas<{ nome: string; feriado: string; feriado_nome: string; prazo: string }>(
    await db.execute(sql`
      SELECT f.nome, t.feriado::text AS feriado, t.nome AS feriado_nome, t.prazo::text AS prazo
        FROM feriado_trabalhado t
        JOIN funcionario f ON f.id = t.funcionario_id
       WHERE t.filial_id = ${filialId}::uuid
         AND t.status = 'pendente'
         AND t.regime = 'clt_mensal'
         AND f.ativo AND f.data_desligamento IS NULL
         AND t.prazo <= ${limite}::date
         AND t.prazo >= date_trunc('month', ${hoje}::date)
       ORDER BY t.prazo, f.nome
    `),
  );
  return rows.map((r) => ({ nome: r.nome, feriado: r.feriado, feriadoNome: r.feriado_nome, prazo: r.prazo, diasRestantes: diasEntre(hoje, r.prazo) }));
}
