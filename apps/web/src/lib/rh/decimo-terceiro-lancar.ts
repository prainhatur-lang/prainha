// 13º salário → contas a pagar, pelo valor do CONTRACHEQUE (recibo do contador).
// Dono, 30/11/2026: "Vamos subir os pagamentos para pagar como está no
// contra-cheque e aí depois a gente vê os detalhes."
//
// Segue o mesmo caminho da folha (lib/rh/folha-contador-pagamentos.ts), pela
// empresa de registro de cada pessoa:
//   - E.B. Serviços (e quem é registrado em outro estabelecimento da empresa da
//     casa): UMA conta "Repasse E.B. — 13º salário (Nª parcela) AAAA" na casa onde
//     a pessoa trabalha, favorecido E.B., e UMA conta por pessoa na filial da E.B.
//   - Lelis: UMA conta por pessoa na casa, favorecido Lelis, e a mesma conta por
//     pessoa na filial da Lelis.
//   - Empresa da própria casa: UMA conta por pessoa, favorecido o funcionário.
//
// QUEM SAIU FICA FORA (dono, 30/11/2026: "a contadora já manda a rescisão com o
// 13º incluso. Então não pode pagar separado"): desligado não recebe conta de 13º
// aqui, mesmo que o contador tenha emitido o recibo — o 13º dele está no TRCT.
//
// Não lança duas vezes: codigo_referencia `d13:<ano>:<parcela>:<cnpj>[:<cpf>]` na
// casa e `d13e:<ano>:<parcela>:<casa 8>:<cpf>` na empresa (prefixos próprios, que
// não se misturam com os `fc:`/`fe:` do salário do mês). Só cria conta; não paga,
// não faz Pix.

import { db, schema } from '@concilia/db';
import { and, eq, ilike, inArray, isNull } from 'drizzle-orm';
import { EB_CNPJ } from '@/lib/eb/faturas';
import { LELIS_CNPJ, filialDoCnpj, fornecedorPagadorNaCasa } from '@/lib/impostos/guia';
import { fornecedorFuncionarioNaEb, type Tx } from '@/lib/rh/rescisao-empregador';

const digitos = (s: string | null | undefined) => (s ?? '').replace(/\D/g, '');
const brl = (v: number) => `R$ ${v.toFixed(2).replace('.', ',')}`;
const cent = (v: number) => Math.round(v * 100) / 100;

export interface Lancamento13 {
  filialId: string;
  filialNome: string;
  ref: string;
  descricao: string;
  valor: number;
  /** já existia conta com este codigo_referencia: não cria de novo */
  jaExistia: boolean;
}

export interface Resultado13 {
  lancamentos: Lancamento13[];
  /** quem veio na lista e não recebeu conta, com o motivo */
  fora: { nome: string; valor: number; motivo: string }[];
  criadas: number;
  /** soma do que as casas pagam (sem contar o espelho na E.B./Lelis) */
  totalCasas: number;
}

