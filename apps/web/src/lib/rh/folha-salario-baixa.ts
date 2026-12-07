// Baixa AUTOMÁTICA do arquivo de salário do Inter pelo extrato (dono 07/12/2026:
// "consultar sempre, depois que for enviado, de tempos em tempos fazer a
// consulta para dar baixa automática").
//
// O Inter paga o arquivo de folha num débito só ("FOLHA DE PAGAMENTO"), sem
// nome. Então a baixa é do arquivo inteiro, e só com a prova do extrato — a
// mesma regra do "validar lote" do 13º:
//   - arquivo de salário registrado (folha_arquivo_lote, tipo 'salario') GERADO ou ENVIADO;
//   - no extrato da empresa que paga (E.B.: extrato_empresa; Prainha Turismo: o
//     Inter do Prainha Bar em lancamento_banco) um débito de folha com valor
//     IGUAL ao total do arquivo, do dia em que o arquivo foi gerado em diante;
//   - esse débito ainda não fechou outro arquivo;
//   - todas as contas do arquivo seguem abertas, sem baixa parcial, com o mesmo
//     valor de quando o arquivo saiu, fora de "em mãos" e sem Pix no banco.
// Qualquer coisa fora disso = não mexe (o arquivo segue na tela pra conferir à
// mão, como antes). É tudo ou nada, numa transação. Não faz Pix nem envia nada
// ao banco: só registra o que o extrato já mostra. Cada baixa pode ser estornada
// na conta, como qualquer outra.

import { db, schema } from '@concilia/db';
import { sql } from 'drizzle-orm';
import type { ItemLoteFolha } from '@concilia/db/schema';
import { recalcularAgregado } from '@/lib/conta-pagar-baixa';
import { PAGADOR_FOLHA, type EmpresaFolha } from '@/lib/rh/arquivo-pagamento-folha';
import { contasConfiguradas } from '@/lib/inter';
import { processarExtratoInterApi } from '@/lib/processadores';
import { extratoEmpresaConfigurado, sincronizarExtratoEmpresa } from '@/lib/extrato-empresa';
import { diasAtrasBr, hojeBr } from '@/lib/datas';

type Exec = Pick<typeof db, 'execute'>;
const listaTexto = (ids: string[]) => sql.join(ids.map((id) => sql`${id}`), sql`, `);
const r2 = (n: number) => Math.round(n * 100) / 100;
const reais = (n: number) => n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const br = (ymd: string) => ymd.split('-').reverse().join('/');

/** Marca gravada na observação do arquivo pago: o mesmo débito não fecha dois arquivos. */
const marcaDebito = (empresa: EmpresaFolha, id: string) => `[debito-folha ${empresa} ${id}]`;

interface LotePendente {
  id: string;
  empresa: EmpresaFolha;
  ano: number;
  mes: number;
  status: string;
  dataDebito: string | null;
  criado: string; // dia (BRT) em que o arquivo foi gerado
  itens: ItemLoteFolha[];
  total: number;
}

interface DebitoFolha {
  id: string;
  data: string;
  valor: number;
  /** id em lancamento_banco (Prainha) — liga o débito às baixas em pix_conta_vinculo */
  lancamentoBancoId: string | null;
}

export interface ResultadoBaixaSalario {
  loteId: string;
  empresa: EmpresaFolha;
  comp: string;
  total: number;
  baixou: boolean;
  contas?: number;
  debito?: { data: string; valor: number };
  motivo?: string;
}

async function filialDoPagador(empresa: EmpresaFolha, exec: Exec = db): Promise<string | null> {
  const rows = (await exec.execute(sql`
    SELECT id::text AS id FROM filial WHERE regexp_replace(coalesce(cnpj,''), '\\D', '', 'g') = ${PAGADOR_FOLHA[empresa].cnpj} LIMIT 1
  `)) as unknown as Array<{ id: string }>;
  return rows[0]?.id ?? null;
}

async function lotesPendentes(): Promise<LotePendente[]> {
  const rows = (await db.execute(sql`
    SELECT l.id::text AS id, l.empresa, l.ano, l.parcela, l.status, l.data_debito::text AS data_debito,
           (l.criado_em at time zone 'America/Sao_Paulo')::date::text AS criado, l.itens, l.total::text AS total
      FROM folha_arquivo_lote l
     WHERE l.tipo = 'salario' AND l.status IN ('GERADO','ENVIADO')
       AND l.criado_em > now() - interval '60 days'
     ORDER BY l.criado_em
  `)) as unknown as Array<{ id: string; empresa: EmpresaFolha; ano: number; parcela: number; status: string; data_debito: string | null; criado: string; itens: ItemLoteFolha[]; total: string }>;
  return rows.map((r) => ({
    id: r.id,
    empresa: r.empresa,
    ano: r.ano,
    mes: r.parcela,
    status: r.status,
    dataDebito: r.data_debito,
    criado: r.criado,
    itens: r.itens,
    total: r2(Number(r.total)),
  }));
}

