// Relatório do pagamento do 13º (dono 30/11/2026: "preciso ver na tela o arquivo,
// o envio e confirmação de todos pagamentos junto com comprovantes" / "tem que ter
// a minha validação, preciso ver o que está acontecendo, ter relatório").
//
// A ordem do pagamento, que a tela mostra de cima pra baixo:
//   1. A casa onde a pessoa trabalha REPASSA para a empresa que registra (E.B. ou
//      Lelis): conta `d13:<ano>:<parcela>:<cnpj da empresa>[:…]` na casa.
//   2. A empresa paga cada pessoa — pelo arquivo de folha do Inter (quem tem conta
//      Inter no próprio CPF) ou por Pix na chave cadastrada:
//        `d13e:<ano>:<parcela>:<casa 8>:<cpf>`           na E.B. / Lelis
//        `d13:<ano>:<parcela>:<cnpj da casa>:<cpf>`      registrado na própria casa
//   3. O banco confirma: o lote aparece no extrato como um débito só ("FOLHA DE
//      PAGAMENTO"); o Pix, pelo status do Inter.
//
// Só leitura: não lança, não dá baixa, não faz Pix.

import { db, schema } from '@concilia/db';
import { and, eq, gte, inArray, isNull, like, sql } from 'drizzle-orm';
import { origemInterDasBaixas } from '@/lib/comprovante-inter';
import { PAGADOR_FOLHA, type EmpresaFolha } from '@/lib/rh/arquivo-pagamento-folha';
import { contasEmPixAberto } from '@/lib/pix-pagamento';
import { arquivoSemResposta, contasEmMaos, contasSemRepasse, loteAtivo, type LoteDecimo } from '@/lib/rh/pagamento-decimo-travas';

export interface BaixaDecimo {
  id: string;
  data: string;
  valor: number;
  observacao: string | null;
  /** Tem comprovante do Inter na tela da conta (Pix pelo sistema, Pix do extrato, boleto). */
  comprovante: boolean;
  /** Pix enviado pelo sistema: status e identificador do Inter. */
  pix: { status: string; statusInter: string | null; endToEndId: string | null; quem: string | null; quando: string } | null;
}

export interface ContaDecimo {
  id: string;
  filialId: string;
  fornecedorId: string | null;
  descricao: string;
  favorecido: string;
  valor: number;
  vencimento: string;
  pagoEm: string | null;
  baixas: BaixaDecimo[];
}

export interface PessoaDecimo extends ContaDecimo {
  cpf: string;
  /** Casa onde a pessoa trabalha. */
  casaId: string | null;
  /** Conta Inter no próprio CPF (entra no arquivo de folha). */
  contaInter: string | null;
  temChavePix: boolean;
  caminho: 'arquivo' | 'pix' | 'sem_destino';
  /** Já está num Pix do sistema sem desfecho (esperando aprovação, sem resposta do banco…): não vai no arquivo. */
  emPix: boolean;
  /** Recebe em mãos: fora do Pix e do arquivo. */
  emMaos: boolean;
  /** Onde o pagamento está AGORA — um estado só por pessoa (dono 30/11/2026). */
  estado: EstadoDecimo;
}

export type EstadoDecimo =
  | 'pago'
  | 'pix_aberto'
  | 'arquivo_enviado'
  | 'arquivo_gerado'
  | 'responder'
  | 'debito_saiu'
  | 'em_maos'
  | 'falta_repasse'
  | 'sem_destino'
  | 'pronto';

export interface DebitoFolha {
  data: string;
  valor: number;
  descricao: string;
  /** O valor é igual ao total em aberto do arquivo desta empresa. */
  bateComLote: boolean;
  /** Débito ainda não validado que pode ser o arquivo (igual ao total de todos que vão nele, pagos ou não). */
  pareceLote: boolean;
}

