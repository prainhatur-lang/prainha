// Travas do pagamento do 13º (dono 30/11/2026: "preciso estruturar isso para
// evitar pagamentos errados"). UMA pessoa, UM caminho por vez:
//   - quem está num arquivo de folha GERADO ou ENVIADO não recebe Pix até o dono
//     descartar o arquivo (ou validar o débito);
//   - quem recebe em mãos não vai em Pix nem em arquivo;
//   - a E.B./Lelis só paga a pessoa depois que a casa repassou;
//   - arquivo gerado antes deste registro existir: o dono responde se enviou.
// Vale no servidor (rota do Pix e rota do arquivo), não só na tela.

import { db, schema } from '@concilia/db';
import { eq, sql } from 'drizzle-orm';
import type { ItemLoteFolha } from '@concilia/db/schema';
import { PAGADOR_FOLHA, type EmpresaFolha } from '@/lib/rh/arquivo-pagamento-folha';

type Exec = Pick<typeof db, 'execute'>;

/** Arquivos gerados antes do registro (o da Prainha Turismo, 30/11/2026 17:55). O da E.B. o dono já disse "Não enviei". */
const ARQUIVO_SEM_REGISTRO: Array<{ empresa: EmpresaFolha; ano: number; parcela: number; geradoEm: string }> = [
  { empresa: 'PRAINHA', ano: 2026, parcela: 1, geradoEm: '2026-11-30' },
];

export interface LoteDecimo {
  id: string;
  status: 'GERADO' | 'ENVIADO';
  dataDebito: string | null;
  itens: ItemLoteFolha[];
  total: number;
  quando: string;
  quem: string | null;
  /** Contas do arquivo que ainda estão em aberto. */
  abertos: Set<string>;
}

const listaUuid = (ids: string[]) => sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `);
const listaTexto = (ids: string[]) => sql.join(ids.map((id) => sql`${id}`), sql`, `);

/** A mesma trava do Pix: arquivo, em mãos e Pix da mesma empresa não andam ao mesmo tempo. */
export async function travarPagamentos(filialId: string, tx: Exec): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'pix_pagamento:' + filialId}))`);
}

/** Contas presas num Pix sem desfecho (mesma regra da rota do Pix), lidas na transação. */
export async function contasEmPix(filialId: string, contaIds: string[], exec: Exec = db): Promise<Set<string>> {
  if (contaIds.length === 0) return new Set();
  const rows = (await exec.execute(sql`
    SELECT e->>'id' AS id FROM pix_pagamento p, jsonb_array_elements(p.conta_ids) e
     WHERE p.filial_id = ${filialId}::uuid
       AND (p.status IN ('ENVIANDO','APROVACAO','AGENDADO') OR (p.status = 'PAGO' AND p.baixado_em IS NULL))
       AND e->>'id' IN (${listaTexto(contaIds)})
  `)) as unknown as Array<{ id: string }>;
  return new Set(rows.map((r) => r.id));
}

export async function contasEmMaos(contaIds: string[], exec: Exec = db): Promise<Set<string>> {
  if (contaIds.length === 0) return new Set();
  const rows = (await exec.execute(sql`
    SELECT conta_pagar_id::text AS id FROM pagamento_em_maos WHERE conta_pagar_id IN (${listaUuid(contaIds)})
  `)) as unknown as Array<{ id: string }>;
  return new Set(rows.map((r) => r.id));
}

/** Arquivo gerado/enviado que ainda tem alguém em aberto. */
export async function loteAtivo(filialId: string, ano: number, parcela: number, exec: Exec = db): Promise<LoteDecimo | null> {
  const rows = (await exec.execute(sql`
    SELECT l.id::text AS id, l.status, l.data_debito::text AS data_debito, l.itens, l.total::text AS total,
           l.usuario_email AS quem, to_char(l.criado_em at time zone 'America/Sao_Paulo', 'DD/MM HH24:MI') AS quando,
           (SELECT coalesce(jsonb_agg(cp.id::text), '[]'::jsonb)
              FROM jsonb_array_elements(l.itens) e
              JOIN conta_pagar cp ON cp.id = (e->>'contaId')::uuid
             WHERE cp.data_pagamento IS NULL AND cp.data_delete IS NULL) AS abertos
      FROM folha_arquivo_lote l
     WHERE l.filial_id = ${filialId}::uuid AND l.tipo = 'decimo' AND l.ano = ${ano} AND l.parcela = ${parcela}
       AND l.status IN ('GERADO','ENVIADO')
     ORDER BY l.criado_em DESC
  `)) as unknown as Array<{ id: string; status: 'GERADO' | 'ENVIADO'; data_debito: string | null; itens: ItemLoteFolha[]; total: string; quem: string | null; quando: string; abertos: string[] }>;
  const r = rows.find((x) => x.abertos.length > 0);
  if (!r) return null;
  return { id: r.id, status: r.status, dataDebito: r.data_debito, itens: r.itens, total: Number(r.total), quando: r.quando, quem: r.quem, abertos: new Set(r.abertos) };
}

