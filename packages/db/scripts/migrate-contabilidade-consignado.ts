// Permissão nova `funcionario.consignado`: o login só de consulta (RH do
// contador) lança e encerra empréstimo consignado na ficha (dono 04/12/2026:
// "ele precisa incluir").
// Entra no grupo "Contabilidade RH". Idempotente.
//
// Uso: pnpm --filter @concilia/db migrate:contabilidade-consignado

import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
loadEnv({ path: resolve(process.cwd(), '../../.env') });
import postgres from 'postgres';

const url = process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL nao definida');
const sql = postgres(url, { prepare: false });

const ORG = 'a7238ba3-b150-4fb5-aa37-a895866df03f';
const GRUPO = 'Contabilidade RH';
const COD = 'funcionario.consignado';

async function main() {
  await sql`
    INSERT INTO permissao (codigo, modulo, acao, descricao, escopo)
    VALUES (${COD}, 'funcionario', 'consignado', 'Lançar e encerrar empréstimo consignado na ficha (login só de consulta)', 'filial')
    ON CONFLICT (codigo) DO UPDATE SET descricao = EXCLUDED.descricao
  `;
  const [g] = await sql`SELECT id FROM grupo_usuario WHERE organizacao_id = ${ORG} AND nome = ${GRUPO}`;
  if (!g) throw new Error(`grupo ${GRUPO} não existe`);
  const r = await sql`
    INSERT INTO grupo_permissao (grupo_id, permissao_id)
    SELECT ${g.id}, id FROM permissao WHERE codigo = ${COD}
    ON CONFLICT DO NOTHING
  `;
  const perms = await sql`
    SELECT p.codigo FROM grupo_permissao gp JOIN permissao p ON p.id = gp.permissao_id
    WHERE gp.grupo_id = ${g.id} ORDER BY 1
  `;
  console.log(`grupo ${GRUPO} (+${r.count}):`, perms.map((p) => p.codigo).join(', '));
  const us = await sql`
    SELECT u.email, u.raw_app_meta_data->>'somente_leitura' AS so_consulta
    FROM usuario_grupo ug JOIN auth.users u ON u.id = ug.usuario_id WHERE ug.grupo_id = ${g.id}
  `;
  console.log('logins do grupo:', us);
  await sql.end();
}

main().catch(async (e) => {
  console.error(e);
  await sql.end();
  process.exit(1);
});
