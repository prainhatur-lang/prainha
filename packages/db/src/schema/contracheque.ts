// Contracheque pelo WhatsApp (dono 09/12/2026: "vamos emitir também os
// contra-cheques pelo WhatsApp de todos, das horas registradas, de acordo com a
// legislação. Só os registrados CLT, intermitente e 12 por 36").
//
// Uma linha por pessoa por competência (e casa). `calculo` é a FOTO do recibo
// (CLT art. 464) no momento da geração: rubricas, proventos, descontos, base do
// INSS, FGTS, líquido e o espelho das horas do ponto — o link público mostra a
// foto, não recalcula. Gerar de novo atualiza a foto enquanto a pessoa não deu
// ciência; depois da ciência, a foto fica como foi assinada.
//
// status do envio: GERADO (link pronto, nada mandado) → ENVIADO (Meta aceitou)
// → ENTREGUE → LIDA | ERRO | WAME (mandado pelo wa.me, à mão).

import { pgTable, uuid, varchar, timestamp, text, jsonb, index, uniqueIndex } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { filial } from './tenant';
import { funcionario } from './rh';

export const contrachequeEnvio = pgTable(
  'contracheque_envio',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    filialId: uuid('filial_id').notNull().references(() => filial.id, { onDelete: 'cascade' }),
    funcionarioId: uuid('funcionario_id').notNull().references(() => funcionario.id, { onDelete: 'cascade' }),
    /** AAAA-MM */
    competencia: varchar('competencia', { length: 7 }).notNull(),
    token: varchar('token', { length: 64 }).notNull().unique(),
    /** clt | intermitente | 12x36 */
    tipo: varchar('tipo', { length: 20 }).notNull(),
    calculo: jsonb('calculo').notNull(),
    telefone: varchar('telefone', { length: 11 }),
    status: varchar('status', { length: 12 }).notNull().default('GERADO'),
    modo: varchar('modo', { length: 12 }),
    wamid: varchar('wamid', { length: 128 }),
    erro: text('erro'),
    geradoEm: timestamp('gerado_em', { withTimezone: true }).notNull().defaultNow(),
    geradoPor: uuid('gerado_por'),
    enviadoEm: timestamp('enviado_em', { withTimezone: true }),
    enviadoPor: uuid('enviado_por'),
    entregueEm: timestamp('entregue_em', { withTimezone: true }),
    lidoEm: timestamp('lido_em', { withTimezone: true }),
    abertoEm: timestamp('aberto_em', { withTimezone: true }),
    cienciaEm: timestamp('ciencia_em', { withTimezone: true }),
    cienciaIp: varchar('ciencia_ip', { length: 80 }),
    cienciaAparelho: text('ciencia_aparelho'),
    textoCiencia: text('texto_ciencia'),
    atualizadoEm: timestamp('atualizado_em', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    porPessoaMes: uniqueIndex('uq_contracheque_envio_pessoa_mes').on(t.filialId, t.funcionarioId, t.competencia),
    porWamid: index('idx_contracheque_envio_wamid').on(t.wamid),
  }),
);