export interface EmpresaDecimo {
  filialId: string;
  nome: string;
  /** EB / PRAINHA quando a empresa paga pelo arquivo de folha do Inter; null = só Pix (Lelis). */
  empresaFolha: EmpresaFolha | null;
  pessoas: PessoaDecimo[];
  /** Débitos "folha de pagamento" no extrato da empresa desde o lançamento do 13º. */
  debitosFolha: DebitoFolha[];
  /** Até que dia o extrato da empresa está guardado (null = sem extrato no sistema). */
  extratoAte: string | null;
  /** Arquivo gerado ou enviado que ainda tem alguém em aberto. */
  lote: LoteDecimo | null;
  /** Pessoas do arquivo ativo que já receberam por outro caminho (cancelar a linha no Inter). */
  lotePagosFora: string[];
  /** Arquivo antigo, sem registro: dia em que foi gerado, esperando o dono dizer se enviou. */
  semResposta: string | null;
}

export interface RelatorioDecimo {
  repasses: Array<ContaDecimo & { casaNome: string; para: string }>;
  empresas: EmpresaDecimo[];
}

const r2 = (n: number) => Math.round(n * 100) / 100;

export async function relatorioPagamentoDecimo(ano: number, parcela: 1 | 2, casaIds: string[]): Promise<RelatorioDecimo> {
  if (casaIds.length === 0) return { repasses: [], empresas: [] };
  const filiais = await db.select({ id: schema.filial.id, nome: schema.filial.nome, cnpj: schema.filial.cnpj }).from(schema.filial);
  const filialPor = new Map(filiais.map((f) => [f.id, f]));
  const cp = schema.contaPagar;

  const contas = await db
    .select({
      id: cp.id,
      filialId: cp.filialId,
      fornecedorId: cp.fornecedorId,
      ref: cp.codigoReferencia,
      descricao: cp.descricao,
      valor: cp.valor,
      vencimento: sql<string>`${cp.dataVencimento}::text`,
      pagoEm: sql<string | null>`${cp.dataPagamento}::text`,
      criadoEm: sql<string>`(${cp.criadoEm} at time zone 'America/Sao_Paulo')::date::text`,
      fornecedor: schema.fornecedor.nome,
      chavePix: schema.fornecedor.chavePix,
    })
    .from(cp)
    .leftJoin(schema.fornecedor, eq(schema.fornecedor.id, cp.fornecedorId))
    .where(and(inArray(cp.filialId, casaIds), like(cp.codigoReferencia, `d13%:${ano}:${parcela}:%`), isNull(cp.dataDelete)));
  if (contas.length === 0) return { repasses: [], empresas: [] };

  // Baixas, comprovantes e o Pix de cada baixa.
  const ids = contas.map((c) => c.id);
  const b = schema.contaPagarBaixa;
  const baixas = await db
    .select({
      id: b.id,
      contaId: b.contaPagarId,
      data: sql<string>`${b.data}::text`,
      valor: b.valor,
      observacao: b.observacao,
      lancamentoBancoId: b.lancamentoBancoId,
    })
    .from(b)
    .where(inArray(b.contaPagarId, ids));
  const origem = await origemInterDasBaixas(baixas);
  const codigoDe = (obs: string | null) => /c[oó]d ([0-9a-f-]{36})/i.exec(obs ?? '')?.[1] ?? null;
  const codigos = baixas.map((x) => codigoDe(x.observacao)).filter((c): c is string => !!c);
  const pp = schema.pixPagamento;
  const pix = codigos.length
    ? await db
        .select({
          codigo: pp.codigoSolicitacao,
          status: pp.status,
          statusInter: pp.statusInter,
          endToEndId: pp.endToEndId,
          quem: pp.usuarioEmail,
          quando: sql<string>`to_char(${pp.criadoEm} at time zone 'America/Sao_Paulo', 'DD/MM HH24:MI')`,
        })
        .from(pp)
        .where(inArray(pp.codigoSolicitacao, codigos))
    : [];
  const pixPor = new Map(pix.map((p) => [p.codigo, p]));
  const baixasPor = new Map<string, BaixaDecimo[]>();
  for (const x of baixas) {
    const p = pixPor.get(codigoDe(x.observacao) ?? '');
    const lista = baixasPor.get(x.contaId) ?? [];
    lista.push({
      id: x.id,
      data: x.data,
      valor: Number(x.valor),
      observacao: x.observacao,
      comprovante: origem.has(x.id),
      pix: p ? { status: p.status, statusInter: p.statusInter, endToEndId: p.endToEndId, quem: p.quem, quando: p.quando } : null,
    });
    baixasPor.set(x.contaId, lista);
  }

  const base = (c: (typeof contas)[number]): ContaDecimo => ({
    id: c.id,
    filialId: c.filialId,
    fornecedorId: c.fornecedorId,
    descricao: c.descricao ?? '',
    favorecido: c.fornecedor ?? '—',
    valor: Number(c.valor),
    vencimento: c.vencimento,
    pagoEm: c.pagoEm,
    baixas: baixasPor.get(c.id) ?? [],
  });

  const repasses: RelatorioDecimo['repasses'] = [];
  const pessoasPor = new Map<string, Array<Omit<PessoaDecimo, 'contaInter' | 'caminho' | 'emPix' | 'emMaos' | 'estado'>>>();
  for (const c of contas) {
    const partes = (c.ref ?? '').split(':');
    const dona = filialPor.get(c.filialId);
    const ultimo = partes[partes.length - 1] ?? '';
    const ehEmpresa = partes[0] === 'd13e';
    // d13:<ano>:<parcela>:<cnpj>…  com o CNPJ de OUTRA empresa = repasse da casa.
    if (!ehEmpresa && partes[3] !== dona?.cnpj) {
      const para = filiais.find((f) => f.cnpj === partes[3]);
      repasses.push({ ...base(c), casaNome: dona?.nome ?? '—', para: para?.nome ?? c.fornecedor ?? '—' });
      continue;
    }
    if (!/^\d{11}$/.test(ultimo)) continue;
    const casaId = ehEmpresa ? (filiais.find((f) => f.id.startsWith(partes[3] ?? '-'))?.id ?? null) : c.filialId;
    const lista = pessoasPor.get(c.filialId) ?? [];
    lista.push({ ...base(c), cpf: ultimo, casaId, temChavePix: !!c.chavePix?.trim() });
    pessoasPor.set(c.filialId, lista);
  }

  const desde = contas.reduce((m, c) => (c.criadoEm < m ? c.criadoEm : m), contas[0]!.criadoEm);
  const empresas: EmpresaDecimo[] = [];
  for (const [filialId, lista] of pessoasPor) {
    const f = filialPor.get(filialId);
    const empresaFolha = (Object.keys(PAGADOR_FOLHA) as EmpresaFolha[]).find((e) => PAGADOR_FOLHA[e].cnpj === f?.cnpj) ?? null;
    const inter = empresaFolha
      ? await db
          .select({ cpf: schema.contaInterFolha.cpf, conta: schema.contaInterFolha.conta })
          .from(schema.contaInterFolha)
          .where(and(eq(schema.contaInterFolha.empresa, empresaFolha), inArray(schema.contaInterFolha.cpf, lista.map((p) => p.cpf))))
      : [];
    const interPor = new Map(inter.map((i) => [i.cpf, i.conta]));
    const presas = await contasEmPixAberto(filialId);
    const idsLista = lista.map((p) => p.id);
    const maos = await contasEmMaos(idsLista);
    const semRepasse = await contasSemRepasse(idsLista);
    const lote = await loteAtivo(filialId, ano, parcela);
    const semResposta = empresaFolha ? await arquivoSemResposta(empresaFolha, ano, parcela) : null;
    const pessoas: PessoaDecimo[] = lista
      .map((p) => {
        const contaInter = interPor.get(p.cpf) ?? null;
        const caminho = contaInter ? ('arquivo' as const) : p.temChavePix ? ('pix' as const) : ('sem_destino' as const);
        const emPix = !p.pagoEm && presas.has(p.id);
        const emMaos = !p.pagoEm && maos.has(p.id);
        const estado: EstadoDecimo = p.pagoEm
          ? 'pago'
          : emPix
            ? 'pix_aberto'
            : lote?.abertos.has(p.id)
              ? lote.status === 'ENVIADO'
                ? 'arquivo_enviado'
                : 'arquivo_gerado'
              : emMaos
                ? 'em_maos'
                : semResposta && caminho === 'arquivo'
                  ? 'responder'
                  : semRepasse.has(p.id)
                    ? 'falta_repasse'
                    : caminho === 'sem_destino'
                      ? 'sem_destino'
                      : 'pronto';
        return { ...p, contaInter, emPix, emMaos, caminho, estado };
      })
      .sort((a, c2) => a.favorecido.localeCompare(c2.favorecido));
    const totalArquivoAberto = r2(pessoas.filter((p) => p.caminho === 'arquivo' && !p.pagoEm && !p.emPix && !p.emMaos).reduce((t, p) => t + p.valor, 0));

    // O lote de folha sai do extrato como um débito só, sem nome.
    let debitos: Array<{ data: string; valor: string; descricao: string | null }> = [];
    let extratoAte: string | null = null;
    if (empresaFolha === 'EB') {
      const e = schema.extratoEmpresa;
      debitos = await db
        .select({
          data: sql<string>`${e.dataMovimento}::text`,
          valor: e.valor,
          descricao: sql<string | null>`coalesce(${e.titulo}, '') || ' ' || coalesce(${e.descricao}, '')`,
        })
        .from(e)
        .where(
          and(
            eq(e.empresa, 'EB'),
            eq(e.tipo, 'D'),
            gte(e.dataMovimento, desde),
            sql`upper(coalesce(${e.titulo}, '') || ' ' || coalesce(${e.descricao}, '')) like '%FOLHA DE PAGAMENT%'`,
          ),
        );
      const [m] = await db.select({ ate: sql<string | null>`max(${e.dataMovimento})::text` }).from(e).where(eq(e.empresa, 'EB'));
      extratoAte = m?.ate ?? null;
    } else if (empresaFolha === 'PRAINHA') {
      const l = schema.lancamentoBanco;
      debitos = await db
        .select({ data: sql<string>`${l.dataMovimento}::text`, valor: l.valor, descricao: l.descricao })
        .from(l)
        .where(and(eq(l.filialId, filialId), eq(l.tipo, 'D'), gte(l.dataMovimento, desde), sql`upper(coalesce(${l.descricao}, '')) like '%FOLHA DE PAGAMENT%'`));
      const [m] = await db.select({ ate: sql<string | null>`max(${l.dataMovimento})::text` }).from(l).where(eq(l.filialId, filialId));
      extratoAte = m?.ate ?? null;
    }
    // Com arquivo registrado, o débito confere com ELE; sem registro, com o total em aberto (como era).
    const totalLoteAberto = lote ? r2(lote.itens.filter((i) => lote.abertos.has(i.contaId)).reduce((t, i) => t + i.valor, 0)) : 0;
    const totalArquivoTodos = r2(pessoas.filter((p) => p.caminho === 'arquivo').reduce((t, p) => t + p.valor, 0));
    const diasValidados = new Set(
      pessoas.flatMap((p) => p.baixas).filter((x) => x.observacao?.startsWith('Lote de folha do Inter')).map((x) => x.data),
    );
    const debitosFolha = debitos
      .map((d) => {
        const valor = r2(Number(d.valor));
        const bateComLote = lote ? valor === r2(lote.total) || valor === totalLoteAberto : totalArquivoAberto > 0 && valor === totalArquivoAberto;
        return { data: d.data, valor: Number(d.valor), descricao: (d.descricao ?? '').trim(), bateComLote, pareceLote: !diasValidados.has(d.data) && (bateComLote || valor === totalArquivoTodos) };
      })
      .sort((a, c2) => c2.data.localeCompare(a.data));
    if (debitosFolha.some((d) => d.pareceLote)) {
      // O extrato responde sozinho "o arquivo foi enviado?" quando o débito é igual ao total em aberto.
      const respondido = debitosFolha.some((d) => d.bateComLote && d.pareceLote);
      for (const p of pessoas) {
        if (p.caminho === 'arquivo' && (p.estado === 'pronto' || (respondido && p.estado === 'responder'))) p.estado = 'debito_saiu';
      }
    }
    empresas.push({
      filialId,
      nome: f?.nome ?? '—',
      empresaFolha,
      pessoas,
      debitosFolha,
      extratoAte,
      lote,
      lotePagosFora: lote ? lote.itens.filter((i) => !lote.abertos.has(i.contaId)).map((i) => i.nome) : [],
      semResposta: pessoas.some((p) => p.estado === 'responder') ? semResposta : null,
    });
  }
  empresas.sort((a, c2) => c2.pessoas.length - a.pessoas.length);
  repasses.sort((a, c2) => a.casaNome.localeCompare(c2.casaNome) || a.descricao.localeCompare(c2.descricao));
  return { repasses, empresas };
}
