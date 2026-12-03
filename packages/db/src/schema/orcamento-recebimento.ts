// Recebimento lançado à mão no orçamento de evento (dono 03/12/2026: "estamos
// fazendo um evento e a moça pagou 3000 em dinheiro, como ajustar no sistema?").
// A entrada por Pix e o link de cartão dão baixa sozinhos; dinheiro em espécie
// (ou Pix/transferência feitos fora do link) não tinham onde entrar e o evento
// ficava com o valor cheio em "Falta receber".
//
// Não se apaga: lançou errado, marca excluído com quem, quando e por quê.

import { pgTable, uuid, text, timestamp, varchar, numeric, date, index } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { filial } from './tenant';

export const orcamentoRecebimento = pgTable(
  'orcamento_recebimento',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    filialId: uuid('filial_id')
      .notNull()
      .references(() => filial.id, { onDelete: 'cascade' }),
    /** Sem FK, como o link de pagamento: orçamento excluído não apaga o registro. */
    orcamentoId: uuid('orcamento_id').notNull(),
    /** dinheiro | pix | transferencia */
    forma: varchar('forma', { length: 20 }).notNull().default('dinheiro'),
    valor: numeric('valor', { precision: 12, scale: 2 }).notNull(),
    /** Dia em que o cliente pagou (BRT). */
    recebidoEm: date('recebido_em').notNull(),
    /** Com quem / onde ficou o dinheiro (gaveta do caixa, cofre, nome). */
    comQuem: varchar('com_quem', { length: 120 }),
    observacao: text('observacao'),
    criadoPor: varchar('criado_por', { length: 160 }),
    criadoEm: timestamp('criado_em', { withTimezone: true }).notNull().defaultNow(),
    excluidoEm: timestamp('excluido_em', { withTimezone: true }),
    excluidoPor: varchar('excluido_por', { length: 160 }),
    excluidoMotivo: text('excluido_motivo'),
  },
  (t) => [index('orcamento_recebimento_orcamento_idx').on(t.orcamentoId)],
);
