// Evento POR ADESÃO (dono, 02/12/2026): o orçamento vira um link do evento;
// cada convidado entra com CPF + celular, a casa identifica (cadastro → SPC),
// ele paga o Pix do valor por pessoa e fica validado. A casa e a responsável
// pelo evento acompanham quem pagou e quem só se inscreveu — e o WhatsApp da
// responsável recebe a lista a cada inscrição e a cada pagamento.
//
// Uso SERVIDOR. As rotas públicas ficam em /api/orcamento/adesao/[token].

import { randomBytes } from 'node:crypto';
import { db, schema } from '@concilia/db';
import { and, asc, eq, gte, isNotNull, isNull, sql } from 'drizzle-orm';
import { queryPayment } from '@/lib/pagamento-online';
import { primeiroNome } from '@/lib/identificar-cpf';
import { baseUrlApp } from '@/lib/pix-comprovante-whatsapp';
import {
  atualizacaoReservaConfigurada,
  enviarAtualizacaoReserva,
  enviarTextoWhatsApp,
} from '@/lib/whatsapp-otp';

export type Orcamento = typeof schema.orcamentoEvento.$inferSelect;
export type Inscricao = typeof schema.orcamentoInscricao.$inferSelect;

export const novoTokenAdesao = () => randomBytes(24).toString('hex');

/** Valor que cada pessoa paga: o da adesão; sem ele, o valor por pessoa do orçamento. */
export function valorAdesao(o: Pick<Orcamento, 'adesaoValor' | 'valorPessoa'>): number | null {
  const v = o.adesaoValor != null ? Number(o.adesaoValor) : o.valorPessoa != null ? Number(o.valorPessoa) : NaN;
  return Number.isFinite(v) && v >= 1 ? v : null;
}

/** Nome do evento mostrado ao público. */
export function tituloAdesao(o: Pick<Orcamento, 'adesaoTitulo' | 'clienteNome'>): string {
  return (o.adesaoTitulo ?? '').trim() || `Evento ${o.clienteNome}`;
}

export const linkInscricao = (token: string, base = baseUrlApp()) => `${base}/orcamento/adesao/${token}`;
export const linkPainel = (token: string, base = baseUrlApp()) => `${base}/orcamento/painel/${token}`;
export const linkPortaria = (token: string, base = baseUrlApp()) => `${base}/orcamento/portaria/${token}`;

export interface LinhaAdesao {
  id: string;
  nome: string;
  telefone: string;
  valor: number;
  status: string;
  criadoEm: string;
  pagoEm: string | null;
}

export interface ResumoAdesao {
  pagos: number;
  aguardando: number;
  totalPago: number;
  linhas: LinhaAdesao[];
}

/** Lista do evento: pagos primeiro (ordem em que pagaram), depois quem falta pagar. */
export async function resumoAdesao(orcamentoId: string): Promise<ResumoAdesao> {
  const rows = await db
    .select()
    .from(schema.orcamentoInscricao)
    .where(eq(schema.orcamentoInscricao.orcamentoId, orcamentoId))
    .orderBy(asc(schema.orcamentoInscricao.criadoEm));
  const linhas: LinhaAdesao[] = rows
    .filter((r) => r.status === 'pago' || r.status === 'inscrito')
    .map((r) => ({
      id: r.id,
      nome: r.nome,
      telefone: r.telefone,
      valor: Number(r.valor),
      status: r.status,
      criadoEm: r.criadoEm.toISOString(),
      pagoEm: r.pagoEm ? r.pagoEm.toISOString() : null,
    }))
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === 'pago' ? -1 : 1;
      return (a.pagoEm ?? a.criadoEm).localeCompare(b.pagoEm ?? b.criadoEm);
    });
  const pagos = linhas.filter((l) => l.status === 'pago');
  return {
    pagos: pagos.length,
    aguardando: linhas.length - pagos.length,
    totalPago: pagos.reduce((s, l) => s + l.valor, 0),
    linhas,
  };
}

/** Nome curto pra lista do WhatsApp: primeiro + último nome. */
function nomeCurto(nome: string): string {
  const p = nome.trim().split(/\s+/);
  return p.length <= 2 ? p.join(' ') : `${p[0]} ${p[p.length - 1]}`;
}

/** Avisa o WhatsApp da responsável: quem acabou de entrar/pagar + a lista com
 *  ✅ em quem pagou. Vai pelo template de atualização (entrega fora da janela
 *  de 24h; a variável não aceita quebra de linha, então a lista vai corrida);
 *  sem template, texto livre. Best-effort: nunca derruba inscrição nem baixa. */