/** Débitos de folha no extrato da empresa que paga, a partir de `desde`. */
async function debitosFolha(empresa: EmpresaFolha, desde: string): Promise<DebitoFolha[]> {
  if (empresa === 'EB') {
    const rows = (await db.execute(sql`
      SELECT id::text AS id, data_movimento::text AS data, valor::text AS valor
        FROM extrato_empresa
       WHERE empresa = 'EB' AND tipo = 'D' AND data_movimento >= ${desde}::date
         AND upper(coalesce(titulo,'') || ' ' || coalesce(descricao,'')) LIKE '%FOLHA DE PAGAMENT%'
       ORDER BY data_movimento, id
    `)) as unknown as Array<{ id: string; data: string; valor: string }>;
    return rows.map((r) => ({ id: r.id, data: r.data, valor: r2(Number(r.valor)), lancamentoBancoId: null }));
  }
  const filialId = await filialDoPagador(empresa);
  if (!filialId) return [];
  const rows = (await db.execute(sql`
    SELECT id::text AS id, data_movimento::text AS data, valor::text AS valor
      FROM lancamento_banco
     WHERE filial_id = ${filialId}::uuid AND tipo = 'D' AND data_movimento >= ${desde}::date
       AND upper(coalesce(descricao,'')) LIKE '%FOLHA DE PAGAMENT%'
     ORDER BY data_movimento, id
  `)) as unknown as Array<{ id: string; data: string; valor: string }>;
  return rows.map((r) => ({ id: r.id, data: r.data, valor: r2(Number(r.valor)), lancamentoBancoId: r.id }));
}

/** O débito já fechou outro arquivo (salário ou 13º)? */
async function debitoJaUsado(empresa: EmpresaFolha, d: DebitoFolha): Promise<boolean> {
  const marca = marcaDebito(empresa, d.id);
  const rows = (await db.execute(sql`
    SELECT 1 FROM folha_arquivo_lote WHERE position(${marca} in coalesce(observacao,'')) > 0
    UNION ALL
    SELECT 1 FROM pix_conta_vinculo WHERE lancamento_banco_id::text = ${d.id}
    UNION ALL
    SELECT 1 FROM conta_pagar_baixa
     WHERE data = ${d.data}::date AND observacao LIKE 'Lote de folha do Inter%'
       AND position(${'R$ ' + reais(d.valor)} in observacao) > 0
    LIMIT 1
  `)) as unknown as unknown[];
  return rows.length > 0;
}

/** Puxa o extrato recente das empresas que têm arquivo esperando baixa. */
async function sincronizarExtratos(empresas: Set<EmpresaFolha>) {
  const inicio = diasAtrasBr(3);
  const fim = hojeBr();
  const out: Record<string, string> = {};
  if (empresas.has('EB') && extratoEmpresaConfigurado('EB')) {
    try {
      await sincronizarExtratoEmpresa('EB', inicio, fim);
      out.EB = 'ok';
    } catch (e) {
      out.EB = (e as Error).message;
    }
  }
  if (empresas.has('PRAINHA')) {
    const filialId = await filialDoPagador('PRAINHA');
    const conta = contasConfiguradas().find((c) => c.filialId === filialId);
    if (filialId && conta) {
      try {
        await processarExtratoInterApi(filialId, inicio, fim, conta.cred);
        out.PRAINHA = 'ok';
      } catch (e) {
        out.PRAINHA = (e as Error).message;
      }
    }
  }
  return out;
}

