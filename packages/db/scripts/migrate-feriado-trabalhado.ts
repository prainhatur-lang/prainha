// Feriado trabalhado (dono 08/12/2026): quem trabalhou no feriado ganha 1 folga
// em até 60 dias; sem folga no prazo, a folha mensal paga as horas em dobro.
// Uma linha por pessoa e feriado (lib/rh/feriado-trabalhado.ts).
//
// Idempotente. Uso: pnpm --filter @concilia/db migrate:feriado-trabalhado

import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
loadEnv({ path: resolve(process.cwd(), '../../.env') });
import postgres from 'postgres';

const url = process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL nao definida');
const sql = postgres(url, { prepare: false, ssl: 'require' });

async function main() {
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS feriado_trabalhado (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      funcionario_id uuid NOT NULL REFERENCES funcionario(id) ON DELETE CASCADE,
      filial_id uuid NOT NULL REFERENCES filial(id) ON DELETE CASCADE,
      feriado date NOT NULL,
      nome varchar(120) NOT NULL,
      minutos integer NOT NULL DEFAULT 0,
      regime varchar(20) NOT NULL,
      valor_hora numeric(10,2) NOT NULL DEFAULT 0,
      prazo date NOT NULL,
      status varchar(12) NOT NULL DEFAULT 'pendente',
      folga_dia date,
      observacao text,
      criado_em timestamptz NOT NULL DEFAULT now(),
      atualizado_em timestamptz NOT NULL DEFAULT now(),
      atualizado_por varchar(120),
      CONSTRAINT uq_feriado_trabalhado_func_dia UNIQUE (funcionario_id, feriado)
    )
  `);
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS idx_feriado_trabalhado_filial ON feriado_trabalhado (filial_id, prazo)`);
  await sql.unsafe(`ALTER TABLE feriado_trabalhado ENABLE ROW LEVEL SECURITY`);
  console.log('ok: feriado_trabalhado (com RLS)');
  await sql.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
