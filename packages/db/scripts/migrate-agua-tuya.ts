// Água do Prainha: leitura dos disjuntores e válvulas Tuya (28/11/2026).
// Os 4 disjuntores inteligentes das bombas (medem tensão, corrente, potência e
// consumo) e as 2 válvulas só respondem pela nuvem da Tuya. A loja pede a
// leitura na cópia de cada minuto (/api/loja/agua); a nuvem lê a Tuya, guarda
// aqui o retrato e devolve pra loja. SÓ LEITURA — nada aqui comanda aparelho.
//   - agua_placa.tuya (jsonb): { bombas: [...], valvulas: [...], erro }
//   - agua_placa.tuya_lido_em: quando a nuvem leu a Tuya
// Aditiva e idempotente. Uso: pnpm --filter @concilia/db migrate:agua-tuya

import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
loadEnv({ path: resolve(process.cwd(), '../../.env') });
import postgres from 'postgres';

const url = process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL nao definida');

const sql = postgres(url, { prepare: false, ssl: 'require' });

async function run<T>(name: string, fn: () => Promise<T>): Promise<T> {
  process.stdout.write(`  ${name}... `);
  try {
    const r = await fn();
    console.log('OK');
    return r;
  } catch (e) {
    console.log('ERRO');
    throw e;
  }
}

async function main() {
  await run('agua_placa.tuya', () =>
    sql.unsafe(`
      ALTER TABLE agua_placa ADD COLUMN IF NOT EXISTS tuya jsonb;
      ALTER TABLE agua_placa ADD COLUMN IF NOT EXISTS tuya_lido_em timestamptz;
    `),
  );
  const cols = await sql`
    select column_name from information_schema.columns
    where table_name = 'agua_placa' order by ordinal_position`;
  console.log('  colunas:', cols.map((c) => c.column_name).join(', '));
  await sql.end();
}

main().catch(async (e) => {
  console.error(e);
  await sql.end();
  process.exit(1);
});
