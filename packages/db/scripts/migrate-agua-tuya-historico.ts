// Água do Prainha: histórico dos disjuntores das bombas (Tuya) — 28/11/2026.
// Uma linha por bomba a cada leitura nova que a nuvem faz na Tuya (~1/min):
// tensão, corrente, potência, consumo, temperatura, falha e fuga. É o que dá
// número real pros limites e avisos. Só leitura; só na nuvem.
// Aditiva e idempotente. Uso: pnpm --filter @concilia/db migrate:agua-tuya-historico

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
  await run('agua_tuya_leituras', () =>
    sql.unsafe(`
      CREATE TABLE IF NOT EXISTS agua_tuya_leituras (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        lido_em timestamptz NOT NULL,
        bomba smallint NOT NULL,
        online boolean,
        ligado boolean,
        tensao_v numeric(6,1),
        corrente_a numeric(7,3),
        potencia_w numeric(8,1),
        energia_kwh numeric(12,2),
        temperatura_c numeric(5,1),
        falha bigint,
        fuga_ma numeric(7,1)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS agua_tuya_leituras_bomba_lido
        ON agua_tuya_leituras (bomba, lido_em);
      ALTER TABLE agua_tuya_leituras ENABLE ROW LEVEL SECURITY;
    `),
  );
  const [r] = await sql`
    select relrowsecurity as rls from pg_class where relname = 'agua_tuya_leituras'`;
  console.log('  RLS ligada:', r?.rls);
  await sql.end();
}

main().catch(async (e) => {
  console.error(e);
  await sql.end();
  process.exit(1);
});
