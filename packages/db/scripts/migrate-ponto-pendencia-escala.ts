// Ponto fora da escala vira pendência pro gerente liberar (02/12/2026).
//  - ponto_pendencia_escala: 1 linha por pessoa/casa/dia operacional.
//  - relatorio_diario_config.destinos_ponto: quem libera o ponto de cada casa.
// Idempotente. Roda: pnpm --filter @concilia/db migrate:ponto-pendencia-escala
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
loadEnv({ path: resolve(process.cwd(), '../../.env') });
import postgres from 'postgres';

const url = process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL nao definida');
const sql = postgres(url, { prepare: false });

async function main() {
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS ponto_pendencia_escala (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      filial_id uuid NOT NULL REFERENCES filial(id) ON DELETE CASCADE,
      funcionario_id uuid NOT NULL REFERENCES funcionario(id) ON DELETE CASCADE,
      dia date NOT NULL,
      batida_id uuid,
      quando timestamptz NOT NULL,
      motivo varchar(10) NOT NULL,
      hora_escala varchar(5),
      minutos integer,
      origem varchar(20) NOT NULL,
      status varchar(12) NOT NULL DEFAULT 'pendente',
      token varchar(40) NOT NULL,
      decidido_nome varchar(120),
      decidido_por uuid,
      decidido_telefone varchar(20),
      decidido_em timestamptz,
      decidido_via varchar(20),
      observacao text,
      notificado_em timestamptz,
      notificacao_erro text,
      criado_em timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT uq_ponto_pendencia_escala_dia UNIQUE (funcionario_id, filial_id, dia),
      CONSTRAINT uq_ponto_pendencia_escala_token UNIQUE (token)
    )
  `);
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS idx_ponto_pendencia_escala_casa ON ponto_pendencia_escala (filial_id, dia)`);
  await sql.unsafe(`ALTER TABLE ponto_pendencia_escala ENABLE ROW LEVEL SECURITY`);
  await sql.unsafe(`ALTER TABLE relatorio_diario_config ADD COLUMN IF NOT EXISTS destinos_ponto jsonb`);

  const [r] = await sql`SELECT count(*)::int AS n, (SELECT relrowsecurity FROM pg_class WHERE relname = 'ponto_pendencia_escala') AS rls FROM ponto_pendencia_escala`;
  console.log('ponto_pendencia_escala ok — linhas:', r.n, '· RLS:', r.rls);
  await sql.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
