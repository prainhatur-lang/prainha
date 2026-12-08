// POST /api/nota-compra/[id]/lancar-estoque
// Lança todos os itens mapeados da nota como ENTRADA_COMPRA em movimento_estoque
// e atualiza produto.estoqueAtual + produto_fornecedor.ultimoPrecoCusto/ultimaCompraEm.
//
// CUSTEIO:
//  - Aplica FATOR DE RATEIO da NFe (frete + outras despesas - desconto)
//    proporcionalmente ao valor de cada item: custoTotalReal = valorItem × fator.
//    Ex: NFe 1500 produtos + 30 frete = 1530 total → fator 1.02 → cada item
//    paga proporcionalmente o frete.
//  - Atualiza produto.precoCusto via MÉDIA PONDERADA MÓVEL (MPM):
//    novoCusto = (saldoAnterior×custoAnterior + qtdEntrada×custoEntrada) / saldoNovo
//
// Idempotente: se já existe movimento com notaCompraItemId, pula aquele item.
// Erro se nenhum item está mapeado.
//
// Conversão de unidade: usa o fator de produto_fornecedor (se existir) pra
// converter da unidade do fornecedor (kg fatura pacote) pra unidade interna.
// Se não existe mapeamento, assume fator 1.
//
// CONTAS A PAGAR (NEW):
//  - Body opcional: { categoriaId: uuid }
//  - Se ha duplicatas em nota_compra_duplicata e nenhuma virou conta_pagar
//    ainda, cria 1 conta_pagar por duplicata (origem='NFE', notaCompraId,
//    categoriaId, fornecedorId vindo da nota).
//  - Se ja tem (contaPagarId nao null), pula — idempotente.
//  - Se a nota nao tem duplicatas, nao cria nada (compra a vista, fornecedor
//    nao preencheu cobr no XML, etc.).

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { db, schema } from '@concilia/db';
import { contasDoPedidoPraNota, ligarDuplicatasAoPedido } from '@/lib/pedido-encomenda';
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { aplicarMpmEntrada, fatorRateioNfe } from '@/lib/custo-medio';
import { produtoQueRecebeEntrada } from '@/lib/estoque-onde-fica';
import { lerConferenciaNota } from '@/lib/nota-conferencia';
import { fatorDoItemNota } from '@/lib/fator-nota-item';
import { gravarCartaoDaNota } from '@/lib/nota-cartao';
import { acharContaMesmoPedido, fornecedoresMesmaEmpresa, msgContaDuplicada } from '@/lib/conta-duplicada';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const Body = z.object({
  categoriaId: z.string().uuid().nullable().optional(),
  // Compra paga no cartão de crédito (12/11/2026): grava o cartão na nota e
  // NÃO cria conta a pagar — quem paga é a fatura. Sem este campo, tudo igual.
  cartao: z
    .object({
      banco: z.string().min(1).max(60),
      final: z.string().min(1).max(8),
      parcelas: z.number().int().min(1).max(36),
    })
    .nullable()
    .optional(),
});

