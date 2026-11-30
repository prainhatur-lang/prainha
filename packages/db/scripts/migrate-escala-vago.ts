// rh_escala_dia.vago: dia de trabalho de quem saiu da empresa, tirado da escala
// pelo sistema e ainda sem cobertura (dono 30/11/2026: "a partir do momento que
// alguém entrar ou sair, tem que refazer toda a escala"). Ver
// apps/web/src/lib/rh/escala-refazer.ts.
//
// Idempotente. Uso: pnpm --filter @concilia/db migrate:escala-vago

import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
loadEnv({ path: resolve(process.cwd(), '../../.env') });
import postgres from 'postgres';

const url = process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL nao definida');
const sql = postgres(url, { prepare: false, ssl: 'require' });

async function main() {
  await sql.unsafe(`ALTER TABLE rh_escala_dia ADD COLUMN IF NOT EXISTS vago boolean NOT NULL DEFAULT false`);
  console.log('[ok] rh_escala_dia.vago');
}

main()
  .then(() => sql.end())
  .catch(async (e) => {
    console.error(e);
    await sql.end();
    process.exit(1);
  });
