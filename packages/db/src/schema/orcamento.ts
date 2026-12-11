// Orçamentos de eventos/grupos (setor de reservas).
//
// A equipe monta o orçamento (data, pessoas, cardápio, taxas) e gera o
// documento pra imprimir/salvar em PDF e mandar pro cliente. O valor do menu
// é por pessoa; taxas de espaço/exclusividade são opcionais e somam no total.

import {
  pgTable,
  uuid,
  varchar,
  integer,
  serial,
  date,
  numeric,
  boolean,
  text,
  timestamp,
  jsonb,
  index,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { filial } from './tenant';

/** Um prato do cardápio do orçamento. */
export interface PratoOrcamento {
  nome: string;
  /** Descrição/acompanhamentos (ex: "com arroz de coco e pirão"). */
  descricao?: string;
  /** 'livre' = à vontade durante o evento; 'limitado' = quantidade definida. */
  regime: 'livre' | 'limitado';
  /** Quantidade quando limitado — texto livre (ex: "1 por pessoa", "6 travessas"). */
  qtd?: string;
  /** Seção do documento (Entradas/Principais/Sobremesa/Bebidas...). Ausente =
   *  lista única sem seções (orçamentos antigos continuam iguais). */
  secao?: 'entrada' | 'principal' | 'sobremesa' | 'bebida_sem_alcool' | 'bebida_com_alcool';
}

/** Resultado da conferência pós-evento: cobrado × consumido no PDV. */
export interface ConferenciaOrcamento {
  /** ids (uuid) das comandas (tabela pedido) somadas. */
  pedidoIds: string[];
  /** Soma do valor_total das comandas (consumo real a preço de cardápio). */
  consumido: number;
  /** Total do orçamento no momento da conferência (pessoas×valorPessoa+taxas). Null = a combinar. */
  cobrado: number | null;
  /** consumido / pessoas do orçamento. */
  mediaPessoa: number;
  /** (cobrado − consumido) / consumido × 100. Null quando cobrado é null. */
  desvioPct: number | null;
  conferidoEm: string; // ISO
  conferidoPor?: string | null;
}

export const orcamentoEvento = pgTable(
  'orcamento_evento',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    /** Nº sequencial pro cabeçalho do documento (ex: "Orçamento Nº 0012"). */
    numero: serial('numero'),
    filialId: uuid('filial_id')
      .notNull()
      .references(() => filial.id, { onDelete: 'cascade' }),
    /** Ambiente do evento dentro da filial (ex: "Terraço" no Prainha Bar,
     *  área somenteEventos da reservaConfig). Null = a casa/filial toda. */
    local: varchar('local', { length: 100 }),
    /** Nome do cliente/empresa que pediu o orçamento. */
    clienteNome: varchar('cliente_nome', { length: 200 }).notNull(),
    clienteTelefone: varchar('cliente_telefone', { length: 30 }),
    /** Data do evento (YYYY-MM-DD). */
    dataEvento: date('data_evento').notNull(),
    /** Hora de início no formato HH:MM. */
    hora: varchar('hora', { length: 5 }),
    pessoas: integer('pessoas').notNull().default(1),
    /** Valor do menu por pessoa (R$). Null = a combinar. */
    valorPessoa: numeric('valor_pessoa', { precision: 10, scale: 2 }),
    pratos: jsonb('pratos').$type<PratoOrcamento[]>().notNull().default(sql`'[]'::jsonb`),
    sobremesaIncluida: boolean('sobremesa_incluida').notNull().default(false),
    /** Qual sobremesa (ex: "cartola de banana com sorvete"). */
    sobremesaDescricao: text('sobremesa_descricao'),
    /** Aluguel do espaço (R$). Null = sem cobrança. */
    taxaEspaco: numeric('taxa_espaco', { precision: 10, scale: 2 }),
    /** Exclusividade do ambiente — fechado só pro grupo (R$). Null = sem. */
    taxaExclusividade: numeric('taxa_exclusividade', { precision: 10, scale: 2 }),
    /** Desconto no aluguel do espaço (espaço + exclusividade) pelo Cartão
     *  Prainha do cliente — calculado no servidor pelo telefone (R$). */
    descontoEspaco: numeric('desconto_espaco', { precision: 10, scale: 2 }),
    /** ex: "Cartão Prainha Gold · 7%" */
    descontoEspacoMotivo: varchar('desconto_espaco_motivo', { length: 120 }),
    observacoes: text('observacoes'),
    /** Condições comerciais impressas no documento (sinal, pagamento etc). */
    condicoes: text('condicoes'),
    /** Data limite de validade do orçamento (YYYY-MM-DD). */
    validoAte: date('valido_ate'),
    /** Valor da entrada (sinal) pra reservar a data (R$). Null = sem entrada. */
    entradaValor: numeric('entrada_valor', { precision: 10, scale: 2 }),
    /** Token do link público de aceite+pagamento (/orcamento/[token]). */
    aceiteToken: text('aceite_token').unique(),
    /** Quando o cliente aceitou o orçamento pelo link. */
    aceiteEm: timestamp('aceite_em', { withTimezone: true }),
    /** Nome digitado por quem aceitou. */
    aceiteNome: varchar('aceite_nome', { length: 200 }),
    /** IP de quem aceitou (evidência do aceite). */
    aceiteIp: varchar('aceite_ip', { length: 64 }),
    /** Pix da entrada via Cielo: null (não gerado) | aguardando | pago | reembolsado */
    pagamentoStatus: varchar('pagamento_status', { length: 20 }),
    /** PaymentId da Cielo, pra consultar/estornar. */
    pagamentoId: varchar('pagamento_id', { length: 50 }),
    /** Pix copia-e-cola. */
    pagamentoQrcode: text('pagamento_qrcode'),
    /** Imagem do QR em base64 (a Cielo já manda pronta). */
    pagamentoQrcodeImg: text('pagamento_qrcode_img'),
    /** Quando a entrada foi paga. */
    pagoEm: timestamp('pago_em', { withTimezone: true }),
    // ── Evento POR ADESÃO (02/12/2026): cada convidado se inscreve e paga o seu ──
    /** true = orçamento por adesão: link público de inscrição individual. */
    adesao: boolean('adesao').notNull().default(false),
    /** Nome do evento mostrado na página de inscrição. */
    adesaoTitulo: varchar('adesao_titulo', { length: 200 }),
    /** Valor que cada pessoa paga no Pix. Null = usa valorPessoa. */
    adesaoValor: numeric('adesao_valor', { precision: 12, scale: 2 }),
    /** Token do link público de inscrição (/orcamento/adesao/[token]). */
    adesaoToken: text('adesao_token').unique(),
    /** Token do painel da responsável pelo evento (/orcamento/painel/[token]). */
    adesaoPainelToken: text('adesao_painel_token').unique(),
    /** Token da portaria (/orcamento/portaria/[token]): o caixa marca quem chegou. */
    adesaoPortariaToken: text('adesao_portaria_token').unique(),
    /** WhatsApp da responsável: recebe a lista a cada inscrição e a cada pagamento. */
    adesaoWhatsapp: varchar('adesao_whatsapp', { length: 20 }),
    /** Máximo de pagantes. Null = sem limite. */
    adesaoLimite: integer('adesao_limite'),
    /** Inscrições encerradas pela casa (o link para de aceitar gente nova). */
    adesaoEncerrada: boolean('adesao_encerrada').notNull().default(false),
    /** Workflow: aberto | enviado | aceito | recusado */
    status: varchar('status', { length: 20 }).notNull().default('aberto'),
    /** Email de quem criou (auditoria leve). */
    /** Conferência pós-evento (cobrado × consumido no PDV). Null = não conferido. */
    conferencia: jsonb('conferencia').$type<ConferenciaOrcamento>(),
    criadoPor: varchar('criado_por', { length: 160 }),
    criadoEm: timestamp('criado_em', { withTimezone: true }).notNull().defaultNow(),
    atualizadoEm: timestamp('atualizado_em', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    filialDataIdx: index('orcamento_evento_filial_data_idx').on(t.filialId, t.dataEvento),
    filialCriadoIdx: index('orcamento_evento_filial_criado_idx').on(t.filialId, t.criadoEm),
  }),
);

