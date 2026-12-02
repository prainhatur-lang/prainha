// Evento POR ADESÃO (02/12/2026): cada convidado se inscreve pelo link do
// evento (CPF + celular), paga o seu Pix e fica validado.
//  - orcamento_evento: colunas adesao_* (liga o modo, links, WhatsApp da responsável).
//  - orcamento_inscricao: 1 linha por CPF por evento.
// Idempotente. Roda: pnpm --filter @concilia/db migrate:orcamento-adesao
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
loadEnv({ path: resolve(process.cwd(), '../../.env') });
import postgres from 'postgres';

const url = process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL nao definida');
const sql = postgres(url, { prepare: false });

async function main() {
  await sql.unsafe(`
    ALTER TABLE orcamento_evento
      ADD COLUMN IF NOT EXISTS adesao boolean NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS adesao_titulo varchar(200),
      ADD COLUMN IF NOT EXISTS adesao_valor numeric(12,2),
      ADD COLUMN IF NOT EXISTS adesao_token text,
      ADD COLUMN IF NOT EXISTS adesao_painel_token text,
      ADD COLUMN IF NOT EXISTS adesao_whatsapp varchar(20),
      ADD COLUMN IF NOT EXISTS adesao_limite integer,
      ADD COLUMN IF NOT EXISTS adesao_encerrada boolean NOT NULL DEFAULT false
  `);
  await sql.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS orcamento_evento_adesao_token_unique ON orcamento_evento (adesao_token)`);
  await sql.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS orcamento_evento_adesao_painel_token_unique ON orcamento_evento (adesao_painel_token)`);

  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS orcamento_inscricao (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      orcamento_id uuid NOT NULL REFERENCES orcamento_evento(id) ON DELETE CASCADE,
      filial_id uuid NOT NULL REFERENCES filial(id) ON DELETE CASCADE,
      cpf varchar(11) NOT NULL,
      nome varchar(200) NOT NULL,
      telefone varchar(20) NOT NULL,
      valor numeric(12,2) NOT NULL,
      status varchar(20) NOT NULL DEFAULT 'inscrito',
      token varchar(64) NOT NULL UNIQUE,
      pagamento_id varchar(50),
      pagamento_qrcode text,
      pagamento_qrcode_img text,
      pagamento_gerado_em timestamptz,
      pago_em timestamptz,
      nome_fonte varchar(12),
      ip varchar(64),
      criado_em timestamptz NOT NULL DEFAULT now(),
      atualizado_em timestamptz NOT NULL DEFAULT now()
    )
  `);
  await sql.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS orcamento_inscricao_orc_cpf_uq ON orcamento_inscricao (orcamento_id, cpf)`);
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS orcamento_inscricao_orc_idx ON orcamento_inscricao (orcamento_id, criado_em)`);
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS orcamento_inscricao_pagamento_idx ON orcamento_inscricao (pagamento_id)`);
  await sql.unsafe(`ALTER TABLE orcamento_inscricao ENABLE ROW LEVEL SECURITY`);

  const [r] = await sql`SELECT count(*)::int AS n, (SELECT relrowsecurity FROM pg_class WHERE relname = 'orcamento_inscricao') AS rls FROM orcamento_inscricao`;
  console.log('orcamento_inscricao ok — linhas:', r.n, '· RLS:', r.rls);
  await sql.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
