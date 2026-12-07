// Trava do ARQUIVO de salário do Inter (dono 07/12/2026: "para não pagar 2
// vezes"; "eu só preciso pagar os funcionários pela folha gerada pela empresa
// que ele está cadastrado"). Igual ao 13º (pagamento-decimo-travas): gerar o
// arquivo em Folha mensal → Pagamentos registra quem foi nele
// (folha_arquivo_lote, tipo 'salario', ano + parcela = mês). Enquanto o arquivo
// está GERADO ou ENVIADO, a conta do salário dessa pessoa não recebe Pix pelo
// Pagar por Pix. Sai da trava quando a conta recebe a baixa ("✓ Paguei no Inter")
// ou quando o dono descarta o arquivo ("Não enviei").
//
// A conta do salário de cada linha do arquivo: `fe:<comp>:<casa8>:<CPF>` (a E.B.
// paga a pessoa) ou `fc:<comp>:<CNPJ>:<CPF>` na casa (empresa da casa paga
// direto). Prende as duas, qualquer que seja o arquivo: a Edjane é registrada na
// Prainha Turismo e vai no arquivo da Prainha, mas o salário dela foi lançado
// pela E.B. (fe) — sem isso ela recebia pelo arquivo e pelo Pix da E.B.

import { db, schema } from '@concilia/db';
import { and, eq, sql } from 'drizzle-orm';
import type { ItemLoteFolha } from '@concilia/db/schema';
import { PAGADOR_FOLHA, type EmpresaFolha } from '@/lib/rh/arquivo-pagamento-folha';