/** Inscrição individual num evento por adesão: a pessoa informa CPF e celular
 *  no link do evento, a casa identifica (cadastro → SPC) e ela paga o Pix.
 *  Pagou = validada no evento. Uma linha por CPF por evento. */
export const orcamentoInscricao = pgTable(
  'orcamento_inscricao',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    orcamentoId: uuid('orcamento_id')
      .notNull()
      .references(() => orcamentoEvento.id, { onDelete: 'cascade' }),
    filialId: uuid('filial_id')
      .notNull()
      .references(() => filial.id, { onDelete: 'cascade' }),
    /** Só dígitos, com dígito verificador conferido. */
    cpf: varchar('cpf', { length: 11 }).notNull(),
    nome: varchar('nome', { length: 200 }).notNull(),
    /** Celular com DDD, só dígitos (sem 55). */
    telefone: varchar('telefone', { length: 20 }).notNull(),
    valor: numeric('valor', { precision: 12, scale: 2 }).notNull(),
    /** inscrito (ainda não pagou) | pago | reembolsado */
    status: varchar('status', { length: 20 }).notNull().default('inscrito'),
    /** Token da própria inscrição: a página acompanha o Pix por ele. */
    token: varchar('token', { length: 64 }).notNull().unique(),
    pagamentoId: varchar('pagamento_id', { length: 50 }),
    pagamentoQrcode: text('pagamento_qrcode'),
    pagamentoQrcodeImg: text('pagamento_qrcode_img'),
    pagamentoGeradoEm: timestamp('pagamento_gerado_em', { withTimezone: true }),
    pagoEm: timestamp('pago_em', { withTimezone: true }),
    /** De onde veio o nome: cadastro | spc | digitado */
    nomeFonte: varchar('nome_fonte', { length: 12 }),
    ip: varchar('ip', { length: 64 }),
    /** Quando a pessoa marcou "li e aceito" o cardápio e as condições do evento. */
    aceiteEm: timestamp('aceite_em', { withTimezone: true }),
    /** Portaria: quando a pessoa entrou no evento (o caixa tocou no nome). */
    chegouEm: timestamp('chegou_em', { withTimezone: true }),
    /** Portaria: observação da entrada (ex.: "pagou no caixa"). */
    chegouObs: varchar('chegou_obs', { length: 60 }),
    criadoEm: timestamp('criado_em', { withTimezone: true }).notNull().defaultNow(),
    atualizadoEm: timestamp('atualizado_em', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    orcCpfUq: uniqueIndex('orcamento_inscricao_orc_cpf_uq').on(t.orcamentoId, t.cpf),
    orcIdx: index('orcamento_inscricao_orc_idx').on(t.orcamentoId, t.criadoEm),
    pagamentoIdx: index('orcamento_inscricao_pagamento_idx').on(t.pagamentoId),
  }),
);
