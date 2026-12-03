// Evento por adesão: aceite de cada inscrito (03/12/2026). O link de inscrição
// passou a mostrar o cardápio e as condições, e a pessoa marca "li e aceito"
// antes do Pix — aceite_em guarda quando (o IP já fica em orcamento_inscricao.ip).
// Idempotente. Roda: pnpm --filter @concilia/db migrate:orcamento-adesao-aceite
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
loadEnv({ path: resolve(process.cwd(), '../../.env') });
import postgres from 'postgres';

const url = process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL nao definida');
const sql = postgres(url, { prepare: false });

async function main() {
  await sql.unsafe(`ALTER TABLE orcamento_inscricao ADD COLUMN IF NOT EXISTS aceite_em timestamptz`);
  console.log('ok: orcamento_inscricao.aceite_em');
  await sql.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
