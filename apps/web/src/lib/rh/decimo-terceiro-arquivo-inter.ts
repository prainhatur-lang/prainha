// 13º no arquivo "Folha de pagamento" do Inter (dono 30/11/2026: "faz um
// borderô ou vai como folha em arquivo único"). Mesmo lote do salário: um
// arquivo por empresa que paga (E.B. ou Prainha Turismo), todas as casas juntas.
//
// A fonte é a CONTA A PAGAR do 13º por pessoa, ainda em aberto — o que já foi
// lançado (lib decimo-terceiro-lancar), não um cálculo novo:
//   E.B.            d13e:<ano>:<parcela>:<casa 8>:<cpf>   na filial E.B. Serviços
//   Prainha Turismo d13:<ano>:<parcela>:<cnpj Prainha>:<cpf>   no Prainha Bar
// Conta já paga não entra (não paga duas vezes). Só entra quem tem conta Inter
// no próprio CPF (conta_inter_folha); os outros saem em `semConta`, pra pagar à
// parte. Só leitura: não dá baixa, não lança, não faz Pix.

import { db, schema } from '@concilia/db';
import { and, eq, inArray, isNull, like, sql } from 'drizzle-orm';
import { PAGADOR_FOLHA, type EmpresaFolha } from '@/lib/rh/arquivo-pagamento-folha';
import { contasEmPixAberto } from '@/lib/pix-pagamento';
import { contasEmMaos } from '@/lib/rh/pagamento-decimo-travas';

export interface LinhaDecimoInter {
  /** Casa onde a pessoa trabalha (id inteiro quando dá pra achar pelo prefixo). */
  casaId: string | null;
  nome: string;
  cpf: string;
  /** Conta Inter (conta_inter_folha); null = não tem. */
  conta: string | null;
  valor: number;
  /** Contas a pagar que somam este valor (pro registro do arquivo). */
  itens: Array<{ contaId: string; valor: number }>;
}

/**
 * @param casaIds casas que o usuário enxerga — a conta do 13º de outra casa não entra.
 */
export async function linhasDecimoTerceiroInter(
  ano: number,
  parcela: 1 | 2,
  empresa: EmpresaFolha,
  casaIds: string[],
): Promise<{ pagar: LinhaDecimoInter[]; semConta: LinhaDecimoInter[] }> {
  const pagador = PAGADOR_FOLHA[empresa];
  const [filialPagadora] = await db
    .select({ id: schema.filial.id })
    .from(schema.filial)
    .where(eq(schema.filial.cnpj, pagador.cnpj))
    .limit(1);
  if (!filialPagadora) return { pagar: [], semConta: [] };
  const prefixo = empresa === 'EB' ? `d13e:${ano}:${parcela}:` : `d13:${ano}:${parcela}:${pagador.cnpj}:`;

  const contas = await db
    .select({
      id: schema.contaPagar.id,
      ref: schema.contaPagar.codigoReferencia,
      valor: schema.contaPagar.valor,
      fornecedor: schema.fornecedor.nome,
    })
    .from(schema.contaPagar)
    .leftJoin(schema.fornecedor, eq(schema.fornecedor.id, schema.contaPagar.fornecedorId))
    .where(
      and(
        eq(schema.contaPagar.filialId, filialPagadora.id),
        like(schema.contaPagar.codigoReferencia, `${prefixo}%`),
        isNull(schema.contaPagar.dataPagamento),
        isNull(schema.contaPagar.dataDelete),
      ),
    );

  // Quem já está num Pix sem desfecho (esperando aprovação, sem resposta…) não vai no arquivo:
  // pagaria duas vezes (dono 30/11/2026, "Pagar todos por Pix").
  const emPix = await contasEmPixAberto(filialPagadora.id);
  // Quem recebe em mãos também não (dono 30/11/2026).
  const maos = await contasEmMaos(contas.map((c) => c.id));
  const porCpf = new Map<string, LinhaDecimoInter>();
  for (const c of contas) {
    if (emPix.has(c.id) || maos.has(c.id)) continue;
    const partes = (c.ref ?? '').split(':');
    const cpf = partes[partes.length - 1] ?? '';
    if (!/^\d{11}$/.test(cpf)) continue; // repasse da casa (sem CPF) não é pagamento a pessoa
    // E.B.: o 4º pedaço são os 8 primeiros do id da casa. Prainha: a conta está na própria casa.
    const casaId = empresa === 'EB' ? (casaIds.find((id) => id.startsWith(partes[3] ?? '-')) ?? null) : filialPagadora.id;
    if (!casaId || !casaIds.includes(casaId)) continue;
    const valor = Number(c.valor);
    if (!(valor > 0)) continue;
    const a = porCpf.get(cpf);
    if (a) {
      a.valor = Math.round((a.valor + valor) * 100) / 100;
      a.itens.push({ contaId: c.id, valor });
    } else porCpf.set(cpf, { casaId, nome: c.fornecedor ?? cpf, cpf, conta: null, valor, itens: [{ contaId: c.id, valor }] });
  }

  const cpfs = [...porCpf.keys()];
  const inter = cpfs.length
    ? await db
        .select()
        .from(schema.contaInterFolha)
        .where(and(eq(schema.contaInterFolha.empresa, empresa), inArray(schema.contaInterFolha.cpf, cpfs)))
    : [];
  const interPor = new Map(inter.map((c) => [c.cpf, c]));
  const pagar: LinhaDecimoInter[] = [];
  const semConta: LinhaDecimoInter[] = [];
  for (const l of porCpf.values()) {
    const c = interPor.get(l.cpf);
    if (c) pagar.push({ ...l, conta: c.conta, nome: c.nome });
    else semConta.push(l);
  }
  const porNome = (a: LinhaDecimoInter, b: LinhaDecimoInter) => a.nome.localeCompare(b.nome);
  return { pagar: pagar.sort(porNome), semConta: semConta.sort(porNome) };
}