/** Saiu arquivo antes do registro e o dono ainda não disse se foi enviado? Devolve o dia em que ele foi gerado. */
export async function arquivoSemResposta(empresa: EmpresaFolha, ano: number, parcela: number, exec: Exec = db): Promise<string | null> {
  const a = ARQUIVO_SEM_REGISTRO.find((x) => x.empresa === empresa && x.ano === ano && x.parcela === parcela);
  if (!a) return null;
  const rows = (await exec.execute(sql`
    SELECT 1 FROM folha_arquivo_lote WHERE empresa = ${empresa} AND tipo = 'decimo' AND ano = ${ano} AND parcela = ${parcela} LIMIT 1
  `)) as unknown as unknown[];
  return rows.length ? null : a.geradoEm;
}

/** Contas da E.B./Lelis cuja casa ainda não pagou o repasse. */
export async function contasSemRepasse(contaIds: string[], exec: Exec = db): Promise<Set<string>> {
  if (contaIds.length === 0) return new Set();
  const rows = (await exec.execute(sql`
    SELECT cp.id::text AS id
      FROM conta_pagar cp
      JOIN filial fi ON fi.id = cp.filial_id
     WHERE cp.id IN (${listaUuid(contaIds)})
       AND cp.codigo_referencia ~ '^d13e:[0-9]+:[0-9]+:[^:]+:[0-9]{11}$'
       AND EXISTS (
         SELECT 1 FROM conta_pagar rp
          WHERE left(rp.filial_id::text, 8) = split_part(cp.codigo_referencia, ':', 4)
            AND rp.data_pagamento IS NULL AND rp.data_delete IS NULL
            AND split_part(rp.codigo_referencia, ':', 1) = 'd13'
            AND split_part(rp.codigo_referencia, ':', 2) = split_part(cp.codigo_referencia, ':', 2)
            AND split_part(rp.codigo_referencia, ':', 3) = split_part(cp.codigo_referencia, ':', 3)
            AND split_part(rp.codigo_referencia, ':', 4) = fi.cnpj
            -- repasse por pessoa (Lelis) só prende a própria pessoa
            AND (rp.codigo_referencia !~ ':[0-9]{11}$' OR right(rp.codigo_referencia, 11) = right(cp.codigo_referencia, 11))
       )
  `)) as unknown as Array<{ id: string }>;
  return new Set(rows.map((r) => r.id));
}

export type RegistroLote = { ok: true } | { ok: false; aviso: AvisoDecimo };

/** Por que o arquivo não foi gerado (texto fixo, mostrado em 13º → Pagamentos). */
export const AVISOS_DECIMO = {
  enviado: 'Já existe um arquivo desta empresa ENVIADO ao Inter, esperando o débito. Não gerei outro: pagaria duas vezes.',
  gerado: 'Já existe um arquivo gerado com outras pessoas ou outro valor. Descarte aquele antes de gerar um novo.',
  pix: 'Alguém do arquivo tem Pix esperando o banco. Espere a resposta e gere de novo.',
  repasse: 'A casa ainda não pagou o repasse de alguém do arquivo. Primeiro o repasse, depois o arquivo.',
  responder: 'Já saiu um arquivo desta empresa antes do registro. Responda no quadro dela se ele foi enviado ao Inter.',
  debito: 'O débito do arquivo já está no extrato. Valide o lote em vez de gerar outro.',
  mudou: 'Uma conta do arquivo foi paga ou mudou agora. Confira a lista e gere de novo.',
} as const;
export type AvisoDecimo = keyof typeof AVISOS_DECIMO;

