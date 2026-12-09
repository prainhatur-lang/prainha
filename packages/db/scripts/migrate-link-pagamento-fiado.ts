// Link de pagamento do FIADO (dono 09/12/2026: "quando a nota não for paga,
// estiver no fiado, mudar a cor para vermelho e uma opção de enviar um link
// para pagamento ... a gente pode enviar um link para a empresa pagar").
// O link passa a saber de qual pedido/cliente do fiado é, aceita Pix (além do
// cartão) e, pago, guarda a baixa que entrou no fiado. Idempotente.
// Uso: pnpm --filter @concilia/db migrate:link-pagamento-fiado

import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
loadEnv({ path: resolve(process.cwd(), '../../.env') });
import postgres from 'postgres';

const url = process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL nao definida');
const sql = postgres(url, { prepare: false, ssl: 'require' });

async function main() {
  const cols: Array<[string, string]> = [
    ['pedido_codigo_externo', 'integer'],
    ['cliente_codigo_externo', 'integer'],
    ['aceita_pix', 'boolean NOT NULL DEFAULT false'],
    ['pix_payment_id', 'varchar(60)'],
    ['pix_qrcode', 'text'],
    ['pix_qrcode_img', 'text'],
    ['fiado_lancamento_id', 'uuid'],
  ];
  for (const [c, t] of cols) {
    process.stdout.write(`  link_pagamento.${c}... `);
    await sql.unsafe(`ALTER TABLE link_pagamento ADD COLUMN IF NOT EXISTS ${c} ${t}`);
    console.log('OK');
  }
  process.stdout.write('  índice link_pagamento_pedido_idx... ');
  await sql`CREATE INDEX IF NOT EXISTS link_pagamento_pedido_idx ON link_pagamento (filial_id, pedido_codigo_externo)`;
  console.log('OK');
  await sql.end();
}

main().catch(async (e) => {
  console.error(e);
  await sql.end();
  process.exit(1);
});
