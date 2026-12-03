// Recebimento lançado à mão no orçamento de evento (dinheiro em espécie etc.).
// Uso: pnpm --filter @concilia/db migrate:orcamento-recebimento

import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
loadEnv({ path: resolve(process.cwd(), '../../.env') });
import postgres from 'postgres';

const url = process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL nao definida');
const sql = postgres(url, { prepare: false, ssl: 'require' });

async function main() {
  await sql`
    CREATE TABLE IF NOT EXISTS orcamento_recebimento (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      filial_id uuid NOT NULL REFERENCES filial(id) ON DELETE CASCADE,
      orcamento_id uuid NOT NULL,
      forma varchar(20) NOT NULL DEFAULT 'dinheiro',
      valor numeric(12,2) NOT NULL,
      recebido_em date NOT NULL,
      com_quem varchar(120),
      observacao text,
      criado_por varchar(160),
      criado_em timestamptz NOT NULL DEFAULT now(),
      excluido_em timestamptz,
      excluido_por varchar(160),
      excluido_motivo text
    )`;
  await sql`CREATE INDEX IF NOT EXISTS orcamento_recebimento_orcamento_idx ON orcamento_recebimento (orcamento_id)`;
  await sql`ALTER TABLE orcamento_recebimento ENABLE ROW LEVEL SECURITY`;
  await sql.end();
  console.log('orcamento_recebimento OK');
}

main().catch(async (e) => {
  console.error(e);
  await sql.end();
  process.exit(1);
});
