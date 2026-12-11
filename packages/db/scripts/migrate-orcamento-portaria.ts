// Portaria do evento por adesão (11/12/2026): o caixa abre a lista de quem
// pagou e toca no nome quando a pessoa chega — a mesma inscrição não entra
// duas vezes.
//  - orcamento_inscricao: chegou_em (quando entrou) e chegou_obs (ex.: pagou no caixa).
//  - orcamento_evento: adesao_portaria_token (link da portaria, sem login);
//    eventos por adesão que já existem ganham o token aqui.
// Idempotente. Roda: pnpm --filter @concilia/db migrate:orcamento-portaria
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
loadEnv({ path: resolve(process.cwd(), '../../.env') });
import postgres from 'postgres';

const url = process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL nao definida');
const sql = postgres(url, { prepare: false });

async function main() {
  await sql.unsafe(`
    ALTER TABLE orcamento_inscricao
      ADD COLUMN IF NOT EXISTS chegou_em timestamptz,
      ADD COLUMN IF NOT EXISTS chegou_obs varchar(60)
  `);
  await sql.unsafe(`ALTER TABLE orcamento_evento ADD COLUMN IF NOT EXISTS adesao_portaria_token text`);
  await sql.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS orcamento_evento_adesao_portaria_token_unique ON orcamento_evento (adesao_portaria_token)`);
  const r = await sql.unsafe(`
    UPDATE orcamento_evento
       SET adesao_portaria_token = md5(random()::text || clock_timestamp()::text || id::text) || substr(md5(random()::text || id::text), 1, 16)
     WHERE adesao AND adesao_portaria_token IS NULL
    RETURNING numero
  `);
  console.log('portaria ok — eventos que ganharam link:', r.map((x) => x.numero).join(', ') || 'nenhum');
  await sql.end();
}

main().catch(async (e) => {
  console.error(e);
  await sql.end();
  process.exit(1);
});
