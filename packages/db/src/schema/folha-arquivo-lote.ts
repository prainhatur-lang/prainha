// Registro do ARQUIVO de folha do Inter (dono 30/11/2026: "preciso estruturar
// isso para evitar pagamentos errados"). Até então gerar o arquivo não deixava
// rastro, e quem estava nele podia receber Pix também. Quem está num lote GERADO
// ou ENVIADO não recebe Pix; o lote sai desse estado quando o dono descarta ou
// quando o débito do extrato é validado (PAGO).

import { pgTable, uuid, varchar, timestamp, text, integer, numeric, date, jsonb, index } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export interface ItemLoteFolha {
  contaId: string;
  nome: string;
  valor: number;
}

export const folhaArquivoLote = pgTable(
  'folha_arquivo_lote',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    /** Empresa que paga (E.B. ou Prainha Turismo). */
    filialId: uuid('filial_id').notNull(),
    empresa: varchar('empresa', { length: 20 }).notNull(),
    /** 'decimo' por enquanto. */
    tipo: varchar('tipo', { length: 20 }).notNull().default('decimo'),
    ano: integer('ano').notNull(),
    parcela: integer('parcela').notNull(),
    dataDebito: date('data_debito'),
    itens: jsonb('itens').$type<ItemLoteFolha[]>().notNull(),
    total: numeric('total', { precision: 14, scale: 2 }).notNull(),
    /** GERADO | ENVIADO | DESCARTADO | PAGO */
    status: varchar('status', { length: 20 }).notNull().default('GERADO'),
    observacao: text('observacao'),
    usuarioId: uuid('usuario_id'),
    usuarioEmail: text('usuario_email'),
    criadoEm: timestamp('criado_em', { withTimezone: true }).notNull().defaultNow(),
    atualizadoEm: timestamp('atualizado_em', { withTimezone: true }).notNull().defaultNow(),
    atualizadoPor: text('atualizado_por'),
  },
  (t) => ({
    idx: index('idx_folha_arquivo_lote').on(t.filialId, t.ano, t.parcela, t.status),
  }),
);

/** Conta que a pessoa recebe EM MÃOS: não vai em Pix nem em arquivo. A baixa é na tela da conta, com o caixa de onde saiu. */
export const pagamentoEmMaos = pgTable('pagamento_em_maos', {
  contaPagarId: uuid('conta_pagar_id').primaryKey(),
  filialId: uuid('filial_id').notNull(),
  usuarioId: uuid('usuario_id'),
  usuarioEmail: text('usuario_email'),
  criadoEm: timestamp('criado_em', { withTimezone: true }).notNull().defaultNow(),
});
