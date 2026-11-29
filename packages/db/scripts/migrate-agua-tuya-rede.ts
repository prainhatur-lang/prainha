// Água do Prainha Bar: aparelhos Tuya ouvidos na rede da loja (29/11/2026).
// A conta Tuya recusa comandar as válvulas pela nuvem (limite de aparelhos do
// plano). Pra comandar direto pela rede da loja é preciso saber o endereço e a
// versão do protocolo de cada válvula: o servidor da loja escuta os anúncios
// que os aparelhos fazem na rede e manda na cópia de cada minuto.
//   - agua_placa.tuya_rede (jsonb): { escutando, erro, desde, aparelhos: [...] }
//   - agua_placa.tuya_rede_em: quando a loja mandou
// Aditiva e idempotente. Uso: pnpm --filter @concilia/db migrate:agua-tuya-rede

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
  await run('agua_placa.tuya_rede', () =>
    sql.unsafe(`
      ALTER TABLE agua_placa ADD COLUMN IF NOT EXISTS tuya_rede jsonb;
      ALTER TABLE agua_placa ADD COLUMN IF NOT EXISTS tuya_rede_em timestamptz;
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
