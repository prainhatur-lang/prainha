import { dateToBrYmd } from '@/lib/datas';
import { notFound, redirect } from 'next/navigation';
import { exigirPerm } from '@/lib/exigir-perm';
import Link from 'next/link';
import { createClient } from '@/lib/supabase/server';
import { vincularItensConhecidos } from '@/lib/nota-vinculo-auto';
import { db, schema } from '@concilia/db';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { AppHeader } from '@/components/app-header';
import { brl, formatDate, maskCnpj } from '@/lib/format';
import { ItemRow } from './item-row';
import { BotoesCabecalho, type PagamentoXml } from './botoes-cabecalho';
import { VincularFornecedorBtn } from './vincular-fornecedor';
import { CadastrarPeloCnpj } from './cadastrar-pelo-cnpj';
import { ConferirNota } from './conferir-nota';
import { lerConferenciaNota } from '@/lib/nota-conferencia';
import { fornecedoresParaLancar } from '@/lib/fornecedor-unico';
import { urlFotoPedido } from '@/lib/pedido-sem-nota';
import { confrontoDaNota } from '@/lib/confronto-pedido-nota';
import { ConfrontoPedido } from './confronto-pedido';
import { sugestoesDoPedido } from '@/lib/sugestao-pedido-nota';
import { VincularPeloPedidoBtn } from './vincular-pelo-pedido';
import { CelularLeuOutra } from './celular-leu-outra';
import { JuntarGemea } from './juntar-gemea';
import { FaixaTipoNota } from './faixa-tipo';
import { acharGemea } from '@/lib/juntar-pedido-foto';
import { EditPix } from '@/app/cadastros/fornecedores/edit-pix';
import { ReciboPeloCelular } from './recibo-pelo-celular';
import { CartaoNota } from './cartao-nota';
import { FormaPagamentoNota } from '../forma-pagamento-nota';
import { cartoesDaEmpresa, contasDaEmpresa, debitoDaNotaNaConta, parcelasDaNotaNoCartao } from '@/lib/nota-cartao';

export const dynamic = 'force-dynamic';

