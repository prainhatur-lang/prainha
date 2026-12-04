/**
 * funcionario_consignado — empréstimo consignado (Crédito do Trabalhador) por
 * contrato: a folha do sistema desconta a parcela todo mês (dono 04/12/2026:
 * o contracheque do contador trazia dois descontos que a nossa folha não tinha).
 * Aditiva e idempotente; RLS ligado (ENABLE).
 *
 * Uso: pnpm --filter @concilia/db migrate:funcionario-consignado
 */
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
loadEnv({ path: resolve(process.cwd(), '../../.env') });
import postgres from 'postgres';

const url = process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL nao definida');
const sql = postgres(url, { prepare: false });

async function main() {
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS funcionario_consignado (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      funcionario_id uuid NOT NULL REFERENCES funcionario(id) ON DELETE CASCADE,
      contrato varchar(40) NOT NULL,
      valor_parcela numeric(10,2) NOT NULL,
      codigo varchar(10),
      primeira_competencia varchar(7) NOT NULL,
      ultima_competencia varchar(7),
      observacao varchar(200),
      criado_em timestamptz NOT NULL DEFAULT now(),
      criado_por varchar(120),
      encerrado_em timestamptz,
      encerrado_por varchar(120)
    )`);
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS idx_funcionario_consignado_func ON funcionario_consignado(funcionario_id)`);
  await sql.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS uq_funcionario_consignado_contrato ON funcionario_consignado(funcionario_id, contrato)`);
  await sql.unsafe(`ALTER TABLE funcionario_consignado ENABLE ROW LEVEL SECURITY`);
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM funcionario_consignado`;
  console.log(`[ok] funcionario_consignado pronta (${n} linhas)`);
  await sql.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
