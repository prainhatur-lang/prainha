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
import { and, eq, inArray, isNull, like } from 'drizzle-orm';
import { PAGADOR_FOLHA, type EmpresaFolha } from '@/lib/rh/arquivo-pagamento-folha';

export interface LinhaDecimoInter {
  /** Casa onde a pessoa trabalha (id inteiro quando dá pra achar pelo prefixo). */
  casaId: string | null;
  nome: string;
  cpf: string;
  /** Conta Inter (conta_inter_folha); null = não tem. */
  conta: string | null;
  valor: number;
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

  const porCpf = new Map<string, LinhaDecimoInter>();
  for (const c of contas) {
    const partes = (c.ref ?? '').split(':');
    const cpf = partes[partes.length - 1] ?? '';
    if (!/^\d{11}$/.test(cpf)) continue; // repasse da casa (sem CPF) não é pagamento a pessoa
    // E.B.: o 4º pedaço são os 8 primeiros do id da casa. Prainha: a conta está na própria casa.
    const casaId = empresa === 'EB' ? (casaIds.find((id) => id.startsWith(partes[3] ?? '-')) ?? null) : filialPagadora.id;
    if (!casaId || !casaIds.includes(casaId)) continue;
    const valor = Number(c.valor);
    if (!(valor > 0)) continue;
    const a = porCpf.get(cpf);
    if (a) a.valor = Math.round((a.valor + valor) * 100) / 100;
    else porCpf.set(cpf, { casaId, nome: c.fornecedor ?? cpf, cpf, conta: null, valor });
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
