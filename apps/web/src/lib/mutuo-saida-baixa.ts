// Baixa AUTOMÁTICA da entrega do empréstimo (mútuo) pelo extrato — dono,
// 09/12/2026 (mútuo nº 7: a E.B. mandou os 2.000 ao Bar no Pix interno de 07/12,
// a caixinha "o dinheiro já saiu" ficou desmarcada e a conta "Empréstimo (mútuo)
// nº 7 — para Prainha Bar" ficou aberta no Pagar por Pix da E.B., como se a E.B.
// devesse ao Bar: "Se é o prainha bar que está devendo a EB, não pode aparecer em
// EB esse pagamento").
//
// O jeito de antes continua: marcar "já saiu" ao lançar, ou "Paguei no Inter: dar
// baixa" na conta. Isto só pega a conta de saída que ficou aberta e já tem prova
// nas DUAS pontas:
//   - débito do valor exato no extrato de quem emprestou (E.B.: extrato_empresa;
//     casas: lancamento_banco), de 1 dia antes até 5 dias depois da data do mútuo;
//   - crédito do mesmo valor no extrato de quem recebeu, a até 1 dia do débito;
//   - o débito ainda não serviu outra baixa (mesma marca `[extrato:<data>:<centavos>:…]`
//     do "achar no extrato", contada do mesmo jeito).
// Sem extrato de algum dos lados (a Lelis ainda não tem), não mexe. Não faz Pix
// nem manda nada ao banco: só registra o que o extrato já mostra, e a baixa pode
// ser estornada na conta como qualquer outra.

import { db, schema } from '@concilia/db';
import { sql } from 'drizzle-orm';
import { recalcularAgregado } from '@/lib/conta-pagar-baixa';
import { hojeBr } from '@/lib/datas';

const EB = '69717762-31ef-4134-9b0c-6e1cd6e56d01';

function somarDias(ymd: string, n: number): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

type Mov = { d: string; n: number };

/** Movimentos de valor exato por dia, do extrato importado da empresa. */
async function movimentosPorDia(filialId: string, tipo: 'D' | 'C', centavos: number, ini: string, fim: string) {
  const rows = (filialId === EB
    ? await db.execute(sql`
        SELECT data_movimento::text AS d, count(*)::int AS n FROM extrato_empresa
        WHERE empresa = 'EB' AND tipo = ${tipo} AND round(abs(valor) * 100) = ${centavos}
          AND data_movimento BETWEEN ${ini}::date AND ${fim}::date
        GROUP BY 1`)
    : await db.execute(sql`
        SELECT data_movimento::text AS d, count(*)::int AS n FROM lancamento_banco
        WHERE filial_id = ${filialId} AND tipo = ${tipo} AND round(abs(valor) * 100) = ${centavos}
          AND data_movimento BETWEEN ${ini}::date AND ${fim}::date
        GROUP BY 1`)) as unknown as Mov[];
  return new Map(rows.map((r) => [r.d, r.n]));
}

/** Essa empresa tem extrato importado recente? Sem extrato, não dá pra provar nada. */
async function temExtrato(filialId: string): Promise<boolean> {
  const desde = somarDias(hojeBr(), -15);
  const [r] = (filialId === EB
    ? await db.execute(sql`SELECT EXISTS (SELECT 1 FROM extrato_empresa WHERE empresa = 'EB' AND data_movimento >= ${desde}::date) AS ok`)
    : await db.execute(sql`SELECT EXISTS (SELECT 1 FROM lancamento_banco WHERE filial_id = ${filialId} AND data_movimento >= ${desde}::date) AS ok`)) as unknown as { ok: boolean }[];
  return !!r?.ok;
}

export interface ResultadoSaidaMutuo {
  numero: number;
  valor: number;
  baixou: boolean;
  dataDebito?: string;
  motivo?: string;
}

