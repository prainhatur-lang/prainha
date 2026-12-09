// Contracheque pelo WhatsApp (dono 09/12/2026): tabela contracheque_envio —
// foto do recibo do mês por pessoa, link público por token, status do envio
// (enviado/entregue/lida) e a ciência da pessoa (data, IP, aparelho).
//
// Idempotente. Uso: pnpm --filter @concilia/db migrate:contracheque-envio

import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
loadEnv({ path: resolve(process.cwd(), '../../.env') });
import postgres from 'postgres';

const url = process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL nao definida');
const sql = postgres(url, { prepare: false, ssl: 'require' });

async function main() {
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS contracheque_envio (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      filial_id uuid NOT NULL REFERENCES filial(id) ON DELETE CASCADE,
      funcionario_id uuid NOT NULL REFERENCES funcionario(id) ON DELETE CASCADE,
      competencia varchar(7) NOT NULL,
      token varchar(64) NOT NULL UNIQUE,
      tipo varchar(20) NOT NULL,
      calculo jsonb NOT NULL,
      telefone varchar(11),
      status varchar(12) NOT NULL DEFAULT 'GERADO',
      modo varchar(12),
      wamid varchar(128),
      erro text,
      gerado_em timestamptz NOT NULL DEFAULT now(),
      gerado_por uuid,
      enviado_em timestamptz,
      enviado_por uuid,
      entregue_em timestamptz,
      lido_em timestamptz,
      aberto_em timestamptz,
      ciencia_em timestamptz,
      ciencia_ip varchar(80),
      ciencia_aparelho text,
      texto_ciencia text,
      atualizado_em timestamptz NOT NULL DEFAULT now()
    )
  `);
  await sql.unsafe(
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_contracheque_envio_pessoa_mes ON contracheque_envio (filial_id, funcionario_id, competencia)`,
  );
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS idx_contracheque_envio_wamid ON contracheque_envio (wamid)`);
  await sql.unsafe(`ALTER TABLE contracheque_envio ENABLE ROW LEVEL SECURITY`);
  console.log('[ok] contracheque_envio pronta (RLS ligada)');
  await sql.end();
  console.log('Pronto.');
}

main().catch(async (e) => {
  console.error('FALHOU:', e);
  await sql.end();
  process.exit(1);
});