export async function avisarResponsavel(
  orcamentoId: string,
  evento: 'inscreveu' | 'pagou',
  nome: string,
): Promise<void> {
  try {
    const [o] = await db
      .select()
      .from(schema.orcamentoEvento)
      .where(eq(schema.orcamentoEvento.id, orcamentoId))
      .limit(1);
    if (!o || !o.adesaoWhatsapp) return;
    const r = await resumoAdesao(o.id);
    const titulo = tituloAdesao(o);
    const painel = o.adesaoPainelToken ? linkPainel(o.adesaoPainelToken) : null;
    const cabeca = evento === 'pagou' ? `✅ ${nomeCurto(nome)} PAGOU` : `📝 ${nomeCurto(nome)} se inscreveu (ainda não pagou)`;
    const placar = `Pagos: ${r.pagos} · Aguardando pagamento: ${r.aguardando}`;
    const itens = r.linhas.map((l) => `${l.status === 'pago' ? '✅' : '⏳'} ${nomeCurto(l.nome)}`);

    if (atualizacaoReservaConfigurada()) {
      // Uma linha só, e curta o bastante pro limite da variável do template.
      let lista = '';
      let usados = 0;
      for (const it of itens) {
        if ((lista + it).length > 600) break;
        lista += (lista ? ' · ' : '') + it;
        usados++;
      }
      if (usados < itens.length) lista += ` · e mais ${itens.length - usados}`;
      const mensagem = `${cabeca} em "${titulo}". ${placar}. Lista: ${lista}.${painel ? ` Painel: ${painel}` : ''}`;
      const ok = await enviarAtualizacaoReserva(
        o.adesaoWhatsapp,
        { nome: primeiroNome(o.clienteNome) ?? 'tudo bem', mensagem },
        o.filialId,
      );
      if (ok) return;
    }
    const texto = [
      `🎟️ *${titulo}*`,
      cabeca,
      '',
      placar,
      '',
      ...itens.slice(0, 80),
      ...(itens.length > 80 ? [`… e mais ${itens.length - 80}`] : []),
      ...(painel ? ['', `Acompanhe: ${painel}`] : []),
    ].join('\n');
    await enviarTextoWhatsApp(`55${o.adesaoWhatsapp}`, texto);
  } catch (e) {
    console.error('[adesao] aviso da responsável:', (e as Error)?.message);
  }
}

/** Pix confirmado → inscrição paga (validada no evento). Idempotente: só a
 *  primeira chamada muda a linha e dispara o aviso. */
export async function marcarInscricaoPaga(inscricaoId: string): Promise<boolean> {
  const [r] = await db
    .update(schema.orcamentoInscricao)
    .set({ status: 'pago', pagoEm: sql`now()`, atualizadoEm: sql`now()` })
    .where(and(eq(schema.orcamentoInscricao.id, inscricaoId), eq(schema.orcamentoInscricao.status, 'inscrito')))
    .returning({ orcamentoId: schema.orcamentoInscricao.orcamentoId, nome: schema.orcamentoInscricao.nome });
  if (!r) return false;
  await avisarResponsavel(r.orcamentoId, 'pagou', r.nome);
  return true;
}

/** Reconsulta o Pix de UMA inscrição no provedor e baixa se pagou. Devolve o status atual. */
export async function conferirInscricao(
  i: Pick<Inscricao, 'id' | 'status' | 'pagamentoId' | 'filialId'>,
): Promise<string> {
  if (i.status !== 'inscrito' || !i.pagamentoId) return i.status;
  try {
    const p = await queryPayment(i.pagamentoId, i.filialId);
    if (p.status === 'pago') {
      await marcarInscricaoPaga(i.id);
      return 'pago';
    }
  } catch (e) {
    console.error('[adesao] consulta do Pix:', (e as Error)?.message);
  }
  return i.status;
}

/** Rede de segurança do painel: reconfere os Pix ainda abertos (gerados nos
 *  últimos 2 dias) — cobre quem pagou e fechou a página, e banco sem webhook. */
export async function reconciliarInscricoes(orcamentoId: string): Promise<void> {
  const abertas = await db
    .select({
      id: schema.orcamentoInscricao.id,
      status: schema.orcamentoInscricao.status,
      pagamentoId: schema.orcamentoInscricao.pagamentoId,
      filialId: schema.orcamentoInscricao.filialId,
    })
    .from(schema.orcamentoInscricao)
    .where(and(
      eq(schema.orcamentoInscricao.orcamentoId, orcamentoId),
      eq(schema.orcamentoInscricao.status, 'inscrito'),
      isNotNull(schema.orcamentoInscricao.pagamentoId),
      gte(schema.orcamentoInscricao.pagamentoGeradoEm, sql`now() - interval '2 days'`),
    ))
    .limit(25);
  await Promise.all(abertas.map((i) => conferirInscricao(i)));
}