export async function baixarSaidasDeMutuoPeloExtrato(): Promise<{ pendentes: number; resultados: ResultadoSaidaMutuo[] }> {
  const hoje = hojeBr();
  const pendentes = (await db.execute(sql`
    SELECT m.numero, m.valor::text AS valor, m.data::text AS data, m.criado_por,
           m.filial_credora_id AS credora, m.filial_devedora_id AS devedora,
           cs.id AS conta_id, cs.valor::text AS valor_conta
    FROM mutuo m
    JOIN conta_pagar cs ON cs.id = m.conta_saida_id
    WHERE m.status = 'ATIVO'
      AND cs.data_delete IS NULL
      AND cs.data_pagamento IS NULL
      AND NOT EXISTS (SELECT 1 FROM conta_pagar_baixa b WHERE b.conta_pagar_id = cs.id)
      AND m.data >= (${hoje}::date - 60)
    ORDER BY m.data, m.numero`)) as unknown as Array<{
    numero: number;
    valor: string;
    data: string;
    criado_por: string;
    credora: string;
    devedora: string;
    conta_id: string;
    valor_conta: string;
  }>;

  const resultados: ResultadoSaidaMutuo[] = [];
  for (const p of pendentes) {
    const valor = Number(p.valor);
    const centavos = Math.round(valor * 100);
    if (Math.round(Number(p.valor_conta) * 100) !== centavos) {
      resultados.push({ numero: p.numero, valor, baixou: false, motivo: 'valor da conta difere do mútuo' });
      continue;
    }
    if (!(await temExtrato(p.credora)) || !(await temExtrato(p.devedora))) {
      resultados.push({ numero: p.numero, valor, baixou: false, motivo: 'sem extrato de um dos lados' });
      continue;
    }
    const ini = somarDias(p.data, -1);
    const fimBruto = somarDias(p.data, 5);
    const fim = fimBruto > hoje ? hoje : fimBruto;
    if (ini > hoje) continue;

    const debitos = await movimentosPorDia(p.credora, 'D', centavos, ini, fim);
    const creditos = await movimentosPorDia(p.devedora, 'C', centavos, somarDias(ini, -1), somarDias(fim, 1));
    const usados = (await db.execute(sql`
      SELECT substring(observacao from '\\[extrato:(\\d{4}-\\d{2}-\\d{2}):') AS d,
             count(DISTINCT substring(observacao from '\\[extrato:[^\\]]+\\]'))::int AS n
      FROM conta_pagar_baixa
      WHERE filial_id = ${p.credora}
        AND observacao LIKE ${`%[extrato:%:${centavos}:%`}
      GROUP BY 1`)) as unknown as { d: string | null; n: number }[];
    const usadoDia = new Map(usados.filter((u) => u.d).map((u) => [u.d!, u.n]));

    // o dia do mútuo primeiro, depois os seguintes, por fim a véspera
    const dias: string[] = [];
    for (let i = 0; i <= 5; i++) dias.push(somarDias(p.data, i));
    dias.push(somarDias(p.data, -1));
    const dia = dias.find((d) => {
      if (d < ini || d > fim) return false;
      const livres = (debitos.get(d) ?? 0) - (usadoDia.get(d) ?? 0);
      if (livres <= 0) return false;
      return [somarDias(d, -1), d, somarDias(d, 1)].some((c) => (creditos.get(c) ?? 0) > 0);
    });
    if (!dia) {
      resultados.push({ numero: p.numero, valor, baixou: false, motivo: 'sem débito e crédito do valor nos extratos' });
      continue;
    }

    const marca = `[extrato:${dia}:${centavos}:${crypto.randomUUID().slice(0, 8)}]`;
    const ok = await db.transaction(async (tx) => {
      // conta ainda aberta? (outra baixa pode ter entrado no meio)
      const [aberta] = (await tx.execute(sql`
        SELECT 1 AS x FROM conta_pagar c
        WHERE c.id = ${p.conta_id} AND c.data_delete IS NULL AND c.data_pagamento IS NULL
          AND NOT EXISTS (SELECT 1 FROM conta_pagar_baixa b WHERE b.conta_pagar_id = c.id)
        FOR UPDATE`)) as unknown as { x: number }[];
      if (!aberta) return false;
      await tx.insert(schema.contaPagarBaixa).values({
        filialId: p.credora,
        contaPagarId: p.conta_id,
        data: dia,
        valor: valor.toFixed(2),
        observacao: `Mútuo nº ${p.numero}: dinheiro entregue — achado no extrato das duas empresas (baixa automática) ${marca}`,
        criadoPor: p.criado_por,
      });
      await recalcularAgregado(p.conta_id, valor, tx);
      return true;
    });
    resultados.push(ok
      ? { numero: p.numero, valor, baixou: true, dataDebito: dia }
      : { numero: p.numero, valor, baixou: false, motivo: 'conta baixada no meio do caminho' });
  }
  return { pendentes: pendentes.length, resultados };
}