async function baixarLote(l: LotePendente, d: DebitoFolha): Promise<ResultadoBaixaSalario> {
  const comp = `${l.ano}-${String(l.mes).padStart(2, '0')}`;
  const base = { loteId: l.id, empresa: l.empresa, comp, total: l.total };
  const ids = l.itens.map((i) => i.contaId);
  const obsConta = `Arquivo de salário do Inter (${String(l.mes).padStart(2, '0')}/${l.ano}) — débito de folha de ${br(d.data)} R$ ${reais(d.valor)} no extrato da ${PAGADOR_FOLHA[l.empresa].curto}, ${l.itens.length} contas; baixa automática pelo extrato`;
  try {
    const n = await db.transaction(async (tx) => {
      // Mesma trava do registro do arquivo e do Pix de cada casa das contas.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'folha_salario:' + comp}))`);
      const contas = (await tx.execute(sql`
        SELECT id::text AS id, filial_id::text AS filial, valor::text AS valor, data_pagamento::text AS pago, data_delete IS NOT NULL AS apagada
          FROM conta_pagar WHERE id::text IN (${listaTexto(ids)}) FOR UPDATE
      `)) as unknown as Array<{ id: string; filial: string; valor: string; pago: string | null; apagada: boolean }>;
      for (const f of [...new Set(contas.map((c) => c.filial))].sort()) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'pix_pagamento:' + f}))`);
      }
      const [lote] = (await tx.execute(sql`
        SELECT status FROM folha_arquivo_lote WHERE id = ${l.id}::uuid FOR UPDATE
      `)) as unknown as Array<{ status: string }>;
      if (!lote || !['GERADO', 'ENVIADO'].includes(lote.status)) throw new Error('o arquivo mudou de situação');

      const porId = new Map(contas.map((c) => [c.id, c]));
      for (const i of l.itens) {
        const c = porId.get(i.contaId);
        if (!c || c.apagada) throw new Error(`a conta de ${i.nome} foi excluída`);
        if (c.pago) throw new Error(`a conta de ${i.nome} já consta paga (${br(c.pago)}) — o arquivo pode ter pago duas vezes`);
        if (r2(Number(c.valor)) !== r2(i.valor)) throw new Error(`o valor da conta de ${i.nome} mudou depois do arquivo`);
      }
      const parcial = (await tx.execute(sql`
        SELECT 1 FROM conta_pagar_baixa WHERE conta_pagar_id::text IN (${listaTexto(ids)}) LIMIT 1
      `)) as unknown as unknown[];
      if (parcial.length) throw new Error('alguém do arquivo já tem baixa parcial');
      const emMaos = (await tx.execute(sql`
        SELECT 1 FROM pagamento_em_maos WHERE conta_pagar_id::text IN (${listaTexto(ids)}) LIMIT 1
      `)) as unknown as unknown[];
      if (emMaos.length) throw new Error('alguém do arquivo está marcado EM MÃOS');
      const emPix = (await tx.execute(sql`
        SELECT 1 FROM pix_pagamento p, jsonb_array_elements(p.conta_ids) e
         WHERE (p.status IN ('ENVIANDO','APROVACAO','AGENDADO') OR (p.status = 'PAGO' AND p.baixado_em IS NULL))
           AND e->>'id' IN (${listaTexto(ids)}) LIMIT 1
      `)) as unknown as unknown[];
      if (emPix.length) throw new Error('alguém do arquivo tem Pix pedido — pode ter recebido duas vezes');

      for (const i of l.itens) {
        const c = porId.get(i.contaId)!;
        const valor = r2(Number(c.valor));
        const [b] = await tx
          .insert(schema.contaPagarBaixa)
          .values({ filialId: c.filial, contaPagarId: c.id, data: d.data, valor: valor.toFixed(2), observacao: obsConta })
          .returning({ id: schema.contaPagarBaixa.id });
        await recalcularAgregado(c.id, valor, tx);
        if (d.lancamentoBancoId) {
          await tx.insert(schema.pixContaVinculo).values({
            filialId: c.filial,
            lancamentoBancoId: d.lancamentoBancoId,
            contaPagarBaixaId: b!.id,
            contaPagarId: c.id,
            criouBaixa: true,
          });
        }
      }
      await tx.execute(sql`
        UPDATE folha_arquivo_lote
           SET status = 'PAGO', atualizado_em = now(), atualizado_por = 'baixa automática (extrato)',
               observacao = trim(coalesce(observacao,'') || ' ' || ${`${marcaDebito(l.empresa, d.id)} Pago pelo débito de folha de ${br(d.data)} R$ ${reais(d.valor)} — baixa automática.`})
         WHERE id = ${l.id}::uuid
      `);
      return l.itens.length;
    });
    return { ...base, baixou: true, contas: n, debito: { data: d.data, valor: d.valor } };
  } catch (e) {
    return { ...base, baixou: false, debito: { data: d.data, valor: d.valor }, motivo: (e as Error).message };
  }
}

/**
 * Procura, para cada arquivo de salário GERADO/ENVIADO, o débito de folha do
 * mesmo valor no extrato e dá a baixa. `sincronizar` puxa antes o extrato
 * recente do Inter das empresas que têm arquivo esperando.
 */
export async function baixarArquivosSalarioPeloExtrato(opts: { sincronizar?: boolean } = {}) {
  const lotes = await lotesPendentes();
  if (lotes.length === 0) return { lotes: 0, extrato: {}, resultados: [] as ResultadoBaixaSalario[] };
  const extrato = opts.sincronizar ? await sincronizarExtratos(new Set(lotes.map((l) => l.empresa))) : {};
  const resultados: ResultadoBaixaSalario[] = [];
  const usadosAgora = new Set<string>();
  for (const l of lotes) {
    const comp = `${l.ano}-${String(l.mes).padStart(2, '0')}`;
    const desde = l.criado;
    const ate = diasDepois(l.dataDebito && l.dataDebito > l.criado ? l.dataDebito : l.criado, 10);
    const candidatos = (await debitosFolha(l.empresa, desde)).filter((d) => d.data <= ate && d.valor === l.total && !usadosAgora.has(d.id));
    let escolhido: DebitoFolha | null = null;
    for (const d of candidatos) {
      if (!(await debitoJaUsado(l.empresa, d))) {
        escolhido = d;
        break;
      }
    }
    if (!escolhido) {
      resultados.push({ loteId: l.id, empresa: l.empresa, comp, total: l.total, baixou: false, motivo: `sem débito de folha de R$ ${reais(l.total)} no extrato desde ${br(desde)}` });
      continue;
    }
    const r = await baixarLote(l, escolhido);
    if (r.baixou) usadosAgora.add(escolhido.id);
    resultados.push(r);
  }
  return { lotes: lotes.length, extrato, resultados };
}

function diasDepois(ymd: string, n: number): string {
  const [a, m, d] = ymd.split('-').map(Number) as [number, number, number];
  const t = new Date(Date.UTC(a, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}
