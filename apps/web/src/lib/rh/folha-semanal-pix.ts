// Folha SEMANAL paga por Pix pelo sistema, direto na conta Inter do funcionário
// (pedido do dono 14/11/2026, folha do Bar 02–08/11: "Lançar todos eles no
// pagamento por Pix, que já existe. E aí eu vou botar só o valor e fazer o
// pagamento." — era sábado e o lote de folha do Inter só aceita dia útil).
//
// A folha semanal continua FORA de Pedidos Pix, como sempre. Entra só quando:
//   1. a folha foi LIBERADA pra Pix (folha_semana.pix_liberado_em) — decisão do
//      dono, folha por folha; e
//   2. a conta está em aberto e fora de borderô; e
//   3. o CPF do funcionário tem conta no Inter em conta_inter_folha (uma só).
// O destino é a CONTA Inter do cadastro (agência 0001 + conta), nunca o CPF
// como chave (dono 10/11/2026). Quem não tem conta Inter não aparece: segue
// pro borderô da lotérica / caixa.

import { db } from '@concilia/db';
import { sql } from 'drizzle-orm';

export interface FolhaSemanalPix {
  contaId: string;
  /** CPF do funcionário, só dígitos. */
  cpf: string;
  /** Nome como está na conta do Inter. */
  nome: string;
  /** Conta com dígito, só números ("444540598") — é o que vai pro banco. */
  conta: string;
  /** Como o Inter escreve ("44454059-8") — é o que aparece na tela. */
  contaFmt: string;
}

/** Texto do destino que fica na tela e no registro do Pix. */
export const destinoContaInter = (contaFmt: string) => `Conta Inter · ag. 0001 · conta ${contaFmt}`;