// Trava por nota (08/12/2026): dois "Lançar" ao mesmo tempo (clique duplo,
// botão em duas abas) passavam juntos pela conferência "já lançado?" e cada um
// gravava a entrada no estoque e a conta a pagar — o Hortifruti Itabaiana da
// Tabuará (R$ 408) e a HNK do Bar saíram com 2 contas e o estoque em dobro.
// Agora o segundo espera o primeiro terminar e, ao entrar, já acha tudo
// lançado (itens pulados, parcelas com conta). O lançamento em si é o mesmo.
export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'lancar_estoque_nota:' + id}))`);
    return lancarNota(req, ctx);
  });
}

async function lancarNota(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return NextResponse.json({ error: 'id invalido' }, { status: 400 });
  }

  // Body opcional: { categoriaId } pra criar contas a pagar
  const json = await req.json().catch(() => ({}));
  const parsed = Body.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: 'body invalido' }, { status: 400 });
  }
  const categoriaId = parsed.data.categoriaId ?? null;
  const cartao = parsed.data.cartao ?? null;

  const [nota] = await db
    .select({
      id: schema.notaCompra.id,
      filialId: schema.notaCompra.filialId,
      fornecedorId: schema.notaCompra.fornecedorId,
      numero: schema.notaCompra.numero,
      origemImportacao: schema.notaCompra.origemImportacao,
      dataEmissao: schema.notaCompra.dataEmissao,
      dataEntrada: schema.notaCompra.dataEntrada,
      situacao: schema.notaCompra.situacao,
      valorTotal: schema.notaCompra.valorTotal,
      valorProdutos: schema.notaCompra.valorProdutos,
      valorFrete: schema.notaCompra.valorFrete,
      valorSeguro: schema.notaCompra.valorSeguro,
      valorOutros: schema.notaCompra.valorOutros,
      valorDesconto: schema.notaCompra.valorDesconto,
    })
    .from(schema.notaCompra)
    .where(eq(schema.notaCompra.id, id))
    .limit(1);
  if (!nota) return NextResponse.json({ error: 'nota nao encontrada' }, { status: 404 });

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
  if (!link) return NextResponse.json({ error: 'sem acesso' }, { status: 403 });

  if (nota.situacao === 'CANCELADA' || nota.situacao === 'DENEGADA') {
    return NextResponse.json(
      { error: `nao pode lancar nota ${nota.situacao}` },
      { status: 400 },
    );
  }

  // Pedido em dobro (27/10/2026, Rio Mar nº 2560): mesma empresa (outro
  // cadastro do mesmo grupo/CNPJ/chave Pix), mesmo valor e mesmo número que
  // OUTRO pedido já lançado = a mesma compra. Recusa antes de mexer no estoque.
  // Conta digitada na mão (sem nota ligada) não trava: é aproveitada abaixo.
  if (nota.origemImportacao === 'PEDIDO_FOTO' && nota.fornecedorId && nota.numero != null) {
    const dup = await acharContaMesmoPedido({
      filialId: nota.filialId,
      fornecedorId: nota.fornecedorId,
      valor: nota.valorTotal ?? 0,
      numeros: [String(nota.numero)],
      ignorarNotaCompraId: id,
    }).catch(() => null);
    if (dup) {
      const [ligada] = dup.notaCompraId
        ? [{ id: dup.notaCompraId }]
        : await db
            .select({ id: schema.notaCompraDuplicata.id })
            .from(schema.notaCompraDuplicata)
            .where(
              and(
                eq(schema.notaCompraDuplicata.contaPagarId, dup.id),
                sql`${schema.notaCompraDuplicata.notaCompraId} <> ${id}`,
              ),
            )
            .limit(1);
      if (ligada) {
        return NextResponse.json({ error: msgContaDuplicada(dup), duplicada: dup }, { status: 409 });
      }
    }
  }

  const itens = await db
    .select({
      id: schema.notaCompraItem.id,
      produtoId: schema.notaCompraItem.produtoId,
      quantidade: schema.notaCompraItem.quantidade,
      valorUnitario: schema.notaCompraItem.valorUnitario,
      valorTotal: schema.notaCompraItem.valorTotal,
      ean: schema.notaCompraItem.ean,
      codigoProdutoFornecedor: schema.notaCompraItem.codigoProdutoFornecedor,
      descricao: schema.notaCompraItem.descricao,
    })
    .from(schema.notaCompraItem)
    .where(
      and(
        eq(schema.notaCompraItem.notaCompraId, id),
        isNotNull(schema.notaCompraItem.produtoId),
      ),
    );

  if (itens.length === 0) {
    return NextResponse.json(
      { error: 'nenhum item mapeado — vincule os produtos primeiro' },
      { status: 400 },
    );
  }

  // Pago no cartão: marca a nota antes de mexer no estoque (cartão inválido
  // recusa sem lançar nada).
  if (cartao) {
    const g = await gravarCartaoDaNota({ notaId: id, filialId: nota.filialId, cartao });
    if (!g.ok) return NextResponse.json({ error: g.erro }, { status: 400 });
  }

  const dataMov = nota.dataEntrada ?? nota.dataEmissao ?? new Date();

  // Conferência de recebimento: se registrada, o estoque entra pelo que CHEGOU,
  // não pelo que a nota cobra (item cobrado e não entregue não vira saldo).
  const conferencia = await lerConferenciaNota(id);

  // Fator de rateio da NFe: distribui frete/outros/desconto proporcionalmente
  // ao valor dos produtos. Ex: vNF 1530 / vProd 1500 = 1.02 → cada item paga
  // 2% extra. Default 1 (sem rateio) se nota não tem detalhamento.
  const fatorRateio = fatorRateioNfe({
    valorTotal: nota.valorTotal,
    valorProdutos: nota.valorProdutos,
  });

  let lancados = 0;
  let pulados = 0;

  for (const item of itens) {
    if (!item.produtoId) continue;

    const [jaMov] = await db
      .select({ id: schema.movimentoEstoque.id })
      .from(schema.movimentoEstoque)
      .where(eq(schema.movimentoEstoque.notaCompraItemId, item.id))
      .limit(1);
    if (jaMov) {
      pulados++;
      continue;
    }

    // Busca mapeamento produto×fornecedor pra fator e pra atualizar último custo.
    // Sem vínculo do produto, usa o do mesmo código/EAN (mesma embalagem) —
    // antes caía em 1 e a caixa com 24 virava 1 un (Corona, 14/10/2026).
    const { fator, pfId } = await fatorDoItemNota({
      fornecedorId: nota.fornecedorId,
      produtoId: item.produtoId,
      codigo: item.codigoProdutoFornecedor,
      ean: item.ean,
    });

    const qtdNota = Number(item.quantidade ?? 0);
    const qtdRecebidaConf = conferencia.porItem.get(item.id);
    const qtdFornecedor = qtdRecebidaConf ?? qtdNota;
    if (qtdFornecedor <= 0) {
      // conferido como "não veio" — nada entra no estoque
      pulados++;
      continue;
    }
    // Se a conferência diz que veio menos (ou mais), o custo entra proporcional
    // à quantidade real — a diferença cobrada fica pra crédito/reposição.
    const proporcao = qtdRecebidaConf != null && qtdNota > 0 ? qtdRecebidaConf / qtdNota : 1;
    const valorBrutoItem = Number(item.valorTotal ?? 0) * proporcao; // valor do produto SEM frete
    // Custo total real do item = valorBruto × fator de rateio
    const custoTotalRealItem = valorBrutoItem * fatorRateio;
    // Converte qtd pra unidade interna do produto
    const qtdInterna = qtdFornecedor * fator;
    // Custo unitário INTERNO (já com rateio + conversão)
    const precoInternoComRateio = qtdInterna > 0 ? custoTotalRealItem / qtdInterna : 0;
    // Mantemos também o preço sem rateio pra registro no produto_fornecedor
    const precoFornecedorSemRateio = Number(item.valorUnitario ?? 0);
    const precoInternoSemRateio =
      fator > 0 ? precoFornecedorSemRateio / fator : precoFornecedorSemRateio;

    // Regra do dono (16/11/2026): ou é insumo ou é o produto. Item mapeado no
    // produto de venda que é revenda 1:1 de um insumo entra no INSUMO (é de lá
    // que a venda baixa) — o produto de venda não guarda saldo.
    const produtoEstoqueId = await produtoQueRecebeEntrada(item.produtoId);

    await db.insert(schema.movimentoEstoque).values({
      filialId: nota.filialId,
      produtoId: produtoEstoqueId,
      tipo: 'ENTRADA_COMPRA',
      quantidade: qtdInterna.toFixed(4),
      precoUnitario: precoInternoComRateio.toFixed(6),
      valorTotal: custoTotalRealItem.toFixed(2),
      dataHora: dataMov,
      notaCompraItemId: item.id,
      criadoPor: user.id,
      observacao:
        [
          fatorRateio !== 1 ? `rateio frete/despesas: ×${fatorRateio.toFixed(4)}` : null,
          proporcao !== 1
            ? `conferência: entrou ${qtdFornecedor} de ${qtdNota} da nota`
            : null,
        ]
          .filter(Boolean)
          .join(' · ') || null,
    });

    // MPM: atualiza estoqueAtual + precoCusto via média ponderada
    await aplicarMpmEntrada({
      produtoId: produtoEstoqueId,
      qtdEntrada: qtdInterna,
      custoEntrada: precoInternoComRateio,
    });

    if (pfId) {
      // Mantém o "preço de etiqueta" do fornecedor (sem rateio) pra
      // comparar próximas compras facilmente. Quem absorve o frete é
      // o produto.precoCusto via MPM.
      await db
        .update(schema.produtoFornecedor)
        .set({
          ultimoPrecoCusto: precoFornecedorSemRateio.toFixed(4),
          ultimoPrecoCustoUnidade: precoInternoSemRateio.toFixed(6),
          ultimaCompraEm: dataMov,
        })
        .where(eq(schema.produtoFornecedor.id, pfId));
    }

    lancados++;
  }

  // ===== CONTAS A PAGAR (a partir das duplicatas do XML) =====
  // Le as duplicatas que ainda nao viraram conta_pagar e cria.
  // Se a nota nao tem fornecedorId, nao da pra criar (financeiro precisa
  // de fornecedor) — pula com aviso.
  let contasCriadas = 0;
  let contasPuladas = 0;
  let contasAproveitadas = 0;
  // Nota no cartão não vira conta a pagar (a fatura é que é paga).
  if (nota.fornecedorId && !cartao) {
    const duplicatas = await db
      .select({
        id: schema.notaCompraDuplicata.id,
        numero: schema.notaCompraDuplicata.numero,
        dataVencimento: schema.notaCompraDuplicata.dataVencimento,
        valor: schema.notaCompraDuplicata.valor,
      })
      .from(schema.notaCompraDuplicata)
      .where(
        and(
          eq(schema.notaCompraDuplicata.notaCompraId, id),
          isNull(schema.notaCompraDuplicata.contaPagarId),
        ),
      );

    // Pedido sob encomenda: as parcelas já viraram conta no pedido (entrada +
    // restante). A nota só aponta as duplicatas pra essas contas — não cria outra.
    const doPedido = duplicatas.length ? await contasDoPedidoPraNota(id) : null;
    if (doPedido && doPedido.parcelas.length) {
      contasAproveitadas += await ligarDuplicatasAoPedido(duplicatas, doPedido.parcelas);
      duplicatas.length = 0;
    }

    const total = duplicatas.length;
    for (let i = 0; i < duplicatas.length; i++) {
      const d = duplicatas[i];
      const parc = total > 1 ? ` — parcela ${i + 1}/${total}` : '';
      const descricaoConta =
        nota.origemImportacao === 'PEDIDO_FOTO'
          ? `Pedido sem nota${nota.numero ? ` nº ${nota.numero}` : ''}${parc}`
          : nota.numero
            ? `NFe nº ${nota.numero}${parc}`
            : `NFe duplicata ${d.numero ?? i + 1}/${total}`;

      // Pedido sem nota: a compra muitas vezes JÁ foi digitada no contas a pagar
      // (mesmo fornecedor, mesmo valor). Nesse caso a parcela aponta pra conta que
      // existe em vez de criar outra. A conta não ganha nota_compra_id: excluir o
      // pedido não apaga o que foi lançado na mão.
      if (nota.origemImportacao === 'PEDIDO_FOTO') {
        // Mesma empresa = todos os cadastros dela nesta casa (grupo, CNPJ, Pix).
        const mesmaEmpresa = await fornecedoresMesmaEmpresa(nota.filialId, nota.fornecedorId);
        // Mesmo número de pedido no histórico da conta manual: aproveita sem
        // olhar a janela de vencimento.
        const porNumero =
          nota.numero != null
            ? await acharContaMesmoPedido({
                filialId: nota.filialId,
                fornecedorId: nota.fornecedorId,
                valor: d.valor,
                numeros: [String(nota.numero)],
                ignorarNotaCompraId: id,
              }).catch(() => null)
            : null;
        if (porNumero && !porNumero.notaCompraId) {
          const [ocupada] = await db
            .select({ id: schema.notaCompraDuplicata.id })
            .from(schema.notaCompraDuplicata)
            .where(eq(schema.notaCompraDuplicata.contaPagarId, porNumero.id))
            .limit(1);
          if (!ocupada) {
            await db
              .update(schema.notaCompraDuplicata)
              .set({ contaPagarId: porNumero.id })
              .where(eq(schema.notaCompraDuplicata.id, d.id));
            contasAproveitadas++;
            continue;
          }
        }
        const [jaExiste] = await db
          .select({ id: schema.contaPagar.id })
          .from(schema.contaPagar)
          .where(
            and(
              eq(schema.contaPagar.filialId, nota.filialId),
              inArray(schema.contaPagar.fornecedorId, mesmaEmpresa),
              eq(schema.contaPagar.valor, d.valor),
              isNull(schema.contaPagar.dataDelete),
              isNull(schema.contaPagar.notaCompraId),
              sql`abs(${schema.contaPagar.dataVencimento} - ${d.dataVencimento}::date) <= 15`,
              sql`NOT EXISTS (SELECT 1 FROM nota_compra_duplicata x WHERE x.conta_pagar_id = ${schema.contaPagar.id})`,
            ),
          )
          .orderBy(sql`abs(${schema.contaPagar.dataVencimento} - ${d.dataVencimento}::date)`)
          .limit(1);
        if (jaExiste) {
          await db
            .update(schema.notaCompraDuplicata)
            .set({ contaPagarId: jaExiste.id })
            .where(eq(schema.notaCompraDuplicata.id, d.id));
          contasAproveitadas++;
          continue;
        }
      }

      const [novaConta] = await db
        .insert(schema.contaPagar)
        .values({
          filialId: nota.filialId,
          criadoPor: user.id,
          criadoEm: new Date(),
          // origem='NFE'; codigoExterno=null ate o agente fazer match
          origem: 'NFE',
          notaCompraId: id,
          fornecedorId: nota.fornecedorId,
          categoriaId: categoriaId,
          parcela: i + 1,
          totalParcelas: total,
          dataVencimento: d.dataVencimento,
          valor: d.valor,
          descricao: descricaoConta,
        })
        .returning({ id: schema.contaPagar.id });

      if (novaConta) {
        await db
          .update(schema.notaCompraDuplicata)
          .set({ contaPagarId: novaConta.id })
          .where(eq(schema.notaCompraDuplicata.id, d.id));
        contasCriadas++;
      }
    }

    // Quantas ja existiam (pra reportar)
    const [stats] = await db
      .select({
        total: schema.notaCompraDuplicata.id,
      })
      .from(schema.notaCompraDuplicata)
      .where(
        and(
          eq(schema.notaCompraDuplicata.notaCompraId, id),
          isNotNull(schema.notaCompraDuplicata.contaPagarId),
        ),
      )
      .limit(1);
    if (stats) contasPuladas = 0; // simplifica: nao contamos as ja existentes
  }

  return NextResponse.json({
    lancados,
    pulados,
    totalMapeados: itens.length,
    fatorRateio,
    contasPagarCriadas: contasCriadas,
    contasPagarPuladas: contasPuladas,
    contasPagarAproveitadas: contasAproveitadas,
    noCartao: cartao != null,
  });
}