/** Registra o arquivo que está saindo (ou reaproveita o mesmo arquivo, baixado de novo). Sem registro, não há arquivo. */
export async function registrarLote(d: {
  filialId: string;
  empresa: EmpresaFolha;
  ano: number;
  parcela: number;
  dataDebito: string;
  itens: ItemLoteFolha[];
  total: number;
  usuario: { id: string; email?: string | null };
}): Promise<RegistroLote> {
  return db.transaction(async (tx): Promise<RegistroLote> => {
    await travarPagamentos(d.filialId, tx);
    if (await arquivoSemResposta(d.empresa, d.ano, d.parcela, tx)) return { ok: false, aviso: 'responder' };
    const ids = d.itens.map((i) => i.contaId);
    const abertas = (await tx.execute(sql`
      SELECT id::text AS id, valor::text AS valor FROM conta_pagar
       WHERE id IN (${listaUuid(ids)}) AND data_pagamento IS NULL AND data_delete IS NULL
    `)) as unknown as Array<{ id: string; valor: string }>;
    const valorDe = new Map(abertas.map((a) => [a.id, Number(a.valor)]));
    if (d.itens.some((i) => valorDe.get(i.contaId) !== i.valor)) return { ok: false, aviso: 'mudou' };
    if ((await contasEmMaos(ids, tx)).size) return { ok: false, aviso: 'mudou' };
    if ((await contasEmPix(d.filialId, ids, tx)).size) return { ok: false, aviso: 'pix' };
    if ((await contasSemRepasse(ids, tx)).size) return { ok: false, aviso: 'repasse' };
    const ativo = await loteAtivo(d.filialId, d.ano, d.parcela, tx);
    if (ativo) {
      if (ativo.status === 'ENVIADO') return { ok: false, aviso: 'enviado' };
      const mesmo =
        ativo.total === d.total &&
        ativo.itens.length === ids.length &&
        ativo.itens.every((i) => d.itens.some((x) => x.contaId === i.contaId && x.valor === i.valor));
      if (!mesmo) return { ok: false, aviso: 'gerado' };
      await tx
        .update(schema.folhaArquivoLote)
        .set({ dataDebito: d.dataDebito, atualizadoEm: new Date(), atualizadoPor: d.usuario.email ?? d.usuario.id })
        .where(eq(schema.folhaArquivoLote.id, ativo.id));
      return { ok: true };
    }
    await tx.insert(schema.folhaArquivoLote).values({
      filialId: d.filialId,
      empresa: d.empresa,
      ano: d.ano,
      parcela: d.parcela,
      dataDebito: d.dataDebito,
      itens: d.itens,
      total: d.total.toFixed(2),
      usuarioId: d.usuario.id,
      usuarioEmail: d.usuario.email ?? null,
    });
    return { ok: true };
  });
}

/** Motivo pra NÃO mandar Pix destas contas; null = pode. Conta que não é 13º passa direto. */
export async function travaDecimo(contaIds: string[], exec: Exec = db): Promise<string | null> {
  if (contaIds.length === 0) return null;
  const contas = (await exec.execute(sql`
    SELECT cp.id::text AS id, fi.cnpj, split_part(cp.codigo_referencia, ':', 2) AS ano, split_part(cp.codigo_referencia, ':', 3) AS parcela,
           (SELECT string_agg(ci.empresa, ',') FROM conta_inter_folha ci
             WHERE cp.codigo_referencia ~ ':[0-9]{11}$' AND ci.cpf = right(cp.codigo_referencia, 11)) AS inter,
           (split_part(cp.codigo_referencia, ':', 1) = 'd13e' OR split_part(cp.codigo_referencia, ':', 4) = fi.cnpj) AS pessoa
      FROM conta_pagar cp JOIN filial fi ON fi.id = cp.filial_id
     WHERE cp.id IN (${listaUuid(contaIds)}) AND cp.codigo_referencia ~ '^d13e?:'
  `)) as unknown as Array<{ id: string; cnpj: string; ano: string; parcela: string; inter: string | null; pessoa: boolean }>;
  if (contas.length === 0) return null;
  const ids = contas.map((c) => c.id);

  const noLote = (await exec.execute(sql`
    SELECT l.status FROM folha_arquivo_lote l, jsonb_array_elements(l.itens) e
     WHERE l.status IN ('GERADO','ENVIADO') AND e->>'contaId' IN (${listaTexto(ids)}) LIMIT 1
  `)) as unknown as Array<{ status: string }>;
  if (noLote.length) {
    return noLote[0]!.status === 'ENVIADO'
      ? 'Esta pessoa está no arquivo de folha ENVIADO ao Inter: pagaria duas vezes.'
      : 'Esta pessoa está num arquivo de folha já gerado. Em 13º → Pagamentos, diga se enviou ou descarte o arquivo.';
  }
  if ((await contasEmMaos(ids, exec)).size) return 'Esta pessoa está marcada pra receber EM MÃOS. Desfaça a marca em 13º → Pagamentos se for Pix.';
  if ((await contasSemRepasse(ids, exec)).size) return 'A casa ainda não pagou o repasse desta pessoa. Primeiro o repasse, depois o pagamento.';
  for (const c of contas) {
    const empresa = (Object.keys(PAGADOR_FOLHA) as EmpresaFolha[]).find((e) => PAGADOR_FOLHA[e].cnpj === c.cnpj);
    if (!c.pessoa || !empresa || !(c.inter ?? '').split(',').includes(empresa)) continue;
    if (await arquivoSemResposta(empresa, Number(c.ano), Number(c.parcela), exec)) {
      return 'Já saiu um arquivo de folha com esta pessoa. Em 13º → Pagamentos, valide o débito ou responda se ele foi enviado ao Inter.';
    }
  }
  return null;
}