/** Contas (dentre as passadas) da folha semanal liberada pra Pix, com a conta Inter de quem recebe. */
export async function folhaSemanalPixDasContas(contaIds: string[]): Promise<Map<string, FolhaSemanalPix>> {
  const out = new Map<string, FolhaSemanalPix>();
  if (contaIds.length === 0) return out;
  const lista = sql.join(
    contaIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = (await db.execute(sql`
    SELECT cp.id::text AS id, ci.cpf AS cpf,
           min(ci.nome) AS nome,
           min(ci.conta) AS conta,
           count(DISTINCT regexp_replace(ci.conta, '[^0-9]', '', 'g'))::int AS contas
      FROM conta_pagar cp
      JOIN folha_semana fs ON fs.id = cp.folha_semana_id AND fs.pix_liberado_em IS NOT NULL
      JOIN fornecedor fo ON fo.id = cp.fornecedor_id
      JOIN conta_inter_folha ci ON ci.cpf = regexp_replace(coalesce(fo.cnpj_ou_cpf, ''), '[^0-9]', '', 'g')
     WHERE cp.id IN (${lista})
       AND cp.origem = 'FOLHA'
       AND cp.bordero_id IS NULL
     GROUP BY cp.id, ci.cpf
  `)) as unknown as Array<{ id: string; cpf: string; nome: string; conta: string; contas: number }>;
  for (const r of rows) {
    // Duas contas diferentes pro mesmo CPF (uma por empresa): não escolhe sozinho.
    if (Number(r.contas) !== 1) continue;
    const digitos = r.conta.replace(/\D/g, '');
    if (!/^\d{11}$/.test(r.cpf) || digitos.length < 3) continue;
    out.set(r.id, { contaId: r.id, cpf: r.cpf, nome: r.nome, conta: digitos, contaFmt: r.conta });
  }
  return out;
}

/** Condição SQL (consulta sobre conta_pagar): conta da folha semanal liberada pra Pix e com conta Inter. */
export const sqlEhFolhaSemanalPix = () =>
  sql`(conta_pagar.origem = 'FOLHA' and conta_pagar.folha_semana_id is not null
    and exists (select 1 from folha_semana fs_pix
                 where fs_pix.id = conta_pagar.folha_semana_id and fs_pix.pix_liberado_em is not null)
    and exists (select 1 from fornecedor fo_pix
                  left join conta_inter_folha ci_pix
                    on ci_pix.cpf = regexp_replace(coalesce(fo_pix.cnpj_ou_cpf, ''), '[^0-9]', '', 'g')
                 where fo_pix.id = conta_pagar.fornecedor_id
                   and (ci_pix.cpf is not null
                        or (fo_pix.folha_semanal_pix_em is not null
                            and nullif(btrim(fo_pix.chave_pix), '') is not null))))`;

/**
 * Contas (dentre as passadas) da folha semanal liberada pra Pix cujo
 * funcionário tem CHAVE PIX no cadastro — a chave que o dono autorizou
 * (15/11/2026, Antonio da Mar: "lança o de antonio nesse pix da esposa dele").
 * Não precisa de conta Inter: o Pix vai na chave do cadastro, como qualquer
 * fornecedor. Sem chave e sem conta Inter continua de fora.
 * Só entra quem o dono autorizou pessoa por pessoa
 * (fornecedor.folha_semanal_pix_em — "só antonio", 15/11/2026): ter chave no
 * cadastro não basta, os outros seguem pro caixa/lotérica.
 */
export async function folhaSemanalChavePixDasContas(contaIds: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (contaIds.length === 0) return out;
  const lista = sql.join(
    contaIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = (await db.execute(sql`
    SELECT cp.id::text AS id
      FROM conta_pagar cp
      JOIN folha_semana fs ON fs.id = cp.folha_semana_id AND fs.pix_liberado_em IS NOT NULL
      JOIN fornecedor fo ON fo.id = cp.fornecedor_id
     WHERE cp.id IN (${lista})
       AND cp.origem = 'FOLHA'
       AND cp.bordero_id IS NULL
       AND nullif(btrim(fo.chave_pix), '') IS NOT NULL
       AND fo.folha_semanal_pix_em IS NOT NULL
  `)) as unknown as Array<{ id: string }>;
  for (const r of rows) out.add(r.id);
  return out;
}

/**
 * Conta lançada À MÃO pra um funcionário (adiantamento, vale pago em conta…)
 * cujo CPF tem conta Inter no cadastro (dono 26/11/2026, adiantamento do Dias
 * da Mar: a conta aparecia em Pagar por Pix sem chave e sem botão — "pagar").
 * Sem chave Pix no cadastro, o destino é a CONTA Inter do funcionário, igual à
 * folha semanal liberada; nunca o CPF como chave. Só vale pra:
 *   1. conta origem MANUAL, em aberto e fora de borderô;
 *   2. fornecedor com CPF de funcionário ATIVO; e
 *   3. uma única conta Inter em conta_inter_folha pra esse CPF.
 * Um Pix por conta (não junta lançamentos como a folha semanal).
 */
export async function funcionarioContaInterDasContas(contaIds: string[]): Promise<Map<string, FolhaSemanalPix>> {
  const out = new Map<string, FolhaSemanalPix>();
  if (contaIds.length === 0) return out;
  const lista = sql.join(
    contaIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = (await db.execute(sql`
    SELECT cp.id::text AS id, ci.cpf AS cpf,
           min(ci.nome) AS nome,
           min(ci.conta) AS conta,
           count(DISTINCT regexp_replace(ci.conta, '[^0-9]', '', 'g'))::int AS contas
      FROM conta_pagar cp
      JOIN fornecedor fo ON fo.id = cp.fornecedor_id
      JOIN conta_inter_folha ci ON ci.cpf = regexp_replace(coalesce(fo.cnpj_ou_cpf, ''), '[^0-9]', '', 'g')
     WHERE cp.id IN (${lista})
       AND cp.origem = 'MANUAL'
       AND cp.bordero_id IS NULL
       AND cp.data_pagamento IS NULL
       AND cp.data_delete IS NULL
       AND EXISTS (SELECT 1 FROM funcionario fu
                    WHERE fu.ativo AND regexp_replace(coalesce(fu.cpf, ''), '[^0-9]', '', 'g') = ci.cpf)
     GROUP BY cp.id, ci.cpf
  `)) as unknown as Array<{ id: string; cpf: string; nome: string; conta: string; contas: number }>;
  for (const r of rows) {
    if (Number(r.contas) !== 1) continue;
    const digitos = r.conta.replace(/\D/g, '');
    if (!/^\d{11}$/.test(r.cpf) || digitos.length < 3) continue;
    out.set(r.id, { contaId: r.id, cpf: r.cpf, nome: r.nome, conta: digitos, contaFmt: r.conta });
  }
  return out;
}

/**
 * Folha MENSAL do sistema e 13º, conta da PESSOA (dono 30/11/2026, 13º do Bar:
 * "não tem o pix desse pessoal? todo mês isso"). A conta aparecia em Pagar por
 * Pix pedindo chave pra quem já tem a conta Inter da folha no cadastro. Sem
 * chave Pix no cadastro, o destino é a CONTA Inter da pessoa — a mesma do
 * arquivo de folha —, nunca o CPF como chave. Só vale pra:
 *   1. conta origem FOLHA, fora da folha semanal, em aberto e fora de borderô;
 *   2. código de salário ou 13º da pessoa (fc:/fe:/fec:/d13:/d13e: terminando
 *      no CPF) — repasse da casa pra E.B./Lelis não entra, segue pela chave;
 *   3. fornecedor com esse mesmo CPF, de funcionário (ativo ou que já saiu —
 *      dono 09/12/2026, complemento de novembro do Nicollas da Mar, desligado
 *      em 29/11: "mas vc tem o pix dele nao tem?"; a mesma conta Inter já
 *      recebeu o termo pela regra da rescisão); e
 *   4. uma única conta Inter em conta_inter_folha pra esse CPF.
 * Um Pix por conta. Quem tem chave no cadastro continua indo pela chave.
 */
export async function folhaPessoaContaInterDasContas(contaIds: string[]): Promise<Map<string, FolhaSemanalPix>> {
  const out = new Map<string, FolhaSemanalPix>();
  if (contaIds.length === 0) return out;
  const lista = sql.join(
    contaIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = (await db.execute(sql`
    SELECT cp.id::text AS id, ci.cpf AS cpf,
           min(ci.nome) AS nome,
           min(ci.conta) AS conta,
           count(DISTINCT regexp_replace(ci.conta, '[^0-9]', '', 'g'))::int AS contas
      FROM conta_pagar cp
      JOIN fornecedor fo ON fo.id = cp.fornecedor_id
      JOIN conta_inter_folha ci ON ci.cpf = regexp_replace(coalesce(fo.cnpj_ou_cpf, ''), '[^0-9]', '', 'g')
     WHERE cp.id IN (${lista})
       AND cp.origem = 'FOLHA'
       AND cp.folha_semana_id IS NULL
       AND cp.bordero_id IS NULL
       AND cp.data_pagamento IS NULL
       AND cp.data_delete IS NULL
       AND (
             (cp.codigo_referencia LIKE 'fc:%' AND cp.observacao LIKE 'Folha do sistema%')
          OR ((cp.codigo_referencia LIKE 'fe:%' OR cp.codigo_referencia LIKE 'fec:%')
              AND (cp.observacao LIKE 'Folha do sistema%' OR cp.observacao LIKE 'Complemento da folha do sistema%'))
          OR ((cp.codigo_referencia LIKE 'd13:%' OR cp.codigo_referencia LIKE 'd13e:%') AND cp.observacao LIKE '13º salário%')
       )
       AND cp.codigo_referencia LIKE '%:' || ci.cpf
       AND EXISTS (SELECT 1 FROM funcionario fu
                    WHERE regexp_replace(coalesce(fu.cpf, ''), '[^0-9]', '', 'g') = ci.cpf)
     GROUP BY cp.id, ci.cpf
  `)) as unknown as Array<{ id: string; cpf: string; nome: string; conta: string; contas: number }>;
  for (const r of rows) {
    if (Number(r.contas) !== 1) continue;
    const digitos = r.conta.replace(/\D/g, '');
    if (!/^\d{11}$/.test(r.cpf) || digitos.length < 3) continue;
    out.set(r.id, { contaId: r.id, cpf: r.cpf, nome: r.nome, conta: digitos, contaFmt: r.conta });
  }
  return out;
}

/**
 * Rescisão paga na CONTA Inter da pessoa (dono 07/12/2026, Cauã da Mar: "Sim,
 * na conta Inter"). A conta da rescisão aparecia em Pagar por Pix sem chave
 * (a E.B. não tinha chave do Cauã) e a conta Inter da folha não valia porque a
 * pessoa já saiu (as outras exigem funcionário ATIVO). Sem chave Pix no
 * cadastro, o destino é a CONTA Inter do arquivo de folha — nunca o CPF como
 * chave. Só vale pra:
 *   1. conta ligada a um termo de rescisão não cancelado, como a conta que paga
 *      a PESSOA: a da E.B. (conta_pagar_empregador_id) ou, sem E.B., a da casa
 *      (conta_pagar_id) — repasse das casas pra E.B. não entra;
 *   2. em aberto, não excluída e fora de borderô;
 *   3. fornecedor com o mesmo CPF do funcionário do termo; e
 *   4. uma única conta Inter em conta_inter_folha pra esse CPF.
 * Um Pix por conta. Quem tem chave no cadastro continua indo pela chave.
 */
export async function rescisaoContaInterDasContas(contaIds: string[]): Promise<Map<string, FolhaSemanalPix>> {
  const out = new Map<string, FolhaSemanalPix>();
  if (contaIds.length === 0) return out;
  const lista = sql.join(
    contaIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = (await db.execute(sql`
    SELECT cp.id::text AS id, ci.cpf AS cpf,
           min(ci.nome) AS nome,
           min(ci.conta) AS conta,
           count(DISTINCT regexp_replace(ci.conta, '[^0-9]', '', 'g'))::int AS contas
      FROM conta_pagar cp
      JOIN funcionario_documento d
        ON d.cancelado_em IS NULL
       AND (d.conta_pagar_empregador_id = cp.id
            OR (d.conta_pagar_id = cp.id AND d.conta_pagar_empregador_id IS NULL))
      JOIN funcionario fu ON fu.id = d.funcionario_id
      JOIN fornecedor fo ON fo.id = cp.fornecedor_id
      JOIN conta_inter_folha ci ON ci.cpf = regexp_replace(coalesce(fu.cpf, ''), '[^0-9]', '', 'g')
     WHERE cp.id IN (${lista})
       AND cp.bordero_id IS NULL
       AND cp.data_pagamento IS NULL
       AND cp.data_delete IS NULL
       AND regexp_replace(coalesce(fo.cnpj_ou_cpf, ''), '[^0-9]', '', 'g') = ci.cpf
     GROUP BY cp.id, ci.cpf
  `)) as unknown as Array<{ id: string; cpf: string; nome: string; conta: string; contas: number }>;
  for (const r of rows) {
    if (Number(r.contas) !== 1) continue;
    const digitos = r.conta.replace(/\D/g, '');
    if (!/^\d{11}$/.test(r.cpf) || digitos.length < 3) continue;
    out.set(r.id, { contaId: r.id, cpf: r.cpf, nome: r.nome, conta: digitos, contaFmt: r.conta });
  }
  return out;
}
