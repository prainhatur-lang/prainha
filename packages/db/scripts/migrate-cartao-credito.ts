// Cartão de CRÉDITO cadastrado à mão (dono, 08/12/2026): adicional que não dá
// nome a fatura nenhuma e por isso não aparecia na lista da nota de entrada.
// Tabela cartao_credito: banco + final + em qual fatura é cobrado.
//
// Semeia o primeiro: Itaú final 4993, adicional cobrado na fatura do 5207
// (cupom da A Eletricidade, 04/12/2026, R$ 88,95; 325 compras dele já nas
// faturas do 5207).
//
// Idempotente. Uso: pnpm --filter @concilia/db migrate:cartao-credito

import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
loadEnv({ path: resolve(process.cwd(), '../../.env') });
import postgres from 'postgres';

const url = process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL nao definida');
const sql = postgres(url, { prepare: false, ssl: 'require' });

const PRAINHA_BAR = '7c5c66ce-cceb-4e89-9c6d-d0785255c4f9';

async function main() {
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS cartao_credito (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organizacao_id uuid NOT NULL REFERENCES organizacao(id) ON DELETE CASCADE,
      banco varchar(60) NOT NULL,
      cartao_final varchar(8) NOT NULL,
      fatura_final varchar(8),
      apelido varchar(100),
      criado_por uuid REFERENCES usuario(id),
      criado_em timestamptz NOT NULL DEFAULT now(),
      excluido_em timestamptz
    )`);
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS idx_cartao_credito_org ON cartao_credito (organizacao_id)`);
  await sql.unsafe(
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_cartao_credito ON cartao_credito (organizacao_id, banco, cartao_final)`,
  );
  await sql.unsafe(`ALTER TABLE cartao_credito ENABLE ROW LEVEL SECURITY`);

  const r = await sql`
    INSERT INTO cartao_credito (organizacao_id, banco, cartao_final, fatura_final, apelido)
    SELECT f.organizacao_id, 'Itaú', '4993', '5207', 'Itaú adicional 4993 (fatura do 5207)'
    FROM filial f
    WHERE f.id = ${PRAINHA_BAR}
    ON CONFLICT (organizacao_id, banco, cartao_final) DO NOTHING
    RETURNING id`;
  console.log(`ok: cartao_credito (RLS ligado); 4993 ${r.length ? 'cadastrado' : 'já existia'}`);
  await sql.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