/** Webhook do adquirente: o paymentId é de uma inscrição? Se for, trata e devolve true. */
export async function processarInscricaoPorPagamento(paymentId: string): Promise<boolean> {
  const [i] = await db
    .select({
      id: schema.orcamentoInscricao.id,
      status: schema.orcamentoInscricao.status,
      pagamentoId: schema.orcamentoInscricao.pagamentoId,
      filialId: schema.orcamentoInscricao.filialId,
    })
    .from(schema.orcamentoInscricao)
    .where(eq(schema.orcamentoInscricao.pagamentoId, paymentId))
    .limit(1);
  if (!i) return false;
  if (i.status === 'inscrito') {
    await conferirInscricao(i);
  } else if (i.status === 'pago') {
    // Estorno feito no banco/adquirente: a pessoa deixa de estar validada.
    try {
      const p = await queryPayment(paymentId, i.filialId);
      if (p.status === 'reembolsado') {
        await db
          .update(schema.orcamentoInscricao)
          .set({ status: 'reembolsado', atualizadoEm: sql`now()` })
          .where(eq(schema.orcamentoInscricao.id, i.id));
      }
    } catch {
      // best-effort
    }
  }
  return true;
}

// ── Portaria (11/12/2026) ─────────────────────────────────────────────────
// O caixa abre /orcamento/portaria/<token> e toca no nome de quem chega. A
// baixa é atômica (só grava se ainda não entrou): dois aparelhos ou dois
// toques não deixam a mesma inscrição entrar duas vezes.

export interface LinhaPortaria {
  id: string;
  nome: string;
  /** Final do celular (4 dígitos) pra separar nomes iguais. */
  telFinal: string;
  /** CPF mascarado (***.456.789-**) pra conferir com o documento. */
  cpfMascara: string;
  status: string;
  chegouEm: string | null;
  chegouObs: string | null;
}

const mascaraCpf = (c: string) => (c.length === 11 ? `***.${c.slice(3, 6)}.${c.slice(6, 9)}-**` : '');

export async function listaPortaria(orcamentoId: string): Promise<LinhaPortaria[]> {
  const rows = await db
    .select()
    .from(schema.orcamentoInscricao)
    .where(eq(schema.orcamentoInscricao.orcamentoId, orcamentoId))
    .orderBy(asc(schema.orcamentoInscricao.nome));
  return rows
    .filter((r) => r.status === 'pago' || r.status === 'inscrito')
    .map((r) => ({
      id: r.id,
      nome: r.nome,
      telFinal: r.telefone.slice(-4),
      cpfMascara: mascaraCpf(r.cpf),
      status: r.status,
      chegouEm: r.chegouEm ? r.chegouEm.toISOString() : null,
      chegouObs: r.chegouObs ?? null,
    }));
}

export type ResultadoEntrada =
  | { ok: true; chegouEm: string }
  | { ok: false; motivo: 'ja_entrou'; chegouEm: string | null }
  | { ok: false; motivo: 'nao_pagou' | 'nao_achei' };

/** Dá entrada. Quem não pagou pelo link só entra com obs (ex.: "pagou no caixa"). */
export async function darEntrada(
  orcamentoId: string,
  inscricaoId: string,
  obs: string | null,
): Promise<ResultadoEntrada> {
  const [i] = await db
    .select({ status: schema.orcamentoInscricao.status, chegouEm: schema.orcamentoInscricao.chegouEm })
    .from(schema.orcamentoInscricao)
    .where(and(eq(schema.orcamentoInscricao.id, inscricaoId), eq(schema.orcamentoInscricao.orcamentoId, orcamentoId)))
    .limit(1);
  if (!i || (i.status !== 'pago' && i.status !== 'inscrito')) return { ok: false, motivo: 'nao_achei' };
  if (i.status !== 'pago' && !obs) return { ok: false, motivo: 'nao_pagou' };
  const [r] = await db
    .update(schema.orcamentoInscricao)
    .set({ chegouEm: sql`now()`, chegouObs: obs ? obs.slice(0, 60) : null, atualizadoEm: sql`now()` })
    .where(and(
      eq(schema.orcamentoInscricao.id, inscricaoId),
      eq(schema.orcamentoInscricao.orcamentoId, orcamentoId),
      isNull(schema.orcamentoInscricao.chegouEm),
    ))
    .returning({ chegouEm: schema.orcamentoInscricao.chegouEm });
  if (!r?.chegouEm) {
    const [j] = await db
      .select({ chegouEm: schema.orcamentoInscricao.chegouEm })
      .from(schema.orcamentoInscricao)
      .where(eq(schema.orcamentoInscricao.id, inscricaoId))
      .limit(1);
    return { ok: false, motivo: 'ja_entrou', chegouEm: j?.chegouEm ? j.chegouEm.toISOString() : null };
  }
  return { ok: true, chegouEm: r.chegouEm.toISOString() };
}

/** Desfaz uma entrada marcada por engano. */
export async function desfazerEntrada(orcamentoId: string, inscricaoId: string): Promise<boolean> {
  const r = await db
    .update(schema.orcamentoInscricao)
    .set({ chegouEm: null, chegouObs: null, atualizadoEm: sql`now()` })
    .where(and(
      eq(schema.orcamentoInscricao.id, inscricaoId),
      eq(schema.orcamentoInscricao.orcamentoId, orcamentoId),
      isNotNull(schema.orcamentoInscricao.chegouEm),
    ))
    .returning({ id: schema.orcamentoInscricao.id });
  return r.length > 0;
}
