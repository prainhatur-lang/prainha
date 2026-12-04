// Ponto fora da escala (dono, 02/12/2026): "quando tiver escala, ele tem que
// cumprir a escala. Para ele chegar antes ou depois, ele pode chegar, bate o
// ponto, mas o gerente tem que receber uma informação para poder liberar ou
// não. Então ele fica pendente."
//
// Regra (só a 1ª batida do dia operacional, e só se for ENTRADA nesta casa):
//   - sem escala nenhuma (nem linha em rh_escala_dia, nem hora de entrada) → livre;
//   - dia de FOLGA na escala (já com as trocas de turno) → pendência 'folga';
//   - entrada mais de 10 min antes da hora da escala → pendência 'cedo';
//   - entrada mais de 10 min depois → pendência 'atraso' (só avisa).
// Hora flexível, "liberar cedo hoje" (pontoCedoLiberadoDia) e dia trabalhado por
// troca de turno (a hora é a do colega) não conferem a hora.
//
// A batida é SEMPRE gravada (o tablet não barra mais). O que muda é a conta da
// folha enquanto o gerente não libera — batidasPelaEscala():
//   - folga pendente/recusada → o dia não conta;
//   - cedo pendente/recusado  → conta a partir da hora da escala;
//   - atraso                  → conta da chegada (nada muda).
// O gerente da casa recebe no WhatsApp (botões Liberar/Recusar) e pelo link
// público /op/ponto-liberar/<token>; no /rh/ponto também dá pra decidir.
import { randomBytes } from 'node:crypto';
import { db, schema } from '@concilia/db';
import { and, asc, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
import type { Batida } from './calcular-ponto';
import { PONTO_VIRADA_HORA, horaMinutoBr } from './dia-operacional';

/** Primeiro dia em que a regra vale (antes disso o ponto segue como era). */
export const PONTO_ESCALA_DESDE = '2026-12-02';
/** Mesma folga do tablet (PONTO_TOLERANCIA_CEDO_MIN) e do celular. */
export const TOLERANCIA_ESCALA_MIN = 10;

export type MotivoEscala = 'cedo' | 'atraso' | 'folga';
export type StatusPendencia = 'pendente' | 'liberado' | 'recusado' | 'troca';
export type OrigemPendencia = 'vendas_local' | 'celular';

const BASE_URL = 'https://app.prainhabar.com';
export function linkLiberarPonto(token: string): string {
  return `${BASE_URL}/op/ponto-liberar/${token}`;
}

/** Minutos desde 00:00 do dia operacional — madrugada (antes das 05:00) é +24h. */
function minutosNoDiaOp(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  const t = h * 60 + m;
  return h < PONTO_VIRADA_HORA ? t + 1440 : t;
}

/** Instante da hora da escala no dia operacional (09:00 de `dia`; 01:00 = madrugada seguinte). */
export function instanteDaEscala(dia: string, hhmm: string): Date {
  const base = new Date(`${dia}T${hhmm}:00-03:00`);
  return Number(hhmm.slice(0, 2)) < PONTO_VIRADA_HORA ? new Date(base.getTime() + 86400000) : base;
}

export function fmtMinutos(n: number): string {
  if (n < 60) return `${n} min`;
  const h = Math.floor(n / 60);
  const m = n % 60;
  return m ? `${h}h${String(m).padStart(2, '0')}` : `${h}h`;
}

// ---------------------------------------------------------------------------
// Escala efetiva
// ---------------------------------------------------------------------------

export interface DiaEscala {
  /** true folga · false trabalha · null sem escala salva no dia */
  folga: boolean | null;
  /** trabalha no dia por troca de turno (no lugar de um colega) */
  porTroca: boolean;
}

/**
 * Escala de cada pessoa nos dias [inicio, fim]: rh_escala_dia (dia "vago" de
 * quem saiu não conta) com as trocas de turno por cima — aguardando o colega
 * ou confirmadas (recusada não conta).
 */
export async function escalasEfetivas(
  ids: string[],
  inicio: string,
  fim: string,
): Promise<Map<string, Map<string, DiaEscala>>> {
  const out = new Map<string, Map<string, DiaEscala>>();
  if (!ids.length) return out;
  const marca = (fid: string, dia: string, d: DiaEscala) => {
    if (!ids.includes(fid) || dia < inicio || dia > fim) return;
    const m = out.get(fid) ?? new Map<string, DiaEscala>();
    m.set(dia, d);
    out.set(fid, m);
  };
  const linhas = await db
    .select({
      funcionarioId: schema.rhEscalaDia.funcionarioId,
      dia: schema.rhEscalaDia.dia,
      folga: schema.rhEscalaDia.folga,
      vago: schema.rhEscalaDia.vago,
    })
    .from(schema.rhEscalaDia)
    .where(
      and(
        inArray(schema.rhEscalaDia.funcionarioId, ids),
        gte(schema.rhEscalaDia.dia, inicio),
        lte(schema.rhEscalaDia.dia, fim),
      ),
    );
  for (const l of linhas) {
    if (l.vago) continue;
    marca(l.funcionarioId, String(l.dia), { folga: l.folga, porTroca: false });
  }
  const lista = sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `);
  const trocas = (await db.execute(sql`
    SELECT solicitante_id::text AS s, colega_id::text AS c,
           dia_trabalha::text AS t, dia_devolve::text AS d
      FROM rh_troca_folga
     WHERE status IN ('aguardando', 'confirmada')
       AND (solicitante_id IN (${lista}) OR colega_id IN (${lista}))
       AND ((dia_trabalha BETWEEN ${inicio}::date AND ${fim}::date) OR (dia_devolve BETWEEN ${inicio}::date AND ${fim}::date))
     ORDER BY criada_em`)) as unknown as Array<{ s: string; c: string; t: string; d: string }>;
  for (const r of trocas) {
    marca(r.s, r.t, { folga: false, porTroca: true });
    marca(r.s, r.d, { folga: true, porTroca: false });
    marca(r.c, r.t, { folga: true, porTroca: false });
    marca(r.c, r.d, { folga: false, porTroca: true });
  }
  return out;
}

export interface ForaDaEscala {
  motivo: MotivoEscala;
  horaEscala: string | null;
  minutos: number | null;
}

/** Confere a 1ª entrada do dia com a escala. null = dentro da escala (ou sem escala). */
export function avaliarEntrada(
  dia: string,
  quando: Date,
  esc: DiaEscala | undefined,
  hora: string | null,
): ForaDaEscala | null {
  if (dia < PONTO_ESCALA_DESDE) return null;
  if (esc?.folga === true) return { motivo: 'folga', horaEscala: null, minutos: null };
  if (esc?.porTroca || !hora || !/^\d{2}:\d{2}$/.test(hora)) return null;
  const diff = minutosNoDiaOp(horaMinutoBr(quando)) - minutosNoDiaOp(hora);
  if (diff < -TOLERANCIA_ESCALA_MIN) return { motivo: 'cedo', horaEscala: hora, minutos: -diff };
  if (diff > TOLERANCIA_ESCALA_MIN) return { motivo: 'atraso', horaEscala: hora, minutos: diff };
  return null;
}

/** Hora que vale pra conferir no dia (null = flexível, liberado cedo no dia ou sem hora). */
function horaQueConfere(
  f: { pontoHoraEntrada: string | null; pontoHoraFlexivel: boolean; pontoCedoLiberadoDia: string | null },
  dia: string,
): string | null {
  if (f.pontoHoraFlexivel) return null;
  if (String(f.pontoCedoLiberadoDia ?? '') === dia) return null;
  return f.pontoHoraEntrada && /^\d{2}:\d{2}$/.test(f.pontoHoraEntrada) ? f.pontoHoraEntrada : null;
}

// ---------------------------------------------------------------------------
// Registro da pendência
// ---------------------------------------------------------------------------

/**
 * Depois de gravar batidas: confere a 1ª entrada de cada (pessoa, dia) e cria a
 * pendência quando está fora da escala (uma por pessoa/casa/dia; repetir não
 * duplica). Avisa o gerente no WhatsApp. Devolve as pendências novas.
 */
export async function registrarPendenciasEscala(
  filialId: string,
  chaves: Array<{ funcionarioId: string; dia: string }>,
  origem: OrigemPendencia,
  opts?: { avisar?: boolean },
): Promise<Array<{ id: string } & ForaDaEscala>> {
  const vistos = new Set<string>();
  const unicas = chaves.filter((c) => {
    const k = `${c.funcionarioId}|${c.dia}`;
    if (vistos.has(k) || c.dia < PONTO_ESCALA_DESDE) return false;
    vistos.add(k);
    return true;
  });
  if (!unicas.length) return [];

  const ids = [...new Set(unicas.map((c) => c.funcionarioId))];
  const dias = unicas.map((c) => c.dia).sort();
  const [ini, fim] = [dias[0], dias[dias.length - 1]];

  const jaTem = await db
    .select({ funcionarioId: schema.pontoPendenciaEscala.funcionarioId, dia: schema.pontoPendenciaEscala.dia })
    .from(schema.pontoPendenciaEscala)
    .where(
      and(
        eq(schema.pontoPendenciaEscala.filialId, filialId),
        inArray(schema.pontoPendenciaEscala.funcionarioId, ids),
        gte(schema.pontoPendenciaEscala.dia, ini),
        lte(schema.pontoPendenciaEscala.dia, fim),
      ),
    );
  const existe = new Set(jaTem.map((p) => `${p.funcionarioId}|${p.dia}`));
  const faltam = unicas.filter((c) => !existe.has(`${c.funcionarioId}|${c.dia}`));
  if (!faltam.length) return [];

  const pessoas = await db
    .select({
      id: schema.funcionario.id,
      pontoHoraEntrada: schema.funcionario.pontoHoraEntrada,
      pontoHoraFlexivel: schema.funcionario.pontoHoraFlexivel,
      pontoCedoLiberadoDia: schema.funcionario.pontoCedoLiberadoDia,
    })
    .from(schema.funcionario)
    .where(inArray(schema.funcionario.id, ids));
  const porId = new Map(pessoas.map((p) => [p.id, p]));
  const escalas = await escalasEfetivas(ids, ini, fim);

  const novas: Array<{ id: string } & ForaDaEscala> = [];
  for (const { funcionarioId, dia } of faltam) {
    const f = porId.get(funcionarioId);
    if (!f) continue;
    // 1ª batida do dia em QUALQUER casa: quem passou por outra casa antes
    // (mesmo dia, várias casas) não é conferido de novo aqui.
    const [primeira] = await db
      .select({
        id: schema.pontoBatida.id,
        filialId: schema.pontoBatida.filialId,
        quando: schema.pontoBatida.quando,
        tipo: schema.pontoBatida.tipo,
      })
      .from(schema.pontoBatida)
      .where(
        and(
          eq(schema.pontoBatida.funcionarioId, funcionarioId),
          eq(schema.pontoBatida.diaOperacional, dia),
          isNull(schema.pontoBatida.excluidaEm),
        ),
      )
      .orderBy(asc(schema.pontoBatida.quando))
      .limit(1);
    if (!primeira || primeira.filialId !== filialId || primeira.tipo !== 'entrada') continue;

    const esc = escalas.get(funcionarioId)?.get(dia);
    const hora = horaQueConfere(
      { ...f, pontoCedoLiberadoDia: f.pontoCedoLiberadoDia ? String(f.pontoCedoLiberadoDia) : null },
      dia,
    );
    // Sem escala salva no dia e sem hora → livre.
    if (esc == null && !hora) continue;
    const fora = avaliarEntrada(dia, primeira.quando, esc, hora);
    if (!fora) continue;

    const [linha] = await db
      .insert(schema.pontoPendenciaEscala)
      .values({
        filialId,
        funcionarioId,
        dia,
        batidaId: primeira.id,
        quando: primeira.quando,
        motivo: fora.motivo,
        horaEscala: fora.horaEscala,
        minutos: fora.minutos,
        origem,
        token: randomBytes(16).toString('hex'),
      })
      .onConflictDoNothing()
      .returning({ id: schema.pontoPendenciaEscala.id });
    if (linha) novas.push({ id: linha.id, ...fora });
  }

  if (opts?.avisar !== false) await avisarPendencias(novas.map((n) => n.id));
  return novas;
}

/** Avisa o gerente de cada pendência nova (erro de um não para os outros). */
export async function avisarPendencias(ids: string[]): Promise<void> {
  for (const id of ids) {
    await notificarPendencia(id).catch((err) =>
      console.error('[ponto-escala] aviso ao gerente falhou', id, err instanceof Error ? err.message : err),
    );
  }
}

// ---------------------------------------------------------------------------
// Leitura
// ---------------------------------------------------------------------------

export interface PendenciaVista {
  id: string;
  token: string;
  filialId: string;
  casa: string;
  organizacaoId: string;
  funcionarioId: string;
  nome: string;
  dia: string;
  /** HH:MM (BRT) da entrada */
  hora: string;
  motivo: MotivoEscala;
  horaEscala: string | null;
  minutos: number | null;
  origem: string;
  status: StatusPendencia;
  decididoNome: string | null;
  decididoVia: string | null;
  /** DD/MM HH:MM (BRT) */
  decididoEm: string | null;
  notificadoEm: string | null;
  notificacaoErro: string | null;
}

function vista(r: Record<string, unknown>): PendenciaVista {
  return {
    id: String(r.id),
    token: String(r.token),
    filialId: String(r.filial_id),
    casa: String(r.casa ?? ''),
    organizacaoId: String(r.organizacao_id),
    funcionarioId: String(r.funcionario_id),
    nome: String(r.nome ?? '?'),
    dia: String(r.dia),
    hora: String(r.hora),
    motivo: r.motivo as MotivoEscala,
    horaEscala: r.hora_escala ? String(r.hora_escala) : null,
    minutos: r.minutos == null ? null : Number(r.minutos),
    origem: String(r.origem),
    status: r.status as StatusPendencia,
    decididoNome: r.decidido_nome ? String(r.decidido_nome) : null,
    decididoVia: r.decidido_via ? String(r.decidido_via) : null,
    decididoEm: r.decidido_em ? String(r.decidido_em) : null,
    notificadoEm: r.notificado_em ? String(r.notificado_em) : null,
    notificacaoErro: r.notificacao_erro ? String(r.notificacao_erro) : null,
  };
}

const SELECT_VISTA = sql`
  SELECT p.id::text AS id, p.token, p.filial_id::text AS filial_id, fl.nome AS casa,
         fl.organizacao_id::text AS organizacao_id, p.funcionario_id::text AS funcionario_id,
         fu.nome, p.dia::text AS dia,
         to_char(p.quando AT TIME ZONE 'America/Sao_Paulo', 'HH24:MI') AS hora,
         p.motivo, p.hora_escala, p.minutos, p.origem, p.status, p.decidido_nome, p.decidido_via,
         to_char(p.decidido_em AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI') AS decidido_em,
         to_char(p.notificado_em AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI') AS notificado_em,
         p.notificacao_erro
    FROM ponto_pendencia_escala p
    JOIN filial fl ON fl.id = p.filial_id
    JOIN funcionario fu ON fu.id = p.funcionario_id`;

export async function lerPendencia(ref: { token: string } | { id: string }): Promise<PendenciaVista | null> {
  const onde =
    'token' in ref
      ? /^[0-9a-f]{32}$/.test(ref.token)
        ? sql`p.token = ${ref.token}`
        : null
      : /^[0-9a-f-]{36}$/i.test(ref.id)
        ? sql`p.id = ${ref.id}::uuid`
        : null;
  if (!onde) return null;
  const rows = (await db.execute(sql`${SELECT_VISTA} WHERE ${onde} LIMIT 1`)) as unknown as Array<Record<string, unknown>>;
  return rows[0] ? vista(rows[0]) : null;
}

/** Pendências das casas desde `desde` (as pendentes primeiro). */
export async function pendenciasDasCasas(filialIds: string[], desde: string): Promise<PendenciaVista[]> {
  if (!filialIds.length) return [];
  const lista = sql.join(filialIds.map((i) => sql`${i}::uuid`), sql`, `);
  const rows = (await db.execute(sql`${SELECT_VISTA}
     WHERE p.filial_id IN (${lista}) AND p.dia >= ${desde}::date
     ORDER BY (p.status = 'pendente') DESC, p.dia DESC, p.quando DESC
     LIMIT 300`)) as unknown as Array<Record<string, unknown>>;
  return rows.map(vista);
}

export interface PendenciaConta {
  motivo: MotivoEscala;
  status: StatusPendencia;
  horaEscala: string | null;
}

/** Pendências por `${funcionarioId}|${filialId}|${dia}` — pra conta da folha/banco. */
export async function pendenciasEscalaPorChave(
  funcIds: string[],
  inicio: string,
  fim: string,
): Promise<Map<string, PendenciaConta>> {
  const out = new Map<string, PendenciaConta>();
  if (!funcIds.length || fim < PONTO_ESCALA_DESDE) return out;
  const rows = await db
    .select({
      funcionarioId: schema.pontoPendenciaEscala.funcionarioId,
      filialId: schema.pontoPendenciaEscala.filialId,
      dia: schema.pontoPendenciaEscala.dia,
      motivo: schema.pontoPendenciaEscala.motivo,
      status: schema.pontoPendenciaEscala.status,
      horaEscala: schema.pontoPendenciaEscala.horaEscala,
    })
    .from(schema.pontoPendenciaEscala)
    .where(
      and(
        inArray(schema.pontoPendenciaEscala.funcionarioId, funcIds),
        gte(schema.pontoPendenciaEscala.dia, inicio),
        lte(schema.pontoPendenciaEscala.dia, fim),
      ),
    );
  for (const r of rows) {
    out.set(`${r.funcionarioId}|${r.filialId}|${r.dia}`, {
      motivo: r.motivo as MotivoEscala,
      status: r.status as StatusPendencia,
      horaEscala: r.horaEscala,
    });
  }
  return out;
}

/** Pendências de uma casa por `${funcionarioId}|${dia}` (projeção da folha semanal). */
export async function pendenciasEscalaDaCasa(
  filialId: string,
  inicio: string,
  fim: string,
): Promise<Map<string, PendenciaConta>> {
  const out = new Map<string, PendenciaConta>();
  if (fim < PONTO_ESCALA_DESDE) return out;
  const rows = await db
    .select({
      funcionarioId: schema.pontoPendenciaEscala.funcionarioId,
      dia: schema.pontoPendenciaEscala.dia,
      motivo: schema.pontoPendenciaEscala.motivo,
      status: schema.pontoPendenciaEscala.status,
      horaEscala: schema.pontoPendenciaEscala.horaEscala,
    })
    .from(schema.pontoPendenciaEscala)
    .where(
      and(
        eq(schema.pontoPendenciaEscala.filialId, filialId),
        gte(schema.pontoPendenciaEscala.dia, inicio),
        lte(schema.pontoPendenciaEscala.dia, fim),
      ),
    );
  for (const r of rows) {
    out.set(`${r.funcionarioId}|${r.dia}`, {
      motivo: r.motivo as MotivoEscala,
      status: r.status as StatusPendencia,
      horaEscala: r.horaEscala,
    });
  }
  return out;
}

/**
 * Batidas que contam pra folha/banco enquanto o gerente não libera:
 * folga pendente/recusada → nenhuma; cedo pendente/recusado → o que veio antes
 * da hora da escala passa a valer a partir dela; atraso, liberado e troca → igual.
 */
export function batidasPelaEscala(dia: string, lista: Batida[], pend: PendenciaConta | undefined): Batida[] {
  if (!pend || (pend.status !== 'pendente' && pend.status !== 'recusado')) return lista;
  if (pend.motivo === 'folga') return [];
  if (pend.motivo === 'cedo' && pend.horaEscala && /^\d{2}:\d{2}$/.test(pend.horaEscala)) {
    const ini = instanteDaEscala(dia, pend.horaEscala);
    return lista.map((b) => (b.quando.getTime() < ini.getTime() ? { ...b, quando: ini } : b));
  }
  return lista;
}

// ---------------------------------------------------------------------------
// Decisão
// ---------------------------------------------------------------------------

export type ResultadoDecisao =
  | { ok: true; pend: PendenciaVista; mudou: boolean }
  | { ok: false; erro: string; pend?: PendenciaVista };

/**
 * Libera ou recusa. Pode mudar de ideia (liberado ↔ recusado); a troca de
 * turno já resolveu sozinha e não se mexe. Recalcula a folha do dia.
 */
export async function decidirPendencia(
  ref: { token: string } | { id: string },
  decisao: 'liberado' | 'recusado',
  quem: { nome?: string | null; por?: string | null; telefone?: string | null; via: 'whatsapp' | 'link' | 'painel' },
): Promise<ResultadoDecisao> {
  const pend = await lerPendencia(ref);
  if (!pend) return { ok: false, erro: 'Pendência não encontrada.' };
  if (pend.status === 'troca') return { ok: false, erro: 'Já resolvido pela troca de turno.', pend };
  if (pend.status === decisao) return { ok: true, pend, mudou: false };
  await db
    .update(schema.pontoPendenciaEscala)
    .set({
      status: decisao,
      decididoNome: quem.nome?.slice(0, 120) || null,
      decididoPor: quem.por ?? null,
      decididoTelefone: quem.telefone?.slice(0, 20) || null,
      decididoEm: new Date(),
      decididoVia: quem.via,
    })
    .where(eq(schema.pontoPendenciaEscala.id, pend.id));
  const { projetarPontoEmFolhaHoras } = await import('./projetar-horas');
  await projetarPontoEmFolhaHoras(pend.filialId, pend.dia, pend.dia).catch((err) =>
    console.error('[ponto-escala] projeção após decisão falhou', err),
  );
  const nova = await lerPendencia({ id: pend.id });
  return { ok: true, pend: nova ?? pend, mudou: true };
}

/**
 * Troca de turno chegou da loja: a pendência de quem passou a trabalhar no dia
 * (ou que folgou por ela) sai sozinha — status 'troca'.
 */
export async function resolverPendenciasPorTroca(
  filialId: string,
  pares: Array<{ funcionarioId: string; dia: string }>,
): Promise<number> {
  let n = 0;
  const dias = new Set<string>();
  for (const p of pares) {
    if (p.dia < PONTO_ESCALA_DESDE) continue;
    const r = await db
      .update(schema.pontoPendenciaEscala)
      .set({ status: 'troca', decididoVia: 'troca', decididoEm: new Date() })
      .where(
        and(
          eq(schema.pontoPendenciaEscala.funcionarioId, p.funcionarioId),
          eq(schema.pontoPendenciaEscala.dia, p.dia),
          eq(schema.pontoPendenciaEscala.status, 'pendente'),
        ),
      )
      .returning({ id: schema.pontoPendenciaEscala.id });
    if (r.length) {
      n += r.length;
      dias.add(p.dia);
    }
  }
  const { projetarPontoEmFolhaHoras } = await import('./projetar-horas');
  for (const d of dias) {
    await projetarPontoEmFolhaHoras(filialId, d, d).catch(() => {});
  }
  return n;
}

/**
 * O colega RECUSOU a troca: a pendência que tinha saído por ela volta a ficar
 * pendente (a pessoa trabalhou num dia que não era dela) e o gerente é avisado.
 */
export async function reabrirPendenciasDaTroca(
  filialId: string,
  pares: Array<{ funcionarioId: string; dia: string }>,
): Promise<number> {
  const ids: string[] = [];
  const dias = new Set<string>();
  for (const p of pares) {
    if (p.dia < PONTO_ESCALA_DESDE) continue;
    const r = await db
      .update(schema.pontoPendenciaEscala)
      .set({ status: 'pendente', decididoVia: null, decididoEm: null, notificadoEm: null, notificacaoErro: null })
      .where(
        and(
          eq(schema.pontoPendenciaEscala.funcionarioId, p.funcionarioId),
          eq(schema.pontoPendenciaEscala.dia, p.dia),
          eq(schema.pontoPendenciaEscala.status, 'troca'),
          eq(schema.pontoPendenciaEscala.decididoVia, 'troca'),
        ),
      )
      .returning({ id: schema.pontoPendenciaEscala.id });
    for (const x of r) ids.push(x.id);
    if (r.length) dias.add(p.dia);
  }
  const { projetarPontoEmFolhaHoras } = await import('./projetar-horas');
  for (const d of dias) {
    await projetarPontoEmFolhaHoras(filialId, d, d).catch(() => {});
  }
  await avisarPendencias(ids);
  return ids.length;
}

// ---------------------------------------------------------------------------
// Aviso ao gerente (WhatsApp)
// ---------------------------------------------------------------------------

function ddmm(dia: string): string {
  return `${dia.slice(8, 10)}/${dia.slice(5, 7)}`;
}

function primeiroNome(nome: string, n = 2): string {
  return nome.trim().split(/\s+/).slice(0, n).join(' ');
}

export function textoDetalhe(p: Pick<PendenciaVista, 'motivo' | 'hora' | 'horaEscala' | 'minutos'>): string {
  if (p.motivo === 'folga') return `bateu entrada às ${p.hora} num dia de FOLGA na escala`;
  const quanto = fmtMinutos(p.minutos ?? 0);
  return p.motivo === 'cedo'
    ? `bateu entrada às ${p.hora}, ${quanto} ANTES da escala (${p.horaEscala})`
    : `bateu entrada às ${p.hora}, ${quanto} DEPOIS da escala (${p.horaEscala})`;
}

export function textoEfeito(p: Pick<PendenciaVista, 'motivo' | 'horaEscala'>): string {
  if (p.motivo === 'folga') return 'Liberar: o dia conta. Recusar: as horas desse dia não contam.';
  if (p.motivo === 'cedo') return `Liberar: conta desde a chegada. Recusar: conta só a partir das ${p.horaEscala}.`;
  return 'As horas contam da chegada. Liberar = atraso aceito; recusar = atraso sem justificativa.';
}

export function textoBotoesPonto(p: PendenciaVista): string {
  return [
    `⚠️ *Ponto fora da escala* · ${p.casa}`,
    '',
    `*${p.nome}* ${textoDetalhe(p)} (dia ${ddmm(p.dia)}).`,
    '',
    textoEfeito(p),
    '',
    `Ou pelo link: ${linkLiberarPonto(p.token)}`,
  ].join('\n');
}

export function botoesPonto(token: string): Array<{ id: string; titulo: string }> {
  return [
    { id: `ponto_lib:${token}`, titulo: '✅ Liberar' },
    { id: `ponto_rec:${token}`, titulo: '❌ Recusar' },
  ];
}

/** Quem libera o ponto da casa: destinos_ponto; sem lista salva, quem recebe o relatório da casa. */
export async function gerentesDoPonto(
  organizacaoId: string,
  filialId: string,
): Promise<Array<{ nome: string; telefone: string }>> {
  const { destinosDaOrganizacao } = await import('@/lib/relatorio-casa-envio');
  const { chaveTelefone } = await import('@/lib/relatorio-diario-envio');
  const [cfg] = await db
    .select({ destinos: schema.relatorioDiarioConfig.destinosPonto })
    .from(schema.relatorioDiarioConfig)
    .where(eq(schema.relatorioDiarioConfig.organizacaoId, organizacaoId))
    .limit(1);
  const base = cfg?.destinos
    ? cfg.destinos.filter((d) => d.ativo && d.filialIds.includes(filialId))
    : // quem está marcado como "só faturamento" (ponto: false) não recebe o aviso
      (await destinosDaOrganizacao(organizacaoId)).filter((d) => d.filialIds.includes(filialId) && d.ponto !== false);
  const vistos = new Set<string>();
  const out: Array<{ nome: string; telefone: string }> = [];
  for (const d of base) {
    const k = chaveTelefone(d.telefone);
    if (!d.telefone || vistos.has(k)) continue;
    vistos.add(k);
    out.push({ nome: d.nome, telefone: d.telefone });
  }
  return out;
}

/** Manda a pendência pros gerentes da casa (botões se a janela está aberta; senão o modelo). */
export async function notificarPendencia(id: string): Promise<void> {
  const p = await lerPendencia({ id });
  if (!p || p.status !== 'pendente') return;
  const { janelaAberta, enviarModelo, registrar } = await import('@/lib/relatorio-diario-envio');
  const { enviarBotoes } = await import('@/lib/atendimento/zap');
  const gerentes = await gerentesDoPonto(p.organizacaoId, p.filialId);
  const erros: string[] = [];
  let algum = false;
  if (!gerentes.length) erros.push('ninguém cadastrado pra liberar o ponto desta casa');

  for (const g of gerentes) {
    let r: { waMessageId: string | null; erro?: string; phoneNumberId?: string } = { waMessageId: null };
    let canal: 'texto' | 'modelo' = 'modelo';
    const phoneId = await janelaAberta(p.organizacaoId, g.telefone);
    if (phoneId) {
      r = { ...(await enviarBotoes(phoneId, g.telefone, textoBotoesPonto(p), botoesPonto(p.token))), phoneNumberId: phoneId };
      canal = 'texto';
    }
    if (!r.waMessageId) {
      const resumo =
        `⚠️ PONTO FORA DA ESCALA: ${p.nome} (${p.casa}, ${ddmm(p.dia)}) ${textoDetalhe(p)}. ` +
        `${textoEfeito(p)} Liberar ou recusar: ${linkLiberarPonto(p.token)}`;
      const rotulo = `ponto pendente · ${primeiroNome(p.nome)} (${p.casa})`;
      r = await enviarModelo(g.telefone, p.dia, resumo, rotulo, `ponto:${p.token}`);
      canal = 'modelo';
    }
    await registrar({
      organizacaoId: p.organizacaoId,
      dia: p.dia,
      telefone: g.telefone,
      // 'ponto', não 'modelo'/'texto': esses dois são o relatório do dia, e o
      // cron das 07:00 pulava o faturamento de quem tinha recebido aviso de ponto
      canal: 'ponto',
      origem: 'cron',
      ok: !!r.waMessageId,
      erro: r.erro ?? null,
      waMessageId: r.waMessageId,
      phoneNumberId: r.phoneNumberId ?? null,
    }).catch(() => {});
    if (r.waMessageId) algum = true;
    else erros.push(`${g.nome}: ${r.erro ?? 'sem retorno'}`);
  }

  await db
    .update(schema.pontoPendenciaEscala)
    .set({
      notificadoEm: algum ? new Date() : null,
      notificacaoErro: erros.length ? erros.join(' · ').slice(0, 500) : null,
    })
    .where(eq(schema.pontoPendenciaEscala.id, p.id));
}

// ---------------------------------------------------------------------------
// Resposta do gerente pelo WhatsApp
// ---------------------------------------------------------------------------

const RE_PAYLOAD_PONTO = /^ponto(_lib|_rec)?:([0-9a-f]{32})$/;

function textoStatus(p: PendenciaVista): string {
  const quem = p.decididoNome ? ` por ${p.decididoNome}` : '';
  if (p.status === 'liberado') return `✅ O ponto de *${p.nome}* (${ddmm(p.dia)}) já foi LIBERADO${quem}.`;
  if (p.status === 'recusado') return `❌ O ponto de *${p.nome}* (${ddmm(p.dia)}) já foi RECUSADO${quem}.`;
  if (p.status === 'troca') return `🔁 O ponto de *${p.nome}* (${ddmm(p.dia)}) foi resolvido pela troca de turno.`;
  return textoBotoesPonto(p);
}

/**
 * Toque do gerente no aviso do ponto fora da escala:
 *   ponto:<token>      → botão do modelo (janela fechada): manda os botões Liberar/Recusar
 *   ponto_lib:<token>  → libera
 *   ponto_rec:<token>  → recusa
 * Devolve a resposta pra rodar no after() do webhook, ou null se não é do ponto.
 * Quem tem o token é quem recebeu o aviso (o mesmo vale pro link).
 */
export async function tratarPontoWhatsapp(msg: {
  from?: string;
  payload?: string;
  phoneNumberId?: string;
  nomePerfil?: string | null;
}): Promise<(() => Promise<void>) | null> {
  const m = RE_PAYLOAD_PONTO.exec(String(msg.payload ?? '').trim());
  if (!m || !msg.from || !msg.phoneNumberId) return null;
  const acao = m[1];
  const token = m[2];
  const from = msg.from;
  const phoneId = msg.phoneNumberId;

  return async () => {
    const { enviarTexto, enviarBotoes } = await import('@/lib/atendimento/zap');
    const p = await lerPendencia({ token });
    if (!p) {
      await enviarTexto(phoneId, from, 'Não achei esse ponto pendente (pode ter sido apagado).').catch(() => {});
      return;
    }
    if (!acao) {
      if (p.status === 'pendente') await enviarBotoes(phoneId, from, textoBotoesPonto(p), botoesPonto(p.token)).catch(() => {});
      else await enviarTexto(phoneId, from, textoStatus(p)).catch(() => {});
      return;
    }
    // nome de quem decidiu: o gerente cadastrado com esse telefone; senão o perfil do WhatsApp
    const { chaveTelefone } = await import('@/lib/relatorio-diario-envio');
    const gerentes = await gerentesDoPonto(p.organizacaoId, p.filialId).catch(() => []);
    const g = gerentes.find((x) => chaveTelefone(x.telefone) === chaveTelefone(from));
    const nome = g?.nome ?? msg.nomePerfil ?? null;
    const decisao = acao === '_lib' ? 'liberado' : 'recusado';
    const r = await decidirPendencia({ token }, decisao, { nome, telefone: from, via: 'whatsapp' });
    let texto: string;
    if (!r.ok) texto = r.pend ? textoStatus(r.pend) : `Não deu: ${r.erro}`;
    else if (decisao === 'liberado')
      texto = `✅ Ponto de *${r.pend.nome}* (${ddmm(r.pend.dia)}) LIBERADO.${r.pend.motivo === 'cedo' ? ' Conta desde a chegada.' : r.pend.motivo === 'folga' ? ' O dia conta.' : ''}`;
    else
      texto = `❌ Ponto de *${r.pend.nome}* (${ddmm(r.pend.dia)}) RECUSADO.${r.pend.motivo === 'cedo' ? ` Conta só a partir das ${r.pend.horaEscala}.` : r.pend.motivo === 'folga' ? ' As horas desse dia não contam.' : ''}`;
    if (r.ok) texto += `\nMudou de ideia? ${linkLiberarPonto(r.pend.token)}`;
    await enviarTexto(phoneId, from, texto).catch(() => {});
  };
}