type Exec = Pick<typeof db, 'execute'>;
const listaUuid = (ids: string[]) => sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `);
const listaTexto = (ids: string[]) => sql.join(ids.map((id) => sql`${id}`), sql`, `);

export interface LinhaArquivoSalario {
  casaId: string;
  nome: string;
  cpf: string;
  valor: number;
}

export type ResultadoArquivoSalario =
  | { ok: true }
  | { ok: false; erro: string };

/** Filial da empresa que paga (E.B. Serviços ou a casa com o CNPJ da Prainha Turismo). */
async function filialDoPagador(empresa: EmpresaFolha, exec: Exec = db): Promise<string | null> {
  const rows = (await exec.execute(sql`
    SELECT id::text AS id FROM filial WHERE regexp_replace(coalesce(cnpj,''), '\\D', '', 'g') = ${PAGADOR_FOLHA[empresa].cnpj} LIMIT 1
  `)) as unknown as Array<{ id: string }>;
  return rows[0]?.id ?? null;
}

/** Contas de salário (abertas ou pagas) de cada linha do arquivo. */
async function contasDasLinhas(comp: string, linhas: LinhaArquivoSalario[], exec: Exec) {
  if (linhas.length === 0) return [];
  const cpfs = [...new Set(linhas.map((l) => l.cpf))];
  const rows = (await exec.execute(sql`
    SELECT id::text AS id, filial_id::text AS filial, codigo_referencia AS ref, valor::text AS valor,
           data_pagamento::text AS pago
      FROM conta_pagar
     WHERE data_delete IS NULL AND origem = 'FOLHA'
       AND split_part(codigo_referencia, ':', 1) IN ('fe', 'fc')
       AND split_part(codigo_referencia, ':', 2) = ${comp}
       AND split_part(codigo_referencia, ':', 4) IN (${listaTexto(cpfs)})
  `)) as unknown as Array<{ id: string; filial: string; ref: string; valor: string; pago: string | null }>;
  return linhas.map((l) => ({
    linha: l,
    contas: rows.filter((r) => {
      const [tipo, , meio, cpf] = r.ref.split(':');
      if (cpf !== l.cpf) return false;
      return tipo === 'fe' ? meio === l.casaId.slice(0, 8) : r.filial === l.casaId;
    }),
  }));
}

/**
 * Antes de soltar o arquivo: cada pessoa tem o salário lançado, ninguém já foi
 * pago (Pix, em mãos, outro arquivo) e o arquivo fica registrado. Recusa = não
 * sai arquivo nenhum.
 */
export async function registrarArquivoSalario(d: {
  empresa: EmpresaFolha;
  comp: string;
  dataDebito: string;
  linhas: LinhaArquivoSalario[];
  usuario: { id: string; email?: string | null };
}): Promise<ResultadoArquivoSalario> {
  const pagadorId = await filialDoPagador(d.empresa);
  if (!pagadorId) return { ok: false, erro: `Não achei a filial da ${PAGADOR_FOLHA[d.empresa].curto}.` };
  const [ano, mes] = d.comp.split('-').map(Number) as [number, number];
  return db.transaction(async (tx): Promise<ResultadoArquivoSalario> => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'folha_salario:' + d.comp}))`);
    const porLinha = await contasDasLinhas(d.comp, d.linhas, tx);

    const semConta = porLinha.filter((p) => p.contas.length === 0).map((p) => p.linha.nome);
    if (semConta.length) {
      return {
        ok: false,
        erro: `Salário ainda não lançado de: ${semConta.join(', ')}. Lance a folha (Folha mensal → Lançar) antes de gerar o arquivo — sem a conta, nada impede o Pix de pagar de novo.`,
      };
    }
    const pagos = porLinha.filter((p) => p.contas.some((c) => c.pago)).map((p) => p.linha.nome);
    if (pagos.length) {
      return {
        ok: false,
        erro: `Já consta PAGO o salário de: ${pagos.join(', ')}. O arquivo pagaria de novo. Tire essa casa do arquivo ou confira o pagamento.`,
      };
    }
    const ids = porLinha.flatMap((p) => p.contas.map((c) => c.id));
    const emMaos = (await tx.execute(sql`
      SELECT 1 FROM pagamento_em_maos WHERE conta_pagar_id IN (${listaUuid(ids)}) LIMIT 1
    `)) as unknown as unknown[];
    if (emMaos.length) return { ok: false, erro: 'Alguém do arquivo está marcado pra receber EM MÃOS. Desfaça a marca antes.' };
    const emPix = (await tx.execute(sql`
      SELECT 1 FROM pix_pagamento p, jsonb_array_elements(p.conta_ids) e
       WHERE (p.status IN ('ENVIANDO','APROVACAO','AGENDADO') OR (p.status = 'PAGO' AND p.baixado_em IS NULL))
         AND e->>'id' IN (${listaTexto(ids)}) LIMIT 1
    `)) as unknown as unknown[];
    if (emPix.length) return { ok: false, erro: 'Alguém do arquivo tem Pix enviado esperando o banco. O arquivo pagaria de novo.' };

    const itens: ItemLoteFolha[] = porLinha.flatMap((p) =>
      p.contas.map((c) => ({ contaId: c.id, nome: p.linha.nome, valor: Number(c.valor) })),
    );
    const total = Math.round(d.linhas.reduce((t, l) => t + l.valor, 0) * 100) / 100;

    // Alguém já num arquivo ativo: o mesmo arquivo baixado de novo reaproveita o registro;
    // arquivo diferente com a mesma pessoa = descartar o antigo antes.
    const ativos = await lotesSalarioAtivos(d.comp, tx);
    const comAlguem = ativos.filter((l) => l.itens.some((i) => ids.includes(i.contaId)));
    if (comAlguem.length) {
      const mesmo =
        comAlguem.length === 1 &&
        comAlguem[0]!.empresa === d.empresa &&
        comAlguem[0]!.itens.length === itens.length &&
        comAlguem[0]!.itens.every((i) => ids.includes(i.contaId));
      if (!mesmo) {
        return {
          ok: false,
          erro: 'Já existe um arquivo de salário deste mês com parte destas pessoas. Em "Arquivos gerados", marque se enviou ou descarte antes de gerar outro.',
        };
      }
      if (comAlguem[0]!.status === 'ENVIADO') {
        return { ok: false, erro: 'Este arquivo já foi marcado como ENVIADO ao Inter. Gerar de novo pagaria duas vezes.' };
      }
      await tx
        .update(schema.folhaArquivoLote)
        .set({ dataDebito: d.dataDebito, atualizadoEm: new Date(), atualizadoPor: d.usuario.email ?? d.usuario.id })
        .where(eq(schema.folhaArquivoLote.id, comAlguem[0]!.id));
      return { ok: true };
    }
    await tx.insert(schema.folhaArquivoLote).values({
      filialId: pagadorId,
      empresa: d.empresa,
      tipo: 'salario',
      ano,
      parcela: mes,
      dataDebito: d.dataDebito,
      itens,
      total: total.toFixed(2),
      usuarioId: d.usuario.id,
      usuarioEmail: d.usuario.email ?? null,
    });
    return { ok: true };
  });
}