export default async function NotaDetalhePage(props: {
  params: Promise<{ id: string }>;
}) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect('/login');
   await exigirPerm(user.id, 'nota_compra.read');

  const { id } = await props.params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();

  const [nota] = await db
    .select()
    .from(schema.notaCompra)
    .where(eq(schema.notaCompra.id, id))
    .limit(1);
  if (!nota) notFound();

  const [link] = await db
    .select({ filialId: schema.usuarioFilial.filialId })
    .from(schema.usuarioFilial)
    .where(
      and(
        eq(schema.usuarioFilial.usuarioId, user.id),
        eq(schema.usuarioFilial.filialId, nota.filialId),
      ),
    )
    .limit(1);
  if (!link) notFound();

  // Pedido sem nota (foto do DANFE) × NF-e da SEFAZ da mesma compra.
  const gemea = await acharGemea(nota.id).catch(() => null);

  // Nota que NÓS emitimos (NF-e de transferência entre casas): o estoque
  // entra pelo recebimento da transferência — lançar aqui dobraria a entrada.
  const [nfeTransf] = nota.chave
    ? await db
        .select({ transferenciaId: schema.nfeEmitida.transferenciaId, numero: schema.transferenciaFilial.numero })
        .from(schema.nfeEmitida)
        .leftJoin(schema.transferenciaFilial, eq(schema.transferenciaFilial.id, schema.nfeEmitida.transferenciaId))
        .where(eq(schema.nfeEmitida.chave, nota.chave))
        .limit(1)
    : [];

  // Regra do dono (13/10/2026): item que já foi vinculado numa entrada anterior
  // abre com o último vínculo, sem precisar apertar nada. Só preenche item sem
  // produto; se falhar, a tela abre igual e o vínculo fica pra mão.
  try {
    await vincularItensConhecidos(nota);
  } catch (e) {
    console.error('[entrada-notas] vínculo automático falhou', e);
  }

  const itensJoin = await db
    .select({
      id: schema.notaCompraItem.id,
      numeroItem: schema.notaCompraItem.numeroItem,
      codigoProdutoFornecedor: schema.notaCompraItem.codigoProdutoFornecedor,
      ean: schema.notaCompraItem.ean,
      descricao: schema.notaCompraItem.descricao,
      unidade: schema.notaCompraItem.unidade,
      quantidade: schema.notaCompraItem.quantidade,
      valorUnitario: schema.notaCompraItem.valorUnitario,
      valorTotal: schema.notaCompraItem.valorTotal,
      produtoId: schema.notaCompraItem.produtoId,
      produtoNome: schema.produto.nome,
      produtoTipo: schema.produto.tipo,
      produtoUnidade: schema.produto.unidadeEstoque,
      // Vinculo fornecedor↔produto pra exibir/editar o fator de conversao.
      // Se a nota tem fornecedorId E o item esta vinculado ao produto, o leftJoin
      // pega o fator atual; senao, vem null e a UI mostra o default.
      produtoFornecedorId: schema.produtoFornecedor.id,
      fatorConversao: schema.produtoFornecedor.fatorConversao,
      pfCodigo: schema.produtoFornecedor.codigoFornecedor,
      pfEan: schema.produtoFornecedor.ean,
    })
    .from(schema.notaCompraItem)
    .leftJoin(schema.produto, eq(schema.produto.id, schema.notaCompraItem.produtoId))
    .leftJoin(
      schema.produtoFornecedor,
      and(
        eq(schema.produtoFornecedor.produtoId, schema.notaCompraItem.produtoId),
        nota.fornecedorId
          ? eq(schema.produtoFornecedor.fornecedorId, nota.fornecedorId)
          : sql`false`,
      ),
    )
    .where(eq(schema.notaCompraItem.notaCompraId, id))
    .orderBy(asc(schema.notaCompraItem.numeroItem));
  // Produto com mais de um vínculo no fornecedor (ex.: código repetido, 14/10)
  // duplicava a linha do item: fica um por item, o do mesmo código/EAN.
  const itens = (() => {
    const porItem = new Map<string, (typeof itensJoin)[number]>();
    const nota_ = (r: (typeof itensJoin)[number]) =>
      (r.pfCodigo && r.pfCodigo === r.codigoProdutoFornecedor ? 2 : 0) + (r.pfEan && r.pfEan === r.ean ? 1 : 0);
    for (const r of itensJoin) {
      const atual = porItem.get(r.id);
      if (!atual || nota_(r) > nota_(atual)) porItem.set(r.id, r);
    }
    return [...porItem.values()];
  })();

  // Detecta quais itens já foram lançados no estoque (movimento_estoque)
  const itensLancadosRows = await db
    .select({
      itemId: schema.movimentoEstoque.notaCompraItemId,
      qtd: sql<string>`sum(${schema.movimentoEstoque.quantidade})`,
    })
    .from(schema.movimentoEstoque)
    .where(
      and(
        eq(schema.movimentoEstoque.filialId, nota.filialId),
        sql`${schema.movimentoEstoque.notaCompraItemId} IN (
          SELECT id FROM ${schema.notaCompraItem} WHERE ${schema.notaCompraItem.notaCompraId} = ${id}
        )`,
      ),
    )
    .groupBy(schema.movimentoEstoque.notaCompraItemId);
  const idsLancados = new Set(itensLancadosRows.map((r) => r.itemId).filter(Boolean) as string[]);
  const qtdLancadaPorItem = new Map(
    itensLancadosRows.filter((r) => r.itemId).map((r) => [r.itemId as string, Number(r.qtd)]),
  );

  // Produtos disponíveis pra vincular (mesma filial, sem descontinuados)
  const produtosDisponiveis = await db
    .select({
      id: schema.produto.id,
      nome: schema.produto.nome,
      tipo: schema.produto.tipo,
      unidade: schema.produto.unidadeEstoque,
      volumeMl: schema.produto.volumeUnitarioMl,
      codigoPersonalizado: schema.produto.codigoPersonalizado,
    })
    .from(schema.produto)
    .where(
      and(
        eq(schema.produto.filialId, nota.filialId),
        sql`${schema.produto.descontinuado} IS NOT TRUE`,
      ),
    )
    .orderBy(asc(schema.produto.nome))
    .limit(5000);

  // Duplicatas extraidas do XML — exibidas pra user revisar antes de lancar
  const duplicatas = await db
    .select({
      id: schema.notaCompraDuplicata.id,
      numero: schema.notaCompraDuplicata.numero,
      dataVencimento: schema.notaCompraDuplicata.dataVencimento,
      valor: schema.notaCompraDuplicata.valor,
      contaPagarId: schema.notaCompraDuplicata.contaPagarId,
    })
    .from(schema.notaCompraDuplicata)
    .where(eq(schema.notaCompraDuplicata.notaCompraId, id))
    .orderBy(asc(schema.notaCompraDuplicata.dataVencimento));

  // Contas a pagar que o lançamento gerou (1 por duplicata / boleto).
  const contasPagar = await db
    .select({
      id: schema.contaPagar.id,
      parcela: schema.contaPagar.parcela,
      totalParcelas: schema.contaPagar.totalParcelas,
      dataVencimento: sql<string>`${schema.contaPagar.dataVencimento}::text`,
      dataPagamento: sql<string | null>`${schema.contaPagar.dataPagamento}::text`,
      valor: schema.contaPagar.valor,
      valorNota: schema.contaPagar.valorNota,
      boleto: schema.contaPagar.boletoStoragePath,
    })
    .from(schema.contaPagar)
    .where(and(eq(schema.contaPagar.notaCompraId, id), isNull(schema.contaPagar.dataDelete)))
    .orderBy(asc(schema.contaPagar.dataVencimento));

  // Fornecedores da filial (pra vincular caso a nota nao tenha, ou pra TROCAR
  // um vínculo errado enquanto a nota ainda não gerou conta a pagar)
  const podeEscolherFornecedor = !nota.fornecedorId || contasPagar.length === 0;
  const fornecedoresDaFilial = !podeEscolherFornecedor
    ? []
    : await db
        .select({
          id: schema.fornecedor.id,
          nome: schema.fornecedor.nome,
          cnpjOuCpf: schema.fornecedor.cnpjOuCpf,
        })
        .from(schema.fornecedor)
        .where(eq(schema.fornecedor.filialId, nota.filialId))
        .orderBy(asc(schema.fornecedor.nome))
        .limit(2000);
  // Cadastro único: empresas que só existem nas outras casas também aparecem;
  // vincular uma delas cria a linha desta casa na hora (rota /fornecedor).
  if (podeEscolherFornecedor) {
    for (const f of await fornecedoresParaLancar(nota.filialId)) {
      if (f.casa) fornecedoresDaFilial.push({ id: f.id, nome: `${f.nome ?? '(sem nome)'} · ${f.casa}`, cnpjOuCpf: f.cnpjOuCpf });
    }
  }

  // Nome do fornecedor já vinculado (card "Fornecedor vinculado · Trocar")
  const [fornecedorAtual] = nota.fornecedorId
    ? await db
        .select({
          nome: schema.fornecedor.nome,
          cnpjOuCpf: schema.fornecedor.cnpjOuCpf,
          chavePix: schema.fornecedor.chavePix,
          pixFavorecido: schema.fornecedor.pixFavorecido,
        })
        .from(schema.fornecedor)
        .where(eq(schema.fornecedor.id, nota.fornecedorId))
        .limit(1)
    : [];

  // Pedido de compra vinculado a esta NF (auto-match no recebimento ou manual)
  const pedidoVinculado = await db
    .select({
      id: schema.pedidoCompra.id,
      numero: schema.pedidoCompra.numero,
      status: schema.pedidoCompra.status,
      valorTotal: schema.pedidoCompra.valorTotal,
      cotacaoId: schema.pedidoCompra.cotacaoId,
      cotacaoNumero: schema.cotacao.numero,
      reconciliadoEm: schema.pedidoCompra.reconciliadoEm,
    })
    .from(schema.pedidoCompra)
    .leftJoin(schema.cotacao, eq(schema.cotacao.id, schema.pedidoCompra.cotacaoId))
    .where(eq(schema.pedidoCompra.notaCompraId, id))
    .limit(1);
  const pedido = pedidoVinculado[0] ?? null;

  // Pedido × nota, item a item (só leitura). Erro aqui não derruba a entrada.
  const confronto = await confrontoDaNota(id).catch((e) => {
    console.error('[confronto-pedido-nota]', e);
    return null;
  });
  // Insumo do pedido pra cada item sem vínculo (atalho + vínculo em lote)
  const sugestoes = confronto ? sugestoesDoPedido(confronto, itens) : new Map();
  const vinculosSeguros = itens.flatMap((it) => {
    const sg = sugestoes.get(it.id);
    if (!sg || sg.fatorSeguro == null || idsLancados.has(it.id)) return [];
    return [{ itemId: it.id, produtoId: sg.produtoId, fator: sg.fatorSeguro, descricao: it.descricao ?? '—', produtoNome: sg.produtoNome }];
  });
  const pedidosSugeridos = [...new Set([...sugestoes.values()].map((sg) => sg.pedidoNumero))].sort((a, b) => a - b);

  // Nota de OUTRA casa (CNPJ do destinatário) — ex.: NF 8939 da LJQO, da Mar,
  // trazida pelo celular com a Bar selecionada (15/10/2026). Aqui ela não acha
  // o pedido nem os insumos certos; aponta pra cópia da casa dela.
  const destDigitos = (nota.destCnpj ?? '').replace(/\D/g, '');
  const [casaDest] = destDigitos.length === 14
    ? await db
        .select({ id: schema.filial.id, nome: schema.filial.nome })
        .from(schema.filial)
        .where(and(eq(schema.filial.cnpj, destDigitos), sql`${schema.filial.id} <> ${nota.filialId}`))
        .limit(1)
    : [];
  const [copiaNaCasa] = casaDest && nota.chave
    ? await db
        .select({ id: schema.notaCompra.id })
        .from(schema.notaCompra)
        .where(and(eq(schema.notaCompra.filialId, casaDest.id), eq(schema.notaCompra.chave, nota.chave)))
        .limit(1)
    : [];

  const [casa] = confronto
    ? await db
        .select({ nome: schema.filial.nome })
        .from(schema.filial)
        .where(eq(schema.filial.id, nota.filialId))
        .limit(1)
    : [undefined];

  // Pedidos candidatos (mesmo fornecedor, sem NF, status pendente) — pra
  // permitir vinculo manual quando auto-match nao pegou
  const pedidosCandidatos = !pedido && nota.fornecedorId
    ? await db
        .select({
          id: schema.pedidoCompra.id,
          numero: schema.pedidoCompra.numero,
          status: schema.pedidoCompra.status,
          valorTotal: schema.pedidoCompra.valorTotal,
          criadoEm: schema.pedidoCompra.criadoEm,
        })
        .from(schema.pedidoCompra)
        .where(
          and(
            eq(schema.pedidoCompra.filialId, nota.filialId),
            eq(schema.pedidoCompra.fornecedorId, nota.fornecedorId),
          ),
        )
        .orderBy(desc(schema.pedidoCompra.criadoEm))
        .limit(20)
    : [];

  // Categorias do plano de contas (DESPESA) pra escolher ao lancar
  const categorias = await db
    .select({
      id: schema.categoriaConta.id,
      descricao: schema.categoriaConta.descricao,
      tipo: schema.categoriaConta.tipo,
      codigoExterno: schema.categoriaConta.codigoExterno,
    })
    .from(schema.categoriaConta)
    .where(
      and(
        eq(schema.categoriaConta.filialId, nota.filialId),
        // Filtra so DESPESA (compra eh despesa). Inclui null pra nao perder
        // categorias sem tipo classificado.
      ),
    )
    .orderBy(asc(schema.categoriaConta.descricao))
    .limit(2000);

  // Plano de contas já vem com o da última nota deste fornecedor (senão a
  // última conta dele; senão o da última nota lançada na casa) — dono 14/10.
  const ordemCp = sql`coalesce(${schema.contaPagar.criadoEm}, ${schema.contaPagar.dataCadastro}, ${schema.contaPagar.sincronizadoEm}) desc nulls last`;
  const [catFornecedor] = nota.fornecedorId
    ? await db
        .select({
          id: schema.contaPagar.categoriaId,
          deNota: sql<boolean>`${schema.contaPagar.notaCompraId} is not null`,
        })
        .from(schema.contaPagar)
        .where(
          and(
            eq(schema.contaPagar.filialId, nota.filialId),
            eq(schema.contaPagar.fornecedorId, nota.fornecedorId),
            sql`${schema.contaPagar.categoriaId} is not null`,
            isNull(schema.contaPagar.dataDelete),
          ),
        )
        .orderBy(sql`(${schema.contaPagar.notaCompraId} is not null) desc`, ordemCp)
        .limit(1)
    : [];
  const [catCasa] = catFornecedor
    ? []
    : await db
        .select({ id: schema.contaPagar.categoriaId })
        .from(schema.contaPagar)
        .where(
          and(
            eq(schema.contaPagar.filialId, nota.filialId),
            sql`${schema.contaPagar.notaCompraId} is not null`,
            sql`${schema.contaPagar.categoriaId} is not null`,
            isNull(schema.contaPagar.dataDelete),
          ),
        )
        .orderBy(ordemCp)
        .limit(1);
  const categoriaSugerida = catFornecedor?.id
    ? {
        id: catFornecedor.id,
        fonte: catFornecedor.deNota
          ? 'a mesma da última nota deste fornecedor'
          : 'a mesma da última conta deste fornecedor',
      }
    : catCasa?.id
      ? { id: catCasa.id, fonte: 'a mesma da última nota lançada na casa' }
      : null;

  // Conferência de recebimento (nota diz X, chegou Y)
  const conferencia = await lerConferenciaNota(id);
  const faltasConferencia = itens
    .map((i) => {
      const rec = conferencia.porItem.get(i.id);
      if (rec == null) return null;
      const faltou = Number(i.quantidade) - rec;
      if (faltou <= 0.0001) return null;
      return {
        descricao: i.descricao,
        faltou,
        unidade: i.unidade,
        valor: faltou * Number(i.valorUnitario ?? 0),
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
  const valorFaltanteConferencia = faltasConferencia.reduce((a, f) => a + f.valor, 0);

  const totalItens = itens.length;
  const mapeados = itens.filter((i) => i.produtoId).length;
  const lancados = itens.filter((i) => idsLancados.has(i.id)).length;
  const progresso = totalItens > 0 ? (mapeados / totalItens) * 100 : 0;
  const todosLancados = lancados === totalItens && totalItens > 0;
  const algumLancado = lancados > 0;

  // Fator de rateio: distribui frete/outros/desconto pelos itens
  const valorTotalNota = Number(nota.valorTotal ?? 0);

  // Cartão de crédito: lista pra escolher e, se a nota já foi marcada, as
  // parcelas dela que já apareceram nas faturas.
  const cartoesEmpresa = await cartoesDaEmpresa(nota.filialId);
  // Contas da empresa, pro "+ Cadastrar cartão" de débito (08/12/2026).
  const contasEmpresa = await contasDaEmpresa(nota.filialId);
  const cartaoAtual =
    nota.cartaoBanco && nota.cartaoFinal
      ? { banco: nota.cartaoBanco, final: nota.cartaoFinal, parcelas: nota.cartaoParcelas ?? 1 }
      : null;
  const parcelasCartao = cartaoAtual
    ? await parcelasDaNotaNoCartao({
        filialId: nota.filialId,
        banco: cartaoAtual.banco,
        final: cartaoAtual.final,
        parcelas: cartaoAtual.parcelas,
        valorTotal: valorTotalNota,
        dataEmissao: nota.dataEmissao ? dateToBrYmd(new Date(nota.dataEmissao)) : null,
      })
    : [];
  // Cartão de débito (26/11/2026): em vez da fatura, o débito no extrato da conta.
  const debitoCartao = cartaoAtual
    ? await debitoDaNotaNaConta({
        filialId: nota.filialId,
        banco: cartaoAtual.banco,
        final: cartaoAtual.final,
        valorTotal: valorTotalNota,
        dataEmissao: nota.dataEmissao ? dateToBrYmd(new Date(nota.dataEmissao)) : null,
      })
    : null;
  const valorProdutos = Number(nota.valorProdutos ?? 0);
  const valorFrete = Number(nota.valorFrete ?? 0);
  const valorSeguro = Number(nota.valorSeguro ?? 0);
  const valorOutros = Number(nota.valorOutros ?? 0);
  const valorDesconto = Number(nota.valorDesconto ?? 0);
  const totalDespesas = valorFrete + valorSeguro + valorOutros - valorDesconto;
  const fatorRateio =
    valorProdutos > 0 && valorTotalNota > 0 ? valorTotalNota / valorProdutos : 1;
  const temRateio = Math.abs(fatorRateio - 1) > 0.0001;

  return (
    <main className="min-h-screen bg-slate-50">
      <AppHeader userEmail={user.email} />

      <section className="mx-auto max-w-7xl px-6 py-10">
        <nav className="text-xs text-slate-500">
          <Link href="/movimento/entrada-notas" className="hover:text-slate-800">
            ← Notas de entrada
          </Link>
        </nav>
        <CelularLeuOutra filialId={nota.filialId} notaId={nota.id} />
        {gemea && (
          <JuntarGemea
            notaId={nota.id}
            euSouFoto={gemea.fotoId === nota.id}
            outra={gemea}
            nfeId={gemea.nfeId}
          />
        )}

        {casaDest && (
          <div className="mt-3 rounded-xl border border-red-300 bg-red-50 p-4 text-sm text-red-900">
            <p className="font-semibold">⚠ Esta nota é da {casaDest.nome}, não desta casa</p>
            <p className="mt-1 text-xs">
              O destinatário da nota é o CNPJ da {casaDest.nome}. O pedido de compra e os insumos certos estão lá —
              não vincule nem lance por aqui.
              {copiaNaCasa ? (
                <>
                  {' '}
                  <Link href={`/movimento/entrada-notas/${copiaNaCasa.id}`} className="font-semibold underline">
                    Abrir a nota na {casaDest.nome} →
                  </Link>
                </>
              ) : (
                ' Ela ainda não está na entrada de notas de lá.'
              )}
            </p>
          </div>
        )}

        <FaixaTipoNota
          origem={nota.origemImportacao}
          situacao={nota.situacao}
          totalItens={totalItens}
          mapeados={mapeados}
          lancados={lancados}
          conferida={conferencia.conferidaEm != null}
          temFornecedor={nota.fornecedorId != null}
          emDobro={gemea != null}
          outraCasa={casaDest?.nome ?? null}
          transferencia={nfeTransf?.transferenciaId != null}
        />

        <div className="mt-2 flex items-start justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold text-slate-900">
              {nota.emitNome ?? '(sem emissor)'}
            </h1>
            <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-slate-600">
              <span>
                {nota.origemImportacao === 'PEDIDO_FOTO' ? 'Pedido sem nota nº' : 'NFe nº'}{' '}
                <span className="font-mono text-slate-900">
                  {nota.origemImportacao === 'PEDIDO_FOTO'
                    ? (nota.numero ?? '—')
                    : `${nota.numero ?? '—'}/${nota.serie ?? '—'}`}
                </span>
              </span>
              {nota.emitCnpj && (
                <span>
                  CNPJ <span className="font-mono">{maskCnpj(nota.emitCnpj)}</span>
                </span>
              )}
              {nota.dataEmissao && (
                <span>
                  Emissão{' '}
                  <span className="font-mono">
                    {new Date(nota.dataEmissao).toLocaleDateString('pt-BR')}
                  </span>
                </span>
              )}
              <span>
                Total <span className="font-mono font-semibold">{brl(nota.valorTotal)}</span>
              </span>
              {nota.situacao && (
                <span
                  className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                    nota.situacao === 'AUTORIZADA'
                      ? 'bg-emerald-100 text-emerald-800'
                      : nota.situacao === 'CANCELADA' || nota.situacao === 'DENEGADA'
                        ? 'bg-rose-100 text-rose-800'
                        : 'bg-slate-100 text-slate-700'
                  }`}
                >
                  {nota.situacao}
                </span>
              )}
            </div>
            {nota.origemImportacao === 'PEDIDO_FOTO' ? (
              <div className="mt-1 text-xs text-slate-500">
                Lido da foto do pedido — confira os itens com o papel.{' '}
                {urlFotoPedido(nota.xmlStoragePath) && (
                  <a
                    href={urlFotoPedido(nota.xmlStoragePath)!}
                    target="_blank"
                    rel="noreferrer"
                    className="font-medium text-sky-700 underline"
                  >
                    ver a foto do pedido
                  </a>
                )}
                {(nota.fotosExtras ?? []).map((p, i) =>
                  urlFotoPedido(p) ? (
                    <a
                      key={p}
                      href={urlFotoPedido(p)!}
                      target="_blank"
                      rel="noreferrer"
                      className="ml-2 font-medium text-sky-700 underline"
                    >
                      foto {i + 2}
                    </a>
                  ) : null,
                )}
              </div>
            ) : (
              <div className="mt-1 font-mono text-[10px] text-slate-400">{nota.chave}</div>
            )}
            {nota.origemImportacao === 'NFSE_PDF' && (
              <p className="mt-2 rounded-md border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs text-indigo-900">
                Nota de <b>serviço</b>: não tem insumo nem entrada de estoque. As parcelas já estão no contas a pagar.{' '}
                {urlFotoPedido(nota.xmlStoragePath) && (
                  <a
                    href={urlFotoPedido(nota.xmlStoragePath)!}
                    target="_blank"
                    rel="noreferrer"
                    className="font-medium underline"
                  >
                    ver a nota
                  </a>
                )}
              </p>
            )}
            {nfeTransf?.transferenciaId && (
              <p className="mt-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                ⚠️ Esta é a nota fiscal da <b>transferência #{nfeTransf.numero}</b> entre casas. O estoque entra pelo
                recebimento da transferência —{' '}
                <Link href={`/movimento/transferencias/${nfeTransf.transferenciaId}/nfe`} className="underline">
                  ver a transferência
                </Link>
                . Não lance os itens por aqui, senão a entrada fica em dobro.
              </p>
            )}
            {algumLancado && (
              <Link
                href={`/movimento/transferencias/nova?notaId=${id}`}
                className="mt-2 inline-block rounded-md border border-sky-300 bg-sky-50 px-2.5 py-1 text-xs font-medium text-sky-800 hover:bg-sky-100"
              >
                ↔ Transferir pra outra casa
              </Link>
            )}
          </div>
          <BotoesCabecalho
            notaId={id}
            totalItens={totalItens}
            mapeados={mapeados}
            lancados={lancados}
            canLancar={mapeados > 0 && !todosLancados && nota.situacao !== 'CANCELADA' && nota.situacao !== 'DENEGADA'}
            duplicatas={duplicatas.map((d) => ({
              id: d.id,
              numero: d.numero,
              dataVencimento: d.dataVencimento,
              valor: d.valor,
              jaCriadaContaPagar: d.contaPagarId != null,
            }))}
            categorias={categorias.map((c) => ({
              id: c.id,
              descricao: c.descricao ?? `(sem descrição) ${c.codigoExterno}`,
              tipo: c.tipo,
            }))}
            temFornecedor={nota.fornecedorId != null}
            canAntecipar={
              nota.fornecedorId != null &&
              contasPagar.length === 0 &&
              !algumLancado &&
              duplicatas.every((d) => d.contaPagarId == null) &&
              nota.situacao !== 'CANCELADA' &&
              nota.situacao !== 'DENEGADA'
            }
            valorAntecipar={
              duplicatas.length
                ? duplicatas.reduce((a, d) => a + Number(d.valor), 0)
                : Number(nota.valorTotal ?? 0)
            }
            categoriaSugerida={categoriaSugerida}
            pagamentoXml={(nota.pagamentoXml as PagamentoXml | null) ?? null}
            valorTotalNota={valorTotalNota > 0 ? valorTotalNota : null}
            dataEmissao={nota.dataEmissao ? dateToBrYmd(new Date(nota.dataEmissao)) : null}
            cartoes={cartoesEmpresa}
            contasCartao={contasEmpresa}
            cartaoAtual={cartaoAtual}
            lerPagamentoXml={
              nota.origemImportacao === 'SEFAZ_DFE' &&
              nota.pagamentoXml == null &&
              duplicatas.length === 0
            }
          />
        </div>

        {/* Card de aviso quando a nota nao tem fornecedor vinculado.
            Sem fornecedor, nao da pra criar contas a pagar (financeiro). */}
        {!nota.fornecedorId && (
          <div className="mt-4 flex items-start justify-between gap-4 rounded-xl border border-amber-300 bg-amber-50 p-4">
            <div className="flex-1">
              <p className="text-sm font-semibold text-amber-900">
                ⚠ Esta nota não tem fornecedor vinculado
              </p>
              <p className="mt-1 text-xs text-amber-800">
                O CNPJ <span className="font-mono">
                  {nota.emitCnpj ? maskCnpj(nota.emitCnpj) : '—'}
                </span> ({nota.emitNome ?? '—'}) não bate com nenhum fornecedor cadastrado nesta filial.
                Sem fornecedor, o estoque pode ser lançado, mas não dá pra criar contas a pagar.
                Vincule um existente ou crie a partir dos dados da NFe.
              </p>
              <CadastrarPeloCnpj notaId={id} cnpjInicial={nota.emitCnpj} />
            </div>
            <VincularFornecedorBtn
              notaId={id}
              filialId={nota.filialId}
              fornecedoresDisponiveis={fornecedoresDaFilial.map((f) => ({
                id: f.id,
                nome: f.nome ?? '(sem nome)',
                cnpjOuCpf: f.cnpjOuCpf,
              }))}
              emitCnpj={nota.emitCnpj}
              emitNome={nota.emitNome}
              emitUf={nota.emitUf}
              emitCidade={nota.emitCidade}
            />
          </div>
        )}

        {/* Fornecedor já vinculado: mostra quem é e deixa trocar enquanto a
            nota não gerou conta a pagar (vínculo errado no clique). */}
        {nota.fornecedorId && (
          <div className="mt-4 flex items-center justify-between gap-4 rounded-xl border border-slate-200 bg-white p-3">
            <div className="min-w-0 text-xs text-slate-600">
              Fornecedor vinculado:{' '}
              <span className="font-medium text-slate-900">{fornecedorAtual?.nome ?? '(sem nome)'}</span>
              {fornecedorAtual?.cnpjOuCpf && (
                <span className="ml-1 font-mono text-[10px] text-slate-500">{maskCnpj(fornecedorAtual.cnpjOuCpf)}</span>
              )}
              {!podeEscolherFornecedor && (
                <span className="ml-2 text-[11px] text-slate-400">
                  (já tem conta a pagar — pra trocar, exclua as parcelas antes)
                </span>
              )}
              {/* Pix já na nota (22/10/2026): conferido contra o CPF/CNPJ. */}
              <div className="mt-1 flex items-center gap-1 text-[11px]">
                <span className="text-slate-500">Pix:</span>
                <EditPix
                  fornecedorId={nota.fornecedorId}
                  chaveAtual={fornecedorAtual?.chavePix ?? null}
                  favorecidoAtual={fornecedorAtual?.pixFavorecido ?? null}
                  docFornecedor={fornecedorAtual?.cnpjOuCpf ?? null}
                />
              </div>
            </div>
            {podeEscolherFornecedor && (
              <VincularFornecedorBtn
                notaId={id}
                filialId={nota.filialId}
                fornecedoresDisponiveis={fornecedoresDaFilial
                  .filter((f) => f.id !== nota.fornecedorId)
                  .map((f) => ({
                    id: f.id,
                    nome: f.nome ?? '(sem nome)',
                    cnpjOuCpf: f.cnpjOuCpf,
                  }))}
                emitCnpj={nota.emitCnpj}
                emitNome={nota.emitNome}
                emitUf={nota.emitUf}
                emitCidade={nota.emitCidade}
                trocar
              />
            )}
          </div>
        )}

        {/* Como se paga (boleto | Pix confirmando a chave) — informado NA ENTRADA
            da nota, não na hora de pagar (dono 23/11/2026). */}
        {nota.situacao !== 'CANCELADA' && nota.situacao !== 'DENEGADA' && <FormaPagamentoNota notaId={id} />}

        {/* Pago no cartão de crédito: qual cartão, parcelas e o encontro com a fatura */}
        {nota.situacao !== 'CANCELADA' && nota.situacao !== 'DENEGADA' && (
          <CartaoNota
            notaId={id}
            cartoes={cartoesEmpresa}
            contas={contasEmpresa}
            atual={cartaoAtual}
            valorTotal={valorTotalNota}
            achadas={parcelasCartao}
            debito={debitoCartao}
            contasAbertas={cartaoAtual ? contasPagar.length : 0}
          />
        )}

        {/* Card: pedido de compra vinculado a esta NF */}
        {pedido && (
          <div className="mt-4 rounded-xl border border-emerald-300 bg-emerald-50 p-4">
            <div className="flex items-start justify-between gap-4">
              <div className="flex-1">
                <p className="text-sm font-semibold text-emerald-900">
                  ✓ NF vinculada ao Pedido de Compra #{pedido.numero}
                </p>
                <p className="mt-1 text-xs text-emerald-800">
                  Status:{' '}
                  <span className="font-medium">{pedido.status.replace('_', ' ')}</span>
                  {pedido.cotacaoNumero && (
                    <>
                      {' · '}Originado da cotação #{pedido.cotacaoNumero}
                    </>
                  )}
                  {pedido.valorTotal && (
                    <>
                      {' · '}Valor pedido <span className="font-mono">{brl(Number(pedido.valorTotal))}</span> vs NF{' '}
                      <span className="font-mono">{brl(Number(nota.valorTotal ?? 0))}</span>
                    </>
                  )}
                  {pedido.reconciliadoEm && (
                    <span className="ml-2 rounded bg-emerald-200 px-1.5 py-0.5 text-[10px] font-medium text-emerald-900">
                      RECONCILIADO
                    </span>
                  )}
                </p>
              </div>
              <Link
                href={`/cotacao/${pedido.cotacaoId ?? ''}`}
                className="rounded-md border border-emerald-400 bg-white px-3 py-1.5 text-xs font-medium text-emerald-800 hover:bg-emerald-50"
              >
                Ver pedido
              </Link>
            </div>
          </div>
        )}

        {/* Card: contas a pagar geradas por esta NF */}
        {contasPagar.length > 0 && (
          <div className="mt-4 rounded-xl border border-slate-200 bg-white p-4">
            <div className="flex items-start justify-between gap-4">
              <div className="flex-1">
                <p className="text-sm font-semibold text-slate-900">
                  💳 Contas a pagar desta nota
                </p>
                <div className="mt-2 space-y-1">
                  {contasPagar.map((c) => (
                    <div key={c.id} className="flex flex-wrap items-center gap-x-3 text-xs text-slate-700">
                      <span>
                        {c.totalParcelas && c.totalParcelas > 1
                          ? `Parcela ${c.parcela}/${c.totalParcelas}`
                          : 'Parcela única'}
                      </span>
                      <span>vence {formatDate(c.dataVencimento)}</span>
                      <span className="font-mono font-medium">{brl(Number(c.valor))}</span>
                      {c.dataPagamento ? (
                        <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] text-emerald-800">
                          pago {formatDate(c.dataPagamento)}
                        </span>
                      ) : (
                        <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] text-amber-800">
                          em aberto
                        </span>
                      )}
                      {!c.boleto && <span className="text-[10px] text-slate-400">sem boleto anexado</span>}
                      {c.boleto && (
                        <a
                          href={`${process.env.NEXT_PUBLIC_SUPABASE_URL}/storage/v1/object/public/producao-fotos/${c.boleto}`}
                          target="_blank"
                          rel="noreferrer"
                          className="text-[10px] text-emerald-700 underline"
                        >
                          📎 ver boleto/recibo
                        </a>
                      )}
                      {c.valorNota != null && (
                        <span className="text-[10px] text-amber-700">
                          boleto = nota {brl(Number(c.valorNota))} + acréscimo financeiro{' '}
                          {brl(Number(c.valor) - Number(c.valorNota))}
                        </span>
                      )}
                      <Link
                        href={`/financeiro/conta/${c.id}`}
                        className="text-[10px] text-sky-700 underline hover:text-sky-900"
                        title="Abrir a conta — dá pra ajustar o valor quando o boleto veio diferente da nota"
                      >
                        abrir conta / valor do boleto
                      </Link>
                    </div>
                  ))}
                </div>
                {contasPagar.some((c) => !c.boleto) && <ReciboPeloCelular notaId={nota.id} />}
              </div>
              <Link
                href={`/financeiro?filialId=${nota.filialId}&origem=NFE&tipoData=vencimento&dataIni=${contasPagar[0].dataVencimento}&dataFim=${contasPagar[contasPagar.length - 1].dataVencimento}`}
                className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Ver no financeiro
              </Link>
            </div>
          </div>
        )}

        {confronto && (
          <ConfrontoPedido confronto={confronto} notaNumero={nota.numero} casaNome={casa?.nome ?? null} />
        )}

        {/* Card: candidatos a vincular manualmente quando auto-match nao pegou */}
        {!pedido && pedidosCandidatos.length > 0 && (
          <div className="mt-4 rounded-xl border border-sky-300 bg-sky-50 p-4">
            <p className="text-sm font-semibold text-sky-900">
              💡 {pedidosCandidatos.length} pedido(s) de compra deste fornecedor sem NF vinculada
            </p>
            <p className="mt-1 text-xs text-sky-800">
              Auto-match não vinculou (ambíguo ou pedido fora da janela de 60 dias). Vincule manualmente:
            </p>
            <div className="mt-3 space-y-1">
              {pedidosCandidatos.slice(0, 5).map((p) => (
                <div
                  key={p.id}
                  className="flex items-center justify-between rounded-md border border-sky-200 bg-white px-3 py-2 text-xs"
                >
                  <div>
                    <span className="font-medium">Pedido #{p.numero}</span>
                    <span className="ml-2 text-slate-500">
                      {p.status.replace('_', ' ')} ·{' '}
                      {brl(Number(p.valorTotal ?? 0))} ·{' '}
                      {new Date(p.criadoEm).toLocaleDateString('pt-BR')}
                    </span>
                  </div>
                  <form action={`/api/nota-compra/${id}/vincular-pedido`} method="POST">
                    <input type="hidden" name="pedidoCompraId" value={p.id} />
                    <button
                      type="submit"
                      className="rounded border border-sky-400 bg-sky-100 px-2 py-0.5 text-xs text-sky-900 hover:bg-sky-200"
                    >
                      Vincular
                    </button>
                  </form>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Cobrado na nota e não entregue — cobrar fornecedor até resolver */}
        {faltasConferencia.length > 0 && (
          <div className="mt-6 rounded-xl border-2 border-rose-400 bg-rose-50 p-4">
            <p className="text-sm font-semibold text-rose-900">
              ⚠ {brl(valorFaltanteConferencia)} cobrados na nota e NÃO entregues — cobrar o
              fornecedor (reposição ou crédito):
            </p>
            <ul className="mt-1 list-disc pl-5 text-xs text-rose-800">
              {faltasConferencia.map((f) => (
                <li key={f.descricao ?? ''}>
                  {f.descricao}: faltaram {f.faltou.toLocaleString('pt-BR')} {f.unidade} ({brl(f.valor)})
                </li>
              ))}
            </ul>
            {conferencia.obs && (
              <p className="mt-1 text-xs text-rose-700">Obs: {conferencia.obs}</p>
            )}
          </div>
        )}

        {/* Conferência de recebimento — com a nota na mão */}
        {totalItens > 0 && (
          <div className="mt-6">
            {conferencia.conferidaEm && (
              <p className="mb-2 text-xs text-emerald-700">
                ✓ Conferida
                {conferencia.conferidaPor ? ` por ${conferencia.conferidaPor}` : ' (quem: não registrado)'} em{' '}
                {new Date(conferencia.conferidaEm).toLocaleString('pt-BR', {
                  timeZone: 'America/Sao_Paulo',
                  dateStyle: 'short',
                  timeStyle: 'short',
                })}
              </p>
            )}
            <ConferirNota
              notaId={id}
              jaConferida={conferencia.conferidaEm != null}
              obsAtual={conferencia.obs}
              itens={itens.map((i) => ({
                id: i.id,
                descricao: i.descricao ?? 'item',
                quantidade: String(i.quantidade),
                unidade: i.unidade ?? 'un',
                qtdRecebida: conferencia.porItem.get(i.id) ?? null,
              }))}
            />
          </div>
        )}

        <div className="mt-6 grid grid-cols-3 gap-3">
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-[11px] font-medium uppercase tracking-wide text-slate-500">
              Itens
            </p>
            <p className="mt-1 text-2xl font-bold text-slate-900">{totalItens}</p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-[11px] font-medium uppercase tracking-wide text-slate-500">
              Vinculados
            </p>
            <p className="mt-1 text-2xl font-bold text-slate-900">
              {mapeados}{' '}
              <span className="text-sm font-normal text-slate-500">
                ({progresso.toFixed(0)}%)
              </span>
            </p>
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-slate-100">
              <div
                className="h-full rounded-full bg-emerald-500 transition-all"
                style={{ width: `${progresso}%` }}
              />
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-[11px] font-medium uppercase tracking-wide text-slate-500">
              Lançados no estoque
            </p>
            <p className="mt-1 text-2xl font-bold text-slate-900">
              {lancados}
              {todosLancados && (
                <span className="ml-2 rounded bg-emerald-100 px-1.5 py-0.5 text-xs font-medium text-emerald-800">
                  ✓ Tudo lançado
                </span>
              )}
            </p>
          </div>
        </div>

        {/* Breakdown de valores e fator de rateio */}
        {(temRateio || valorFrete > 0 || valorDesconto > 0) && (
          <div className="mt-6 rounded-xl border border-sky-200 bg-sky-50 p-4">
            <h3 className="text-sm font-semibold text-sky-900">
              Composição do custo
            </h3>
            <p className="mt-0.5 text-[11px] text-sky-800">
              Frete e outras despesas são rateados proporcionalmente pelos itens
              ao lançar no estoque. O custo médio (MPM) do produto absorve essa
              distribuição automaticamente.
            </p>
            <div className="mt-3 grid grid-cols-2 gap-4 text-xs sm:grid-cols-4">
              <div>
                <p className="text-[10px] font-medium uppercase tracking-wide text-sky-700">
                  Produtos
                </p>
                <p className="mt-0.5 font-mono font-semibold text-slate-900">
                  {brl(valorProdutos)}
                </p>
              </div>
              <div>
                <p className="text-[10px] font-medium uppercase tracking-wide text-sky-700">
                  Frete + outros
                </p>
                <p className="mt-0.5 font-mono font-semibold text-slate-900">
                  {brl(totalDespesas)}
                </p>
                {(valorFrete > 0 || valorSeguro > 0 || valorOutros > 0 || valorDesconto > 0) && (
                  <p className="mt-0.5 text-[9px] text-slate-500">
                    {valorFrete > 0 && `frete ${brl(valorFrete)} · `}
                    {valorSeguro > 0 && `seguro ${brl(valorSeguro)} · `}
                    {valorOutros > 0 && `outros ${brl(valorOutros)} · `}
                    {valorDesconto > 0 && `−desconto ${brl(valorDesconto)}`}
                  </p>
                )}
              </div>
              <div>
                <p className="text-[10px] font-medium uppercase tracking-wide text-sky-700">
                  Total NFe
                </p>
                <p className="mt-0.5 font-mono font-semibold text-slate-900">
                  {brl(valorTotalNota)}
                </p>
              </div>
              <div>
                <p
                  className="text-[10px] font-medium uppercase tracking-wide text-sky-700"
                  title="Multiplicador aplicado ao valor de cada item pra incluir o frete proporcionalmente"
                >
                  Fator de rateio
                </p>
                <p className="mt-0.5 font-mono font-semibold text-slate-900">
                  ×{fatorRateio.toFixed(4)}
                </p>
                <p className="mt-0.5 text-[9px] text-slate-500">
                  +{((fatorRateio - 1) * 100).toFixed(2)}% no custo
                </p>
              </div>
            </div>
          </div>
        )}

        {(vinculosSeguros.length > 0 || sugestoes.size > 0) && (
          <VincularPeloPedidoBtn
            vinculos={vinculosSeguros}
            pedidos={pedidosSugeridos}
            outrosSugeridos={sugestoes.size - vinculosSeguros.length}
          />
        )}

        {/* No celular a tabela não cabe: a coluna "Produto interno" (onde se vincula
            o insumo) ficava cortada e sem como chegar nela. Agora rola pro lado. */}
        <p className="mt-6 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900 md:hidden">
          👉 Arraste a tabela para o lado: o vínculo do insumo fica na última coluna, <b>Produto interno</b>.
        </p>
        <div className="mt-2 overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm md:mt-6">
          <table className="w-full min-w-[820px] text-sm md:min-w-0">
            <thead className="bg-slate-50 text-left text-xs font-medium uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-3 py-2">#</th>
                <th className="px-3 py-2">Código forn.</th>
                <th className="px-3 py-2">EAN</th>
                <th className="px-3 py-2">Descrição</th>
                <th className="px-3 py-2 text-right">Qtd</th>
                <th className="px-3 py-2">Un</th>
                <th className="px-3 py-2 text-right">Unit.</th>
                <th className="px-3 py-2 text-right">Total</th>
                <th className="px-3 py-2">Produto interno</th>
              </tr>
            </thead>
            <tbody>
              {itens.length === 0 ? (
                <tr>
                  <td colSpan={9} className="px-4 py-6 text-center text-xs text-slate-500">
                    Nota sem itens detalhados.
                  </td>
                </tr>
              ) : (
                itens.map((it) => (
                  <ItemRow
                    key={it.id}
                    item={{
                      id: it.id,
                      numeroItem: it.numeroItem,
                      codigoProdutoFornecedor: it.codigoProdutoFornecedor,
                      ean: it.ean,
                      descricao: it.descricao,
                      unidade: it.unidade,
                      quantidade: it.quantidade,
                      valorUnitario: it.valorUnitario,
                      valorTotal: it.valorTotal,
                      produtoId: it.produtoId,
                      produtoNome: it.produtoNome,
                      produtoTipo: it.produtoTipo,
                      produtoUnidade: it.produtoUnidade,
                      produtoFornecedorId: it.produtoFornecedorId,
                      fatorConversao: it.fatorConversao,
                      lancado: idsLancados.has(it.id),
                      qtdLancada: qtdLancadaPorItem.get(it.id) ?? null,
                    }}
                    produtosDisponiveis={produtosDisponiveis.map((p) => ({
                      id: p.id,
                      nome: p.nome ?? '(sem nome)',
                      tipo: p.tipo,
                      unidade: p.unidade,
                      volumeMl: p.volumeMl != null ? Number(p.volumeMl) : null,
                      codigo: p.codigoPersonalizado,
                    }))}
                    filialId={nota.filialId}
                    sugestaoPedido={idsLancados.has(it.id) ? null : (sugestoes.get(it.id) ?? null)}
                  />
                ))
              )}
            </tbody>
          </table>
        </div>

        {algumLancado && !todosLancados && (
          <p className="mt-3 text-xs text-slate-500">
            Alguns itens já foram lançados (linhas cinzas). Relance para trazer os que faltam —
            a API pula itens já lançados automaticamente.
          </p>
        )}
      </section>
    </main>
  );
}