/**
 * Contas do 13º (em aberto) que vão no ARQUIVO de folha do Inter — mesma regra
 * de `linhasDecimoTerceiroInter`: conta da pessoa (ref termina no CPF), na
 * empresa que paga a folha, com conta Inter dessa empresa no próprio CPF.
 *
 * Dono 30/11/2026: "ou você vai mandar um arquivo [...] ou vai gerar
 * individualmente [...] paga lá e paga aí. Vai pagar 2 vezes". Um caminho só
 * por pessoa: quem está no arquivo NÃO tem Pix individual no Pagar por Pix (a
 * tela esconde o botão e a rota recusa). Quem não tem conta Inter fica fora
 * daqui e continua no Pix individual.
 */
export async function decimoNoArquivoDasContas(contaIds: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (contaIds.length === 0) return out;
  const lista = sql.join(
    contaIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = (await db.execute(sql`
    SELECT cp.id::text AS id
      FROM conta_pagar cp
      JOIN filial fi ON fi.id = cp.filial_id
     WHERE cp.id IN (${lista})
       AND cp.data_pagamento IS NULL
       AND cp.data_delete IS NULL
       AND cp.codigo_referencia ~ ':[0-9]{11}$'
       AND (
             (fi.cnpj = ${PAGADOR_FOLHA.EB.cnpj} AND cp.codigo_referencia LIKE 'd13e:%'
              AND EXISTS (SELECT 1 FROM conta_inter_folha ci
                           WHERE ci.empresa = 'EB' AND ci.cpf = right(cp.codigo_referencia, 11)))
          OR (fi.cnpj = ${PAGADOR_FOLHA.PRAINHA.cnpj}
              AND cp.codigo_referencia ~ ${`^d13:[0-9]+:[0-9]+:${PAGADOR_FOLHA.PRAINHA.cnpj}:`}
              AND EXISTS (SELECT 1 FROM conta_inter_folha ci
                           WHERE ci.empresa = 'PRAINHA' AND ci.cpf = right(cp.codigo_referencia, 11)))
       )
  `)) as unknown as Array<{ id: string }>;
  for (const r of rows) out.add(r.id);
  return out;
}

/**
 * Conta do Inter da empresa que paga a folha, pra vir PREENCHIDA no arquivo
 * (dono 30/11/2026: "não tem a conta já? pq não já vem preenchido???").
 * Vem do retorno do próprio Inter no último Pix pago por essa empresa
 * (`transacaoPix.contaCorrente` = conta de origem). Sem Pix ainda, devolve ''
 * e o campo fica pra digitar, como era.
 */
export async function contaInterDoPagador(empresa: EmpresaFolha): Promise<string> {
  try {
    const rows = (await db.execute(sql`
      SELECT p.retorno->'transacaoPix'->>'contaCorrente' AS conta
        FROM pix_pagamento p
        JOIN filial fi ON fi.id = p.filial_id
       WHERE fi.cnpj = ${PAGADOR_FOLHA[empresa].cnpj}
         AND coalesce(p.retorno->'transacaoPix'->>'contaCorrente', '') <> ''
       ORDER BY p.criado_em DESC
       LIMIT 1
    `)) as unknown as Array<{ conta: string | null }>;
    const d = (rows[0]?.conta ?? '').replace(/\D/g, '').replace(/^0+/, '');
    return d.length >= 2 ? `${d.slice(0, -1)}-${d.slice(-1)}` : '';
  } catch {
    return '';
  }
}
