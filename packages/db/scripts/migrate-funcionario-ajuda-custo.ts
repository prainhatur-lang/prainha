// Ajuda de custo mensal marcada na ficha do funcionário (funcionario.ajuda_custo).
// A folha do sistema só copiava o valor da última folha do contador; quem entrou
// há pouco ficava sem. Nulo = segue o contador.
//
// Idempotente. Uso: pnpm --filter @concilia/db migrate:funcionario-ajuda-custo

import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
loadEnv({ path: resolve(process.cwd(), '../../.env') });
import postgres from 'postgres';

const url = process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL nao definida');
const sql = postgres(url, { prepare: false, ssl: 'require' });

async function main() {
  await sql.unsafe(`ALTER TABLE funcionario ADD COLUMN IF NOT EXISTS ajuda_custo numeric(10,2)`);
  console.log('ok: funcionario.ajuda_custo');
  await sql.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
