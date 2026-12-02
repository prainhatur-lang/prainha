// Gasto de IA do atendimento (02/12/2026): 1 linha por resposta gerada pela
// Nina / supervisor, com os tokens de entrada, cache e saída. Só medição.
// Idempotente. Roda: pnpm --filter @concilia/db migrate:atendimento-ia-uso
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
loadEnv({ path: resolve(process.cwd(), '../../.env') });
import postgres from 'postgres';

const url = process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL nao definida');
const sql = postgres(url, { prepare: false });

async function main() {
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS atendimento_ia_uso (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      filial_id uuid REFERENCES filial(id) ON DELETE CASCADE,
      origem varchar(20) NOT NULL,
      modelo varchar(60) NOT NULL,
      chamadas integer NOT NULL DEFAULT 0,
      tokens_entrada integer NOT NULL DEFAULT 0,
      tokens_cache integer NOT NULL DEFAULT 0,
      tokens_saida integer NOT NULL DEFAULT 0,
      criado_em timestamptz NOT NULL DEFAULT now()
    )
  `);
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS idx_atend_ia_uso_filial ON atendimento_ia_uso (filial_id, criado_em)`);
  await sql.unsafe(`ALTER TABLE atendimento_ia_uso ENABLE ROW LEVEL SECURITY`);

  const [r] = await sql`SELECT count(*)::int AS n, (SELECT relrowsecurity FROM pg_class WHERE relname = 'atendimento_ia_uso') AS rls FROM atendimento_ia_uso`;
  console.log('atendimento_ia_uso ok — linhas:', r.n, '· RLS:', r.rls);
  await sql.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
