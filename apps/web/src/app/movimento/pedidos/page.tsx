import { redirect } from 'next/navigation';
import { exigirPerm } from '@/lib/exigir-perm';
import Link from 'next/link';
import { createClient } from '@/lib/supabase/server';
import { filiaisDoUsuario } from '@/lib/filiais';
import { escolherFilial } from '@/lib/filial-ativa';
import { db, schema } from '@concilia/db';
import { and, count, desc, eq, gte, inArray, isNull, lte, sql, sum, ne } from 'drizzle-orm';
import { AppHeader } from '@/components/app-header';
import { brl, formatDateTime, int } from '@/lib/format';
import { hojeBr, diasAtrasBr } from '@/lib/datas';
import { fiadoDosPedidos, type FiadoDoPedido } from '@/lib/link-pagamento-fiado';
import { LinkPagamentoFiado } from '@/components/link-pagamento-fiado';

export const dynamic = 'force-dynamic';

interface SP {
  filialId?: string;
  dataIni?: string;
  dataFim?: string;
  page?: string;
}

const PAGE_SIZE = 100;

export default async function PedidosPage(props: { searchParams: Promise<SP> }) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect('/login');
   await exigirPerm(user.id, 'conciliacao.read');

  const filiais = await filiaisDoUsuario(user.id);
  const sp = await props.searchParams;
  const filialSelecionada =
    await escolherFilial(filiais, sp.filialId);
  const dataIni = sp.dataIni && /^\d{4}-\d{2}-\d{2}$/.test(sp.dataIni) ? sp.dataIni : diasAtrasBr(7);
  const dataFim = sp.dataFim && /^\d{4}-\d{2}-\d{2}$/.test(sp.dataFim) ? sp.dataFim : hojeBr();
  const page = Math.max(0, Number(sp.page ?? '0') || 0);

  if (!filialSelecionada) {
    return (
      <main className="min-h-screen bg-slate-50">
        <AppHeader userEmail={user.email} />
        <p className="mx-auto max-w-7xl px-6 py-10 text-sm text-slate-500">
          Nenhuma filial disponível.
        </p>
      </main>
    );
  }

  // TODAS AS CASAS juntas (?filialId=todas): soma só as filiais que o usuário acessa.
  const todas = sp.filialId === 'todas' && filiais.length > 1;
  const idsFiliais = todas ? filiais.map((f) => f.id) : [filialSelecionada.id];
  const filialParam = todas ? 'todas' : filialSelecionada.id;
  const nomeCasa = (id: string) => filiais.find((f) => f.id === id)?.nome ?? '';

  const dtIni = new Date(dataIni + 'T00:00:00-03:00');
  const dtFim = new Date(dataFim + 'T23:59:59-03:00');

  const where = and(
    inArray(schema.pedido.filialId, idsFiliais),
    isNull(schema.pedido.dataDelete),
    gte(schema.pedido.dataFechamento, dtIni),
    lte(schema.pedido.dataFechamento, dtFim),
  );

  const [stats] = await db
    .select({
      qtd: count(),
      total: sum(schema.pedido.valorTotal),
      totalItens: sum(schema.pedido.valorTotalItens),
      totalServico: sum(schema.pedido.totalServico),
      totalDesconto: sum(schema.pedido.totalDesconto),
      qtdComDesconto: sql<string>`COUNT(*) FILTER (WHERE COALESCE(${schema.pedido.totalDesconto}, 0) > 0)`,
    })
    .from(schema.pedido)
    .where(where);

  // Descontos do período: o Faturamento (valor_total) já vem com eles abatidos,
  // então conta 100% de desconto (cortesia, consumo da casa) aparece com R$ 0.
  const maioresDescontos = await db
    .select({
      id: schema.pedido.id,
      filialId: schema.pedido.filialId,
      codigoExterno: schema.pedido.codigoExterno,
      numero: schema.pedido.numero,
      totalDesconto: schema.pedido.totalDesconto,
      valorTotal: schema.pedido.valorTotal,
    })
    .from(schema.pedido)
    .where(and(where, sql`COALESCE(${schema.pedido.totalDesconto}, 0) > 0`))
    .orderBy(desc(schema.pedido.totalDesconto))
    .limit(8);

  const pedidos = await db
    .select({
      id: schema.pedido.id,
      filialId: schema.pedido.filialId,
      codigoExterno: schema.pedido.codigoExterno,
      numero: schema.pedido.numero,
      dataAbertura: schema.pedido.dataAbertura,
      dataFechamento: schema.pedido.dataFechamento,
      nomeCliente: schema.pedido.nomeCliente,
      valorTotal: schema.pedido.valorTotal,
      valorTotalItens: schema.pedido.valorTotalItens,
      totalServico: schema.pedido.totalServico,
      totalDesconto: schema.pedido.totalDesconto,
      valorEntrega: schema.pedido.valorEntrega,
      quantidadePessoas: schema.pedido.quantidadePessoas,
      notaEmitida: schema.pedido.notaEmitida,
      tag: schema.pedido.tag,
    })
    .from(schema.pedido)
    .where(where)
    .orderBy(desc(schema.pedido.dataFechamento))
    .limit(PAGE_SIZE)
    .offset(page * PAGE_SIZE);
  // fiado não pago = vermelho + link de pagamento (dono 09/12/2026)
  const fiado = await fiadoDosPedidos(
    pedidos.map((p) => ({ filialId: p.filialId, codigoExterno: p.codigoExterno })),
  ).catch(() => new Map<string, FiadoDoPedido>());

  // Mesmo período nas outras casas do usuário, lado a lado.
  const comparativo =
    filiais.length > 1
      ? await db
          .select({
            filialId: schema.pedido.filialId,
            qtd: count(),
            total: sum(schema.pedido.valorTotal),
            totalServico: sum(schema.pedido.totalServico),
            totalDesconto: sum(schema.pedido.totalDesconto),
          })
          .from(schema.pedido)
          .where(
            and(
              inArray(schema.pedido.filialId, filiais.map((f) => f.id)),
              isNull(schema.pedido.dataDelete),
              gte(schema.pedido.dataFechamento, dtIni),
              lte(schema.pedido.dataFechamento, dtFim),
            ),
          )
          .groupBy(schema.pedido.filialId)
      : [];

  // Top produtos no período (valor, volume, margem)
  const whereItens = and(
    inArray(schema.pedido.filialId, idsFiliais),
    isNull(schema.pedidoItem.dataDelete),
    isNull(schema.pedido.dataDelete),
    gte(schema.pedido.dataFechamento, dtIni),
    lte(schema.pedido.dataFechamento, dtFim),
    ne(schema.pedidoItem.codigoItemPedidoTipo, 4), // exclui cortesia se for esse codigo
    // Resposta de pergunta sem preço ("1 copo", "Ao ponto", "com gelo") não é
    // produto: é observação do item-pai (tipo 2, R$ 0). Dominava o ranking de
    // volume. Complemento COBRADO (adicional) continua contando.
    sql`NOT (${schema.pedidoItem.codigoItemPedidoTipo} = 2 AND COALESCE(${schema.pedidoItem.valorTotal}, 0) = 0)`,
  );

  const valorProdutoSum = sql<number>`COALESCE(SUM(${schema.pedidoItem.valorTotal}), 0)`;
  const topProdutos = await db
    .select({
      nome: schema.pedidoItem.nomeProduto,
      qtd: sql<string>`COALESCE(SUM(${schema.pedidoItem.quantidade}), 0)::text`,
      valor: sql<string>`${valorProdutoSum}::text`,
    })
    .from(schema.pedidoItem)
    .innerJoin(schema.pedido, eq(schema.pedido.id, schema.pedidoItem.pedidoId))
    .where(whereItens)
    .groupBy(schema.pedidoItem.nomeProduto)
    .orderBy(desc(valorProdutoSum))
    .limit(10);

  const volumeProdutoSum = sql<number>`COALESCE(SUM(${schema.pedidoItem.quantidade}), 0)`;
  const topVolume = await db
    .select({
      nome: schema.pedidoItem.nomeProduto,
      qtd: sql<string>`${volumeProdutoSum}::text`,
      valor: sql<string>`COALESCE(SUM(${schema.pedidoItem.valorTotal}), 0)::text`,
    })
    .from(schema.pedidoItem)
    .innerJoin(schema.pedido, eq(schema.pedido.id, schema.pedidoItem.pedidoId))
    .where(whereItens)
    .groupBy(schema.pedidoItem.nomeProduto)
    .orderBy(desc(volumeProdutoSum))
    .limit(10);

  // Margem só é calculável pra produtos com preco_custo cadastrado — nem todo
  // produto tem (ver cobertura abaixo). Item sem custo fica de fora do ranking
  // em vez de contar a receita cheia como "margem" (enganoso).
  const margemProdutoSum = sql<number>`COALESCE(SUM(${schema.pedidoItem.valorTotal} - ${schema.pedidoItem.quantidade} * ${schema.produto.precoCusto}), 0)`;
  const topMargem = await db
    .select({
      nome: schema.pedidoItem.nomeProduto,
      qtd: sql<string>`COALESCE(SUM(${schema.pedidoItem.quantidade}), 0)::text`,
      margem: sql<string>`${margemProdutoSum}::text`,
    })
    .from(schema.pedidoItem)
    .innerJoin(schema.pedido, eq(schema.pedido.id, schema.pedidoItem.pedidoId))
    .innerJoin(schema.produto, eq(schema.produto.id, schema.pedidoItem.produtoId))
    .where(
      and(
        whereItens,
        sql`${schema.produto.precoCusto} IS NOT NULL AND ${schema.produto.precoCusto} > 0`,
      ),
    )
    .groupBy(schema.pedidoItem.nomeProduto)
    .orderBy(desc(margemProdutoSum))
    .limit(10);

  const [coberturaCusto] = await db
    .select({
      totalItens: count(),
      comCusto: sql<string>`COUNT(*) FILTER (WHERE ${schema.produto.precoCusto} IS NOT NULL AND ${schema.produto.precoCusto} > 0)`,
    })
    .from(schema.pedidoItem)
    .innerJoin(schema.pedido, eq(schema.pedido.id, schema.pedidoItem.pedidoId))
    .leftJoin(schema.produto, eq(schema.produto.id, schema.pedidoItem.produtoId))
    .where(whereItens);

  // Estoque baixo: mesma condição usada em /compras/sugestao (produto próprio
  // controla estoque, entra no fluxo de compras e está no ou abaixo do mínimo).
  const estoqueBaixo = await db
    .select({
      id: schema.produto.id,
      filialId: schema.produto.filialId,
      nome: schema.produto.nome,
      categoria: schema.produto.categoriaCompras,
      unidade: schema.produto.unidadeEstoque,
      atual: schema.produto.estoqueAtual,
      minimo: schema.produto.estoqueMinimo,
    })
    .from(schema.produto)
    .where(
      and(
        inArray(schema.produto.filialId, idsFiliais),
        eq(schema.produto.controlaEstoque, true),
        sql`${schema.produto.categoriaCompras} IS NOT NULL`,
        sql`${schema.produto.estoqueMinimo} IS NOT NULL`,
        sql`${schema.produto.estoqueAtual} <= ${schema.produto.estoqueMinimo}`,
        sql`COALESCE(${schema.produto.descontinuado}, false) = false`,
      ),
    )
    .orderBy(sql`(${schema.produto.estoqueMinimo} - ${schema.produto.estoqueAtual}) DESC`)
    .limit(15);

  const totalPag = Math.max(1, Math.ceil(Number(stats?.qtd ?? 0) / PAGE_SIZE));
  const ticketMedio = Number(stats?.qtd ?? 0) > 0
    ? Number(stats?.total ?? 0) / Number(stats?.qtd ?? 0)
    : 0;

  const totalFaturado = Number(stats?.total ?? 0);
  const totalDesconto = Number(stats?.totalDesconto ?? 0);
  const totalServico = Number(stats?.totalServico ?? 0);

  // Trocar de casa mantém o período escolhido (antes voltava pros 7 dias padrão).
  const hrefFilial = (id: string) => {
    const qs = new URLSearchParams();
    qs.set('filialId', id);
    if (sp.dataIni) qs.set('dataIni', dataIni);
    if (sp.dataFim) qs.set('dataFim', dataFim);
    return `/movimento/pedidos?${qs.toString()}`;
  };

  // Períodos prontos (em BRT, a partir de hojeBr — nunca new Date().toISOString()).
  const hoje = hojeBr();
  const [anoH, mesH] = hoje.split('-').map(Number);
  const p2 = (n: number) => String(n).padStart(2, '0');
  const anoAnt = mesH === 1 ? anoH - 1 : anoH;
  const mesAnt = mesH === 1 ? 12 : mesH - 1;
  // dia 0 do mês atual = último dia do mês anterior (UTC só pra contar dias, sem fuso)
  const fimMesAnt = new Date(Date.UTC(anoH, mesH - 1, 0)).getUTCDate();
  const periodos = [
    { rotulo: 'Hoje', ini: hoje, fim: hoje },
    { rotulo: 'Ontem', ini: diasAtrasBr(1), fim: diasAtrasBr(1) },
    { rotulo: '7 dias', ini: diasAtrasBr(6), fim: hoje },
    { rotulo: 'Este mês', ini: `${anoH}-${p2(mesH)}-01`, fim: hoje },
    { rotulo: 'Mês passado', ini: `${anoAnt}-${p2(mesAnt)}-01`, fim: `${anoAnt}-${p2(mesAnt)}-${p2(fimMesAnt)}` },
  ].map((x) => ({
    ...x,
    ativo: x.ini === dataIni && x.fim === dataFim,
    href: `/movimento/pedidos?${new URLSearchParams({ filialId: filialParam, dataIni: x.ini, dataFim: x.fim }).toString()}`,
  }));

  const hrefPag = (p: number) => {
    const qs = new URLSearchParams();
    qs.set('filialId', filialParam);
    if (dataIni) qs.set('dataIni', dataIni);
    if (dataFim) qs.set('dataFim', dataFim);
    if (p > 0) qs.set('page', String(p));
    return `/movimento/pedidos?${qs.toString()}`;
  };

  return (
    <main className="min-h-screen bg-slate-50">
      <AppHeader userEmail={user.email} />

      <section className="mx-auto max-w-7xl px-6 py-10">
        <h1 className="text-2xl font-bold text-slate-900">Pedidos / Vendas</h1>
        <p className="mt-1 text-sm text-slate-600">
          Histórico de pedidos do PDV {todas ? 'em todas as casas juntas' : `na ${filialSelecionada.nome}`}.
        </p>

        {filiais.length > 1 && (
          <div className="mt-4 flex flex-wrap items-center gap-2 text-sm">
            <span className="text-slate-500">Filial:</span>
            {filiais.map((f) => (
              <Link
                key={f.id}
                href={hrefFilial(f.id)}
                className={`rounded-md border px-3 py-1 text-xs ${
                  !todas && f.id === filialSelecionada.id
                    ? 'border-slate-900 bg-slate-900 text-white'
                    : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                }`}
              >
                {f.nome}
              </Link>
            ))}
            <Link
              href={hrefFilial('todas')}
              className={`rounded-md border px-3 py-1 text-xs ${
                todas
                  ? 'border-slate-900 bg-slate-900 text-white'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              Todas juntas
            </Link>
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <span className="text-xs text-slate-600">Período:</span>
          {periodos.map((x) => (
            <Link
              key={x.rotulo}
              href={x.href}
              className={
                x.ativo
                  ? 'rounded-lg border border-slate-900 bg-slate-900 px-3 py-1.5 text-sm font-medium text-white'
                  : 'rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-50'
              }
            >
              {x.rotulo}
            </Link>
          ))}
        </div>

        {/* key: sem ela os campos de data não acompanham o período clicado acima */}
        <form key={`${dataIni}_${dataFim}`} method="GET" className="mt-3 flex flex-wrap items-end gap-2">
          <input type="hidden" name="filialId" value={filialParam} />
          <label className="text-xs text-slate-600">
            De
            <input
              type="date"
              name="dataIni"
              defaultValue={dataIni}
              className="ml-2 rounded-lg border border-slate-300 px-2 py-1.5 text-sm"
            />
          </label>
          <label className="text-xs text-slate-600">
            Até
            <input
              type="date"
              name="dataFim"
              defaultValue={dataFim}
              className="ml-2 rounded-lg border border-slate-300 px-2 py-1.5 text-sm"
            />
          </label>
          <button
            type="submit"
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm hover:bg-slate-50"
          >
            Filtrar
          </button>
        </form>

        {/* KPIs */}
        <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-[11px] font-medium uppercase tracking-wide text-slate-600">
              Pedidos
            </p>
            <p className="mt-1 text-2xl font-bold text-slate-900">{int(Number(stats?.qtd ?? 0))}</p>
          </div>
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4">
            <p className="text-[11px] font-medium uppercase tracking-wide text-emerald-700">
              Faturamento da casa
            </p>
            {/* o número grande é o da casa (sem os 10%); o total com serviço fica embaixo */}
            <p className="mt-1 text-2xl font-bold text-emerald-900">{brl(Number(stats?.total ?? 0) - totalServico)}</p>
            {totalServico > 0 && (
              <p className="mt-1 text-[11px] leading-snug text-emerald-800">
                + 10% da equipe <strong className="font-mono">{brl(totalServico)}</strong>
                {' = '}total <strong className="font-mono">{brl(totalFaturado)}</strong>
              </p>
            )}
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-[11px] font-medium uppercase tracking-wide text-slate-600">
              Ticket médio
            </p>
            <p className="mt-1 text-2xl font-bold text-slate-900">{brl(ticketMedio)}</p>
          </div>
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-4">
            <p className="text-[11px] font-medium uppercase tracking-wide text-amber-800">
              Gorjetas
            </p>
            <p className="mt-1 text-2xl font-bold text-amber-900">{brl(Number(stats?.totalServico ?? 0))}</p>
            <p className="mt-1 text-[11px] leading-snug text-amber-800">
              10% de serviço · vai para os funcionários, não é receita da casa
            </p>
          </div>
        </div>

        {/* Descontos: quanto foi vendido cheio e quanto ficou de fora do faturamento */}
        {totalDesconto > 0 && (
          <div className="mt-3 rounded-xl border border-rose-200 bg-rose-50 p-4">
            <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1 text-sm">
              <span className="text-slate-700">
                Vendido cheio{' '}
                <strong className="font-mono text-slate-900">{brl(totalFaturado + totalDesconto)}</strong>
              </span>
              <span className="text-rose-700">
                Descontos{' '}
                <strong className="font-mono">-{brl(totalDesconto)}</strong>{' '}
                <span className="text-xs">
                  em {int(Number(stats?.qtdComDesconto ?? 0))} pedido(s)
                </span>
              </span>
              <span className="text-emerald-800">
                Faturamento <strong className="font-mono">{brl(totalFaturado)}</strong>{' '}
                <span className="text-xs">
                  (já sem os descontos; {brl(totalFaturado - totalServico)} da casa +{' '}
                  {brl(totalServico)} dos 10% da equipe)
                </span>
              </span>
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              {maioresDescontos.map((p) => (
                <Link
                  key={p.id}
                  href={`/movimento/pedidos/${p.id}`}
                  className="rounded-md border border-rose-200 bg-white px-2 py-1 text-xs text-slate-700 hover:bg-rose-100"
                  title="Abrir o espelho do pedido"
                >
                  {todas && <span className="mr-1 text-[10px] text-slate-500">{nomeCasa(p.filialId)}</span>}
                  {p.numero != null ? `Mesa ${p.numero}` : `#${p.codigoExterno}`}{' '}
                  <span className="font-mono text-rose-700">-{brl(p.totalDesconto)}</span>
                  {Number(p.valorTotal ?? 0) === 0 && (
                    <span className="ml-1 text-[10px] text-slate-500">conta zerada</span>
                  )}
                </Link>
              ))}
            </div>
          </div>
        )}

        {/* Comparação das casas no mesmo período */}
        {filiais.length > 1 && (
          <div className="mt-6 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
            <div className="border-b border-slate-200 px-4 py-3">
              <h2 className="text-sm font-semibold text-slate-900">Comparação das casas no período</h2>
            </div>
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-left text-xs font-medium uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-2">Casa</th>
                  <th className="px-4 py-2 text-right">Pedidos</th>
                  <th className="px-4 py-2 text-right">Faturamento</th>
                  <th className="px-4 py-2 text-right">Da casa</th>
                  <th className="px-4 py-2 text-right">10% da equipe</th>
                  <th className="px-4 py-2 text-right">Descontos</th>
                  <th className="px-4 py-2 text-right">Ticket médio</th>
                </tr>
              </thead>
              <tbody>
                {filiais.map((f) => {
                  const c = comparativo.find((x) => x.filialId === f.id);
                  const qtd = Number(c?.qtd ?? 0);
                  const total = Number(c?.total ?? 0);
                  const servico = Number(c?.totalServico ?? 0);
                  const desconto = Number(c?.totalDesconto ?? 0);
                  const atual = !todas && f.id === filialSelecionada.id;
                  return (
                    <tr key={f.id} className={`border-t border-slate-100 ${atual ? 'bg-emerald-50/60' : ''}`}>
                      <td className="px-4 py-2 text-xs">
                        <Link
                          href={hrefFilial(f.id)}
                          className={`underline-offset-2 hover:underline ${atual ? 'font-semibold text-slate-900' : 'text-sky-700'}`}
                        >
                          {f.nome}
                        </Link>
                      </td>
                      <td className="px-4 py-2 text-right font-mono text-xs text-slate-600">{int(qtd)}</td>
                      <td className="px-4 py-2 text-right font-mono text-xs font-medium text-slate-900">{brl(total)}</td>
                      <td className="px-4 py-2 text-right font-mono text-xs text-emerald-800">{brl(total - servico)}</td>
                      <td className="px-4 py-2 text-right font-mono text-xs text-amber-800">{brl(servico)}</td>
                      <td className="px-4 py-2 text-right font-mono text-xs text-rose-600">
                        {desconto > 0 ? `-${brl(desconto)}` : '—'}
                      </td>
                      <td className="px-4 py-2 text-right font-mono text-xs text-slate-600">
                        {qtd > 0 ? brl(total / qtd) : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Top produtos: valor, volume, margem */}
        <div className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-3">
          {topProdutos.length > 0 && (
            <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
              <div className="border-b border-slate-200 px-4 py-3">
                <h2 className="text-sm font-semibold text-slate-900">Top produtos · valor</h2>
              </div>
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-left text-xs font-medium uppercase tracking-wide text-slate-500">
                  <tr>
                    <th className="px-4 py-2">Produto</th>
                    <th className="px-4 py-2 text-right w-16">Qtd</th>
                    <th className="px-4 py-2 text-right w-28">Faturado</th>
                  </tr>
                </thead>
                <tbody>
                  {topProdutos.map((t, i) => (
                    <tr key={i} className="border-t border-slate-100">
                      <td className="px-4 py-2 text-xs text-slate-800">{t.nome ?? '—'}</td>
                      <td className="px-4 py-2 text-right font-mono text-xs text-slate-600">
                        {Number(t.qtd).toFixed(Number(t.qtd) % 1 === 0 ? 0 : 2)}
                      </td>
                      <td className="px-4 py-2 text-right font-mono text-xs font-medium text-slate-900">
                        {brl(Number(t.valor))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {topVolume.length > 0 && (
            <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
              <div className="border-b border-slate-200 px-4 py-3">
                <h2 className="text-sm font-semibold text-slate-900">Top produtos · volume</h2>
              </div>
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-left text-xs font-medium uppercase tracking-wide text-slate-500">
                  <tr>
                    <th className="px-4 py-2">Produto</th>
                    <th className="px-4 py-2 text-right w-16">Qtd</th>
                    <th className="px-4 py-2 text-right w-28">Faturado</th>
                  </tr>
                </thead>
                <tbody>
                  {topVolume.map((t, i) => (
                    <tr key={i} className="border-t border-slate-100">
                      <td className="px-4 py-2 text-xs text-slate-800">{t.nome ?? '—'}</td>
                      <td className="px-4 py-2 text-right font-mono text-xs text-slate-600">
                        {Number(t.qtd).toFixed(Number(t.qtd) % 1 === 0 ? 0 : 2)}
                      </td>
                      <td className="px-4 py-2 text-right font-mono text-xs font-medium text-slate-900">
                        {brl(Number(t.valor))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
            <div className="border-b border-slate-200 px-4 py-3">
              <h2 className="text-sm font-semibold text-slate-900">Top produtos · margem</h2>
              <p className="mt-0.5 text-[11px] text-slate-500">
                Considera só itens com custo cadastrado ({int(Number(coberturaCusto?.comCusto ?? 0))} de{' '}
                {int(Number(coberturaCusto?.totalItens ?? 0))} itens no período).
              </p>
            </div>
            {topMargem.length > 0 ? (
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-left text-xs font-medium uppercase tracking-wide text-slate-500">
                  <tr>
                    <th className="px-4 py-2">Produto</th>
                    <th className="px-4 py-2 text-right w-16">Qtd</th>
                    <th className="px-4 py-2 text-right w-28">Margem</th>
                  </tr>
                </thead>
                <tbody>
                  {topMargem.map((t, i) => (
                    <tr key={i} className="border-t border-slate-100">
                      <td className="px-4 py-2 text-xs text-slate-800">{t.nome ?? '—'}</td>
                      <td className="px-4 py-2 text-right font-mono text-xs text-slate-600">
                        {Number(t.qtd).toFixed(Number(t.qtd) % 1 === 0 ? 0 : 2)}
                      </td>
                      <td className="px-4 py-2 text-right font-mono text-xs font-medium text-slate-900">
                        {brl(Number(t.margem))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="px-4 py-6 text-center text-xs text-slate-500">
                Nenhum produto com custo cadastrado no período.
              </p>
            )}
          </div>
        </div>

        {/* Estoque baixo */}
        <div className="mt-6 overflow-hidden rounded-xl border border-amber-200 bg-white shadow-sm">
          <div className="flex items-center justify-between border-b border-amber-200 bg-amber-50 px-4 py-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">Estoque baixo</h2>
              <p className="mt-0.5 text-[11px] text-slate-500">
                Produtos controlados que estão no ou abaixo do estoque mínimo — mesmo critério da sugestão de compra.
              </p>
            </div>
            <Link
              href={`/compras/sugestao?filialId=${filialSelecionada.id}`}
              className="whitespace-nowrap rounded-md border border-amber-300 bg-white px-3 py-1 text-xs font-medium text-amber-800 hover:bg-amber-50"
            >
              Ver sugestão de compra →
            </Link>
          </div>
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-xs font-medium uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-2">Produto</th>
                <th className="px-4 py-2">Categoria</th>
                <th className="px-4 py-2 text-right">Atual</th>
                <th className="px-4 py-2 text-right">Mínimo</th>
                <th className="px-4 py-2">Un.</th>
              </tr>
            </thead>
            <tbody>
              {estoqueBaixo.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-6 text-center text-xs text-slate-500">
                    Nenhum produto abaixo do mínimo. 🎉
                  </td>
                </tr>
              ) : (
                estoqueBaixo.map((p) => (
                  <tr key={p.id} className="border-t border-slate-100">
                    <td className="px-4 py-2 text-xs text-slate-800">
                      {p.nome ?? '—'}
                      {todas && <span className="ml-1.5 text-[10px] text-slate-500">{nomeCasa(p.filialId)}</span>}
                    </td>
                    <td className="px-4 py-2 text-xs text-slate-500">{p.categoria ?? '—'}</td>
                    <td className="px-4 py-2 text-right font-mono text-xs text-rose-600">
                      {Number(p.atual ?? 0).toFixed(2)}
                    </td>
                    <td className="px-4 py-2 text-right font-mono text-xs text-slate-600">
                      {Number(p.minimo ?? 0).toFixed(2)}
                    </td>
                    <td className="px-4 py-2 text-xs text-slate-500">{p.unidade}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Lista pedidos */}
        <div className="mt-6 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
          <div className="border-b border-slate-200 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-900">Pedidos do período</h2>
          </div>
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-xs font-medium uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-2">Fechamento</th>
                <th className="px-4 py-2">Nº</th>
                <th className="px-4 py-2">Cliente</th>
                <th className="px-4 py-2">Pessoas</th>
                <th className="px-4 py-2 text-right">Itens</th>
                <th className="px-4 py-2 text-right">Serviço</th>
                <th className="px-4 py-2 text-right">Desconto</th>
                <th className="px-4 py-2 text-right">Total</th>
                <th className="px-4 py-2">NF</th>
              </tr>
            </thead>
            <tbody>
              {pedidos.length === 0 ? (
                <tr>
                  <td colSpan={9} className="px-4 py-6 text-center text-xs text-slate-500">
                    Nenhum pedido no período.
                  </td>
                </tr>
              ) : (
                pedidos.map((p) => {
                  const fd = fiado.get(`${p.filialId}:${Number(p.codigoExterno)}`);
                  return (
                  <tr key={p.id} className={`border-t ${fd?.emAberto ? 'border-red-200 bg-red-50' : 'border-slate-100'}`}>
                    <td className="px-4 py-2 font-mono text-xs text-slate-700">
                      {formatDateTime(p.dataFechamento)}
                    </td>
                    <td className="px-4 py-2 font-mono text-xs">
                      <Link
                        href={`/movimento/pedidos/${p.id}`}
                        className="font-semibold text-sky-700 underline-offset-2 hover:underline"
                        title="Abrir o espelho do pedido — itens, tempos, cancelamentos e pagamentos"
                      >
                        #{p.codigoExterno}
                      </Link>
                      {p.numero != null && (
                        <span className="ml-1.5 text-[10px] text-slate-400">mesa {p.numero}</span>
                      )}
                      {todas && (
                        <span className="ml-1.5 text-[10px] text-slate-500">{nomeCasa(p.filialId)}</span>
                      )}
                    </td>
                    <td className="px-4 py-2 text-xs text-slate-700">
                      {p.nomeCliente ?? <span className="text-slate-400">—</span>}
                      {p.tag && <span className="ml-1 text-[10px] text-slate-400">[{p.tag}]</span>}
                    </td>
                    <td className="px-4 py-2 text-right font-mono text-xs text-slate-600">
                      {p.quantidadePessoas ?? '—'}
                    </td>
                    <td className="px-4 py-2 text-right font-mono text-xs text-slate-600">
                      {brl(p.valorTotalItens)}
                    </td>
                    <td className="px-4 py-2 text-right font-mono text-xs text-slate-500">
                      {brl(p.totalServico)}
                    </td>
                    <td className="px-4 py-2 text-right font-mono text-xs text-rose-600">
                      {Number(p.totalDesconto ?? 0) > 0 ? `-${brl(p.totalDesconto)}` : '—'}
                    </td>
                    <td className={`px-4 py-2 text-right font-mono text-sm font-medium ${fd?.emAberto ? 'text-red-700' : 'text-slate-900'}`}>
                      {brl(p.valorTotal)}
                      {fd && (
                        <div className="mt-1 flex justify-end font-sans">
                          <LinkPagamentoFiado
                            filialId={p.filialId}
                            codigoExterno={Number(p.codigoExterno)}
                            emAberto={fd.emAberto}
                            clienteNome={fd.clienteNome}
                            situacaoLink={fd.link?.situacao ?? null}
                          />
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-2">
                      {p.notaEmitida ? (
                        <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-medium text-emerald-800">
                          ✓ NFC-e
                        </span>
                      ) : (
                        <span className="text-[10px] text-slate-400">—</span>
                      )}
                    </td>
                  </tr>
                  );
                })
              )}
            </tbody>
          </table>
          {totalPag > 1 && (
            <div className="flex items-center justify-between border-t border-slate-200 bg-slate-50 px-4 py-2 text-xs">
              <span className="text-slate-600">
                Página {page + 1} de {totalPag} · {int(Number(stats?.qtd ?? 0))} pedidos
              </span>
              <div className="flex gap-2">
                {page > 0 ? (
                  <Link href={hrefPag(page - 1)} className="rounded-md border border-slate-300 bg-white px-2 py-1 hover:bg-white">
                    ← Anterior
                  </Link>
                ) : (
                  <span className="rounded-md border border-slate-200 px-2 py-1 text-slate-400">← Anterior</span>
                )}
                {page < totalPag - 1 ? (
                  <Link href={hrefPag(page + 1)} className="rounded-md border border-slate-300 bg-white px-2 py-1 hover:bg-white">
                    Próxima →
                  </Link>
                ) : (
                  <span className="rounded-md border border-slate-200 px-2 py-1 text-slate-400">Próxima →</span>
                )}
              </div>
            </div>
          )}
        </div>
      </section>
    </main>
  );
}
