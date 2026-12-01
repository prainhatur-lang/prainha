// Registro do arquivo de folha do Inter (folha_arquivo_lote) e marcação de quem
// recebe em mãos (pagamento_em_maos). Dono 30/11/2026.
//
// Idempotente. Uso: pnpm --filter @concilia/db migrate:folha-arquivo-lote

import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
loadEnv({ path: resolve(process.cwd(), '../../.env') });
import postgres from 'postgres';

const url = process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL nao definida');
const sql = postgres(url, { prepare: false, ssl: 'require' });

async function main() {
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS folha_arquivo_lote (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      filial_id uuid NOT NULL,
      empresa varchar(20) NOT NULL,
      tipo varchar(20) NOT NULL DEFAULT 'decimo',
      ano integer NOT NULL,
      parcela integer NOT NULL,
      data_debito date,
      itens jsonb NOT NULL,
      total numeric(14,2) NOT NULL,
      status varchar(20) NOT NULL DEFAULT 'GERADO',
      observacao text,
      usuario_id uuid,
      usuario_email text,
      criado_em timestamptz NOT NULL DEFAULT now(),
      atualizado_em timestamptz NOT NULL DEFAULT now(),
      atualizado_por text
    )
  `);
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS idx_folha_arquivo_lote ON folha_arquivo_lote (filial_id, ano, parcela, status)`);
  await sql.unsafe(`ALTER TABLE folha_arquivo_lote ENABLE ROW LEVEL SECURITY`);
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS pagamento_em_maos (
      conta_pagar_id uuid PRIMARY KEY,
      filial_id uuid NOT NULL,
      usuario_id uuid,
      usuario_email text,
      criado_em timestamptz NOT NULL DEFAULT now()
    )
  `);
  await sql.unsafe(`ALTER TABLE pagamento_em_maos ENABLE ROW LEVEL SECURITY`);
  console.log('ok: folha_arquivo_lote, pagamento_em_maos (RLS ligado)');
  await sql.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