async function categoria13(filialId: string): Promise<string | null> {
  const c = schema.categoriaConta;
  const cats = await db
    .select({ id: c.id, descricao: c.descricao })
    .from(c)
    .where(and(eq(c.filialId, filialId), isNull(c.excluidaEm)));
  const limpa = (s: string | null) => (s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
  const d13 = cats.find((x) => limpa(x.descricao).startsWith('13') && limpa(x.descricao).includes('salario'));
  if (d13) return d13.id;
  const sal = cats.find((x) => ['salarios', 'salario'].includes(limpa(x.descricao)));
  return sal?.id ?? null;
}

/**
 * Lança a parcela do 13º pelo valor do contracheque de cada pessoa.
 * `simular: true` devolve o que seria lançado sem gravar nada.
 */
export async function lancarDecimoTerceiroPeloContracheque(p: {
  ano: number;
  parcela: 1 | 2;
  vencimento: string;
  usuarioId: string | null;
  pessoas: { funcionarioId: string; valor: number }[];
  simular?: boolean;
  /**
   * Lote complementar (quem ficou fora do primeiro lançamento). Sem isto o repasse
   * à E.B. da casa já existe e as pessoas novas ficariam sem conta na casa. Com
   * isto sai um SEGUNDO repasse ("— complemento"), com referência própria.
   */
  complemento?: string;
  /** 'sistema' = valor calculado por nós (sem recibo do contador). Padrão: contracheque. */
  origemValor?: 'contracheque' | 'sistema';
}): Promise<Resultado13> {
  const comp = `${p.ano}-${p.parcela === 1 ? '11' : '12'}`;
  const rotulo = `13º salário (${p.parcela}ª parcela) ${p.ano}`;
  const obsBase =
    p.origemValor === 'sistema'
      ? `${rotulo} — valor calculado pelo sistema (/rh/decimo-terceiro); o contador não emitiu recibo.`
      : `${rotulo} — valor do contracheque (recibo do contador).`;
  const compl = p.complemento ? `:${p.complemento}` : '';
  const complRotulo = p.complemento ? ' — complemento' : '';
  const f = schema.funcionario;
  const ids = p.pessoas.map((x) => x.funcionarioId);
  const funcs = ids.length
    ? await db
        .select({
          id: f.id,
          nome: f.nome,
          cpf: f.cpf,
          filialId: f.filialId,
          ativo: f.ativo,
          desligamento: f.dataDesligamento,
          cnpjRegistro: f.cnpjRegistro,
          empresaRegistro: f.empresaRegistro,
          fornecedorId: f.fornecedorId,
        })
        .from(f)
        .where(inArray(f.id, ids))
    : [];
  const porId = new Map(funcs.map((x) => [x.id, x]));
  const filiais = await db.select({ id: schema.filial.id, nome: schema.filial.nome, cnpj: schema.filial.cnpj }).from(schema.filial);
  const filialPorId = new Map(filiais.map((x) => [x.id, x]));

  const res: Resultado13 = { lancamentos: [], fora: [], criadas: 0, totalCasas: 0 };
  type Pessoa = { nome: string; cpf: string | null; valor: number; fornecedorId: string | null; registradoEm: string | null };
  // casa → pessoas do repasse à E.B.
  const repasseEb = new Map<string, Pessoa[]>();
  const lelis: { casaId: string; pessoa: Pessoa }[] = [];
  const diretos: { casaId: string; cnpj: string; pessoa: Pessoa }[] = [];

  for (const x of p.pessoas) {
    const fu = porId.get(x.funcionarioId);
    const valor = cent(x.valor);
    if (!fu) {
      res.fora.push({ nome: x.funcionarioId, valor, motivo: 'Funcionário não encontrado no cadastro.' });
      continue;
    }
    if (!(valor > 0)) {
      res.fora.push({ nome: fu.nome, valor, motivo: 'Valor zerado.' });
      continue;
    }
    if (fu.ativo === false || fu.desligamento) {
      res.fora.push({
        nome: fu.nome,
        valor,
        motivo: 'Saiu da empresa — o 13º vai dentro da rescisão (TRCT), não se paga separado.',
      });
      continue;
    }
    const casa = filialPorId.get(fu.filialId);
    const casaCnpj = digitos(casa?.cnpj);
    const cnpj = digitos(fu.cnpjRegistro) || casaCnpj;
    const pessoa: Pessoa = { nome: fu.nome, cpf: fu.cpf, valor, fornecedorId: fu.fornecedorId, registradoEm: null };
    const outroEstabelecimento =
      cnpj !== casaCnpj && cnpj !== EB_CNPJ && cnpj !== LELIS_CNPJ && cnpj.length === 14 && casaCnpj.length === 14 && cnpj.slice(0, 8) === casaCnpj.slice(0, 8);
    if (cnpj === LELIS_CNPJ) lelis.push({ casaId: fu.filialId, pessoa });
    else if (cnpj === EB_CNPJ || outroEstabelecimento) {
      if (outroEstabelecimento) pessoa.registradoEm = fu.empresaRegistro || 'outro estabelecimento da empresa';
      repasseEb.set(fu.filialId, [...(repasseEb.get(fu.filialId) ?? []), pessoa]);
    } else if (cnpj === casaCnpj) diretos.push({ casaId: fu.filialId, cnpj, pessoa });
    else res.fora.push({ nome: fu.nome, valor, motivo: `Empresa de registro sem regra de quem paga (${fu.empresaRegistro ?? cnpj}).` });
  }

  const ebFilial = repasseEb.size ? await filialDoCnpj(EB_CNPJ) : null;
  const lelisFilial = lelis.length ? await filialDoCnpj(LELIS_CNPJ) : null;
  const cp = schema.contaPagar;
  const pref = `d13:${p.ano}:${p.parcela}:`;
  const prefEmp = `d13e:${p.ano}:${p.parcela}:`;
  const existentes = await db
    .select({ filialId: cp.filialId, ref: cp.codigoReferencia })
    .from(cp)
    .where(and(ilike(cp.codigoReferencia, `d13%:${p.ano}:${p.parcela}:%`), isNull(cp.dataDelete)));
  const ja = new Set(existentes.map((e) => `${e.filialId}|${e.ref}`));
  const catCache = new Map<string, string | null>();
  const cat = async (filialId: string) => {
    if (!catCache.has(filialId)) catCache.set(filialId, await categoria13(filialId));
    return catCache.get(filialId) ?? null;
  };

  const grava = async (
    tx: Tx | null,
    v: { filialId: string; ref: string; descricao: string; valor: number; observacao: string; fornecedor: () => Promise<string | null>; casa: boolean },
  ) => {
    const jaExistia = ja.has(`${v.filialId}|${v.ref}`);
    res.lancamentos.push({
      filialId: v.filialId,
      filialNome: filialPorId.get(v.filialId)?.nome ?? '',
      ref: v.ref,
      descricao: v.descricao,
      valor: v.valor,
      jaExistia,
    });
    if (v.casa) res.totalCasas = cent(res.totalCasas + v.valor);
    if (jaExistia || !tx) return;
    await tx.insert(cp).values({
      filialId: v.filialId,
      criadoPor: p.usuarioId,
      criadoEm: new Date(),
      codigoExterno: null,
      fornecedorId: await v.fornecedor(),
      categoriaId: await cat(v.filialId),
      dataVencimento: p.vencimento,
      valor: v.valor.toFixed(2),
      descricao: v.descricao,
      observacao: v.observacao,
      competencia: comp,
      codigoReferencia: v.ref,
      origem: 'FOLHA',
      folhaSemanaId: null,
    });
    ja.add(`${v.filialId}|${v.ref}`);
    res.criadas++;
  };

  const tudo = async (tx: Tx | null) => {
    // na empresa (E.B. ou Lelis): uma conta por pessoa, favorecido o funcionário
    const naEmpresa = async (emp: 'E.B.' | 'Lelis', empFilialId: string, casaId: string, x: Pessoa) => {
      const casaNome = filialPorId.get(casaId)?.nome ?? '';
      await grava(tx, {
        filialId: empFilialId,
        ref: `${prefEmp}${casaId.slice(0, 8)}:${digitos(x.cpf) || x.nome}`.slice(0, 50),
        descricao: `${rotulo} — ${x.nome}`,
        valor: x.valor,
        observacao: `${obsBase} ${x.registradoEm ? `Registrado em ${x.registradoEm}, trabalha na ${casaNome}.` : `Empregado da ${emp} lotado na ${casaNome}.`} A ${emp} paga a pessoa com o "Repasse ${emp} — ${rotulo}" da casa.`,
        fornecedor: () => fornecedorFuncionarioNaEb(tx!, empFilialId, x.nome, x.cpf, x.fornecedorId),
        casa: false,
      });
    };

    for (const [casaId, pessoas] of repasseEb) {
      pessoas.sort((a, b) => a.nome.localeCompare(b.nome));
      await grava(tx, {
        filialId: casaId,
        ref: `${pref}${EB_CNPJ}${compl}`,
        descricao: `Repasse E.B. — ${rotulo}${complRotulo}`,
        valor: cent(pessoas.reduce((t, x) => t + x.valor, 0)),
        observacao: `${obsBase} Pix pra E.B. Serviços, que paga cada pessoa. Não pagar os funcionários direto.\n${pessoas.map((x) => `${x.nome}: ${brl(x.valor)}`).join('\n')}`,
        fornecedor: () => fornecedorPagadorNaCasa(casaId, EB_CNPJ),
        casa: true,
      });
      if (ebFilial) for (const x of pessoas) await naEmpresa('E.B.', ebFilial.id, casaId, x);
    }
    for (const { casaId, pessoa } of lelis) {
      await grava(tx, {
        filialId: casaId,
        ref: `${pref}${LELIS_CNPJ}:${digitos(pessoa.cpf) || pessoa.nome}`.slice(0, 50),
        descricao: `Repasse Lelis — ${rotulo} — ${pessoa.nome}`,
        valor: pessoa.valor,
        observacao: `${obsBase} Pix pra Lelis, que paga o funcionário. Não pagar o funcionário direto.\n${pessoa.nome}: ${brl(pessoa.valor)}`,
        fornecedor: () => fornecedorPagadorNaCasa(casaId, LELIS_CNPJ),
        casa: true,
      });
      if (lelisFilial) await naEmpresa('Lelis', lelisFilial.id, casaId, pessoa);
    }
    for (const { casaId, cnpj, pessoa } of diretos) {
      await grava(tx, {
        filialId: casaId,
        ref: `${pref}${cnpj}:${digitos(pessoa.cpf) || pessoa.nome}`.slice(0, 50),
        descricao: `${rotulo} — ${pessoa.nome}`,
        valor: pessoa.valor,
        observacao: `${obsBase} A casa paga o funcionário direto.`,
        fornecedor: async () => pessoa.fornecedorId,
        casa: true,
      });
    }
  };

  if (p.simular) await tudo(null);
  else await db.transaction(async (tx) => tudo(tx));
  return res;
}