export interface LoteSalario {
  id: string;
  empresa: EmpresaFolha;
  status: 'GERADO' | 'ENVIADO';
  dataDebito: string | null;
  itens: ItemLoteFolha[];
  total: number;
  quando: string;
  quem: string | null;
  abertos: number;
}

/** Arquivos de salário do mês GERADOS/ENVIADOS que ainda têm alguém em aberto. */
export async function lotesSalarioAtivos(comp: string, exec: Exec = db): Promise<LoteSalario[]> {
  const [ano, mes] = comp.split('-').map(Number) as [number, number];
  const rows = (await exec.execute(sql`
    SELECT l.id::text AS id, l.empresa, l.status, l.data_debito::text AS data_debito, l.itens, l.total::text AS total,
           l.usuario_email AS quem, to_char(l.criado_em at time zone 'America/Sao_Paulo', 'DD/MM HH24:MI') AS quando,
           (SELECT count(*) FROM jsonb_array_elements(l.itens) e
              JOIN conta_pagar cp ON cp.id = (e->>'contaId')::uuid
             WHERE cp.data_pagamento IS NULL AND cp.data_delete IS NULL)::int AS abertos
      FROM folha_arquivo_lote l
     WHERE l.tipo = 'salario' AND l.ano = ${ano} AND l.parcela = ${mes} AND l.status IN ('GERADO','ENVIADO')
     ORDER BY l.criado_em DESC
  `)) as unknown as Array<{ id: string; empresa: EmpresaFolha; status: 'GERADO' | 'ENVIADO'; data_debito: string | null; itens: ItemLoteFolha[]; total: string; quem: string | null; quando: string; abertos: number }>;
  return rows
    .filter((r) => r.abertos > 0)
    .map((r) => ({ id: r.id, empresa: r.empresa, status: r.status, dataDebito: r.data_debito, itens: r.itens, total: Number(r.total), quando: r.quando, quem: r.quem, abertos: r.abertos }));
}

/** Contas (dentre estas) que estão num arquivo de salário GERADO/ENVIADO e seguem abertas. */
export async function salarioNoArquivoDasContas(contaIds: string[], exec: Exec = db): Promise<Set<string>> {
  if (contaIds.length === 0) return new Set();
  const rows = (await exec.execute(sql`
    SELECT DISTINCT e->>'contaId' AS id
      FROM folha_arquivo_lote l, jsonb_array_elements(l.itens) e
     WHERE l.tipo = 'salario' AND l.status IN ('GERADO','ENVIADO') AND e->>'contaId' IN (${listaTexto(contaIds)})
  `)) as unknown as Array<{ id: string }>;
  return new Set(rows.map((r) => r.id));
}

/** Motivo pra NÃO mandar Pix destas contas; null = pode. */
export async function travaSalario(contaIds: string[], exec: Exec = db): Promise<string | null> {
  const presas = await salarioNoArquivoDasContas(contaIds, exec);
  if (presas.size === 0) return null;
  return 'Este salário está num arquivo de folha do Inter já gerado (Folha mensal → Pagamentos). Se o arquivo não foi enviado, descarte-o lá antes.';
}

/** Dono responde sobre o arquivo: ENVIADO (subiu no Inter) ou DESCARTADO (não enviou). */
export async function marcarArquivoSalario(id: string, status: 'ENVIADO' | 'DESCARTADO', usuario: string): Promise<boolean> {
  const r = await db
    .update(schema.folhaArquivoLote)
    .set({ status, atualizadoEm: new Date(), atualizadoPor: usuario })
    .where(and(eq(schema.folhaArquivoLote.id, id), eq(schema.folhaArquivoLote.tipo, 'salario'), sql`${schema.folhaArquivoLote.status} IN ('GERADO','ENVIADO')`))
    .returning({ id: schema.folhaArquivoLote.id });
  return r.length > 0;
}
