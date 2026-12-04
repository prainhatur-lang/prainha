// Filhos com direito a salário-família marcados na ficha do funcionário
// (funcionario.filhos_salario_familia). Dono 04/12/2026: a cota só vinha da
// rubrica 995 do contador ou da ficha de admissão; agora dá pra marcar na ficha.
//
// Idempotente. Uso: pnpm --filter @concilia/db migrate:filhos-salario-familia

import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
loadEnv({ path: resolve(process.cwd(), '../../.env') });
import postgres from 'postgres';

const url = process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL nao definida');
const sql = postgres(url, { prepare: false, ssl: 'require' });

async function main() {
  await sql.unsafe(`ALTER TABLE funcionario ADD COLUMN IF NOT EXISTS filhos_salario_familia jsonb`);
  console.log('ok: funcionario.filhos_salario_familia');
  await sql.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
