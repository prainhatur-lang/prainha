import { redirect } from 'next/navigation';
import { exigirPerm } from '@/lib/exigir-perm';
import Link from 'next/link';
import { createClient } from '@/lib/supabase/server';
import { filiaisDoUsuario } from '@/lib/filiais';
import { ehEmpresaSoAdmin, filiaisDoFinanceiro } from '@/lib/eb/acesso-financeiro';
import { EB_CNPJ } from '@/lib/eb/faturas';
import { escolherFilial } from '@/lib/filial-ativa';
import { db, schema } from '@concilia/db';
import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, lte, sql, sum } from 'drizzle-orm';
import { AppHeader } from '@/components/app-header';
import { brl, formatDate, int } from '@/lib/format';
import { hojeBr, diasAtrasBr, brDateStart, brDateEnd } from '@/lib/datas';
import { podePagarPix } from '@/lib/pix-pagamento';
import { codigoPagavelDaConta, STATUS_PAGAMENTO_EM_ANDAMENTO } from '@/lib/conta-codigo-pagavel';
import { LINHAS_NA_TELA, resumirContas } from '@/lib/contas-resumo';

export const dynamic = 'force-dynamic';

type TipoData = 'vencimento' | 'pagamento' | 'lancamento';
type StatusFiltro = 'todas' | 'aberto' | 'pago' | 'atrasado';
type OrigemFiltro = 'todas' | 'CONSUMER' | 'NFE' | 'FOLHA' | 'MANUAL' | 'TRANSFERENCIA' | 'ENCONTRO_CONTAS' | 'MUTUO';

interface SP {
  filialId?: string;
  tipoData?: TipoData;
  dataIni?: string;
  dataFim?: string;
  status?: StatusFiltro;
  categoriaId?: string;
  nome?: string;
  origem?: OrigemFiltro;
  /** 1 = desenha todas as linhas, mesmo passando de LINHAS_NA_TELA. */
  todas?: string;
}

const TIPOS_DATA: { value: TipoData; label: string; coluna: string }[] = [
  { value: 'vencimento', label: 'Vencimento', coluna: 'data_vencimento' },
  { value: 'pagamento', label: 'Pagamento', coluna: 'data_pagamento' },
  { value: 'lancamento', label: 'Lançamento', coluna: 'data_cadastro' },
];

export default async function FinanceiroPage(props: { searchParams: Promise<SP> }) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect('/login');
   await exigirPerm(user.id, 'conta_pagar.read');

  const sp = await props.searchParams;
  const filiais = await filiaisDoFinanceiro(user.id);
  const filialSelecionada =
    await escolherFilial(filiais, sp.filialId);
  // "Todas as filiais": só pela URL (?filialId=todas) e só as casas que o
  // usuário já acessa. Não mexe na filial ativa do menu.
  // A E.B. (só no financeiro) fica fora do "Todas": o total segue sendo o das casas.
  // A Lelis (31/10) também fica fora.
  const casas = filiais.filter((f) => f.cnpj !== EB_CNPJ && !ehEmpresaSoAdmin(f.cnpj));
  const todasFiliais = sp.filialId === 'todas' && casas.length > 1;
  const filtroFilial = todasFiliais
    ? inArray(
        schema.contaPagar.filialId,
        casas.map((f) => f.id),
      )
    : eq(schema.contaPagar.filialId, filialSelecionada?.id ?? '');
  const nomeFilial = new Map(filiais.map((f) => [f.id, f.nome]));

  const tipoData: TipoData = (['vencimento', 'pagamento', 'lancamento'] as const).includes(
    sp.tipoData as TipoData,
  )
    ? (sp.tipoData as TipoData)
    : 'vencimento';
  const status: StatusFiltro = (['todas', 'aberto', 'pago', 'atrasado'] as const).includes(
    sp.status as StatusFiltro,
  )
    ? (sp.status as StatusFiltro)
    : 'todas';
  const dataIni =
    sp.dataIni && /^\d{4}-\d{2}-\d{2}$/.test(sp.dataIni) ? sp.dataIni : diasAtrasBr(30);
  const dataFim =
    sp.dataFim && /^\d{4}-\d{2}-\d{2}$/.test(sp.dataFim) ? sp.dataFim : diasAtrasBr(-30); // ate 30 dias adiante
  const categoriaId = sp.categoriaId && /^[0-9a-f-]{36}$/.test(sp.categoriaId) ? sp.categoriaId : null;
  const nomeBusca = (sp.nome ?? '').trim();
  const mostrarTodas = sp.todas === '1';
  const origemFiltro: OrigemFiltro = (
    ['todas', 'CONSUMER', 'NFE', 'FOLHA', 'MANUAL', 'TRANSFERENCIA', 'ENCONTRO_CONTAS', 'MUTUO'] as const
  ).includes(sp.origem as OrigemFiltro)
    ? (sp.origem as OrigemFiltro)
    : 'todas';

  const hoje = hojeBr();

  // Lista de categorias usadas nessa filial (so as que tem conta_pagar) —
  // usadas no select da UI. Ordenadas por descricao.
  const categoriasDisponiveis = filialSelecionada
    ? await db
        .selectDistinct({
          id: schema.categoriaConta.id,
          descricao: schema.categoriaConta.descricao,
        })
        .from(schema.contaPagar)
        .innerJoin(
          schema.categoriaConta,
          eq(schema.categoriaConta.id, schema.contaPagar.categoriaId),
        )
        .where(
          and(
            filtroFilial,
            isNull(schema.contaPagar.dataDelete),
          ),
        )
        .orderBy(asc(schema.categoriaConta.descricao))
    : [];

  // Nomes de fornecedor que já têm conta nessa filial — sugestões do campo
  // de busca enquanto digita (datalist nativo, sem JS).
  const fornecedoresSugestao = filialSelecionada
    ? await db
        .selectDistinct({ nome: schema.fornecedor.nome })
        .from(schema.contaPagar)
        .innerJoin(schema.fornecedor, eq(schema.fornecedor.id, schema.contaPagar.fornecedorId))
        .where(
          and(
            filtroFilial,
            isNull(schema.contaPagar.dataDelete),
          ),
        )
        .orderBy(asc(schema.fornecedor.nome))
    : [];

  // Categoria é cadastrada por casa: em "todas", a mesma descrição aparece uma
  // vez só no select e o filtro pega a categoria de mesmo nome nas outras casas.
  const categoriasSelect = todasFiliais
    ? categoriasDisponiveis.filter(
        (c, i, arr) =>
          c.id === categoriaId ||
          (arr.findIndex((o) => o.descricao === c.descricao) === i &&
            c.descricao !== categoriasDisponiveis.find((o) => o.id === categoriaId)?.descricao),
      )
    : categoriasDisponiveis;
  const categoriaDescricaoFiltro = categoriaId
    ? (categoriasDisponiveis.find((c) => c.id === categoriaId)?.descricao ?? null)
    : null;

  // KPIs ficam fixos (independem do filtro principal — sao informativos
  // sobre o estado total da filial).
  const kpis = filialSelecionada
    ? await (async () => {
        // Conta que está num borderô (folha paga pela lotérica) não soma:
        // a saída de dinheiro é a conta do intermediário (origem BORDERO).
        const baseWhere = and(
          filtroFilial,
          isNull(schema.contaPagar.dataDelete),
          isNull(schema.contaPagar.borderoId),
        );
        const [emAberto] = await db
          .select({
            qtd: count(),
            total: sum(schema.contaPagar.valor),
          })
          .from(schema.contaPagar)
          .where(and(baseWhere, isNull(schema.contaPagar.dataPagamento)));
        const [vencidas] = await db
          .select({
            qtd: count(),
            total: sum(schema.contaPagar.valor),
          })
          .from(schema.contaPagar)
          .where(
            and(
              baseWhere,
              isNull(schema.contaPagar.dataPagamento),
              sql`${schema.contaPagar.dataVencimento} < ${hoje}`,
            ),
          );
        const [vencehoje] = await db
          .select({
            qtd: count(),
            total: sum(schema.contaPagar.valor),
          })
          .from(schema.contaPagar)
          .where(
            and(
              baseWhere,
              isNull(schema.contaPagar.dataPagamento),
              eq(schema.contaPagar.dataVencimento, hoje),
            ),
          );
        // Pagas no periodo do filtro (so se tipoData=pagamento; senao usa
        // ultimos 30 dias como referencia de "pagas recentes")
        const periodoIni = tipoData === 'pagamento' ? dataIni : diasAtrasBr(30);
        const periodoFim = tipoData === 'pagamento' ? dataFim : hoje;
        const [pagas] = await db
          .select({
            qtd: count(),
            total: sum(schema.contaPagar.valorPago),
          })
          .from(schema.contaPagar)
          .where(
            and(
              baseWhere,
              gte(schema.contaPagar.dataPagamento, periodoIni),
              lte(schema.contaPagar.dataPagamento, periodoFim),
            ),
          );
        return { emAberto, vencidas, vencehoje, pagas };
      })()
    : null;

  // Filtro da tabela (tipo+periodo+status+extras): o mesmo vale pras linhas e
  // pro total do rodapé.
  const filtroLista = (() => {
    const base = and(
      filtroFilial,
      isNull(schema.contaPagar.dataDelete),
    );

    // Filtro de data — sempre aplicado, varia a coluna
    let dataFilter;
    if (tipoData === 'vencimento') {
      dataFilter = and(
        gte(schema.contaPagar.dataVencimento, dataIni),
        lte(schema.contaPagar.dataVencimento, dataFim),
      );
    } else if (tipoData === 'pagamento') {
      dataFilter = and(
        isNotNull(schema.contaPagar.dataPagamento),
        gte(schema.contaPagar.dataPagamento, dataIni),
        lte(schema.contaPagar.dataPagamento, dataFim),
      );
    } else {
      // lancamento — coluna timestamp, compara com brDateStart/End
      dataFilter = and(
        isNotNull(schema.contaPagar.dataCadastro),
        gte(schema.contaPagar.dataCadastro, brDateStart(dataIni)),
        lte(schema.contaPagar.dataCadastro, brDateEnd(dataFim)),
      );
    }

    // Filtro de status secundario
    let statusFilter;
    if (status === 'aberto') {
      statusFilter = isNull(schema.contaPagar.dataPagamento);
    } else if (status === 'pago') {
      statusFilter = isNotNull(schema.contaPagar.dataPagamento);
    } else if (status === 'atrasado') {
      statusFilter = and(
        isNull(schema.contaPagar.dataPagamento),
        sql`${schema.contaPagar.dataVencimento} < ${hoje}`,
      );
    }

    // Filtros adicionais
    const categoriaFilter = categoriaId
      ? todasFiliais && categoriaDescricaoFiltro
        ? eq(schema.categoriaConta.descricao, categoriaDescricaoFiltro)
        : eq(schema.contaPagar.categoriaId, categoriaId)
      : undefined;
    const origemFilter =
      origemFiltro !== 'todas'
        ? eq(schema.contaPagar.origem, origemFiltro)
        : undefined;
    // Busca por nome busca em fornecedor.nome OU descricao da conta
    // (cobre os casos de conta sem fornecedor com texto na descricao,
    //  ex: "Aluguel" sem fornecedor mas reconhecivel pela descricao).
    const nomeFilter = nomeBusca
      ? sql`(
        extensions.unaccent(${schema.fornecedor.nome}) ILIKE extensions.unaccent(${`%${nomeBusca}%`})
        OR extensions.unaccent(${schema.contaPagar.descricao}) ILIKE extensions.unaccent(${`%${nomeBusca}%`})
        OR (${schema.fornecedor.grupoEconomicoId} IS NOT NULL AND EXISTS (
          -- Mesma pessoa/empresa com outro cadastro (grupo econômico):
          -- caso Graziella 28/10, contas no "maria mistao( ... Bonfim)"
          -- e busca digitada pelo cadastro "GRAZIELLA ... BOMFIM".
          SELECT 1 FROM fornecedor f_irmao
          WHERE f_irmao.grupo_economico_id = ${schema.fornecedor.grupoEconomicoId}
            AND extensions.unaccent(f_irmao.nome) ILIKE extensions.unaccent(${`%${nomeBusca}%`})
        ))
      )`
      : undefined;

    return and(
      base,
      dataFilter,
      statusFilter,
      categoriaFilter,
      origemFilter,
      nomeFilter,
    );
  })();

  // Lista filtrada por tipo+periodo+status
  const contas = filialSelecionada
    ? await db
        .select({
          id: schema.contaPagar.id,
          filialId: schema.contaPagar.filialId,
          codigoExterno: schema.contaPagar.codigoExterno,
          parcela: schema.contaPagar.parcela,
          totalParcelas: schema.contaPagar.totalParcelas,
          dataVencimento: schema.contaPagar.dataVencimento,
          dataCadastro: schema.contaPagar.dataCadastro,
          valor: schema.contaPagar.valor,
          dataPagamento: schema.contaPagar.dataPagamento,
          valorPago: schema.contaPagar.valorPago,
          descricao: schema.contaPagar.descricao,
          fornecedorNome: schema.fornecedor.nome,
          fornecedorCnpj: schema.fornecedor.cnpjOuCpf,
          categoriaDescricao: schema.categoriaConta.descricao,
          categoriaTipo: schema.categoriaConta.tipo,
          origem: schema.contaPagar.origem,
          notaCompraId: schema.contaPagar.notaCompraId,
          borderoId: schema.contaPagar.borderoId,
          observacao: schema.contaPagar.observacao,
        })
        .from(schema.contaPagar)
        .leftJoin(schema.fornecedor, eq(schema.fornecedor.id, schema.contaPagar.fornecedorId))
        .leftJoin(
          schema.categoriaConta,
          eq(schema.categoriaConta.id, schema.contaPagar.categoriaId),
        )
        .where(filtroLista)
        // Ordena pela data principal do filtro (mais recentes primeiro pra
        // pagamento/lancamento, mais urgentes primeiro pra vencimento)
        .orderBy(
          tipoData === 'vencimento'
            ? asc(schema.contaPagar.dataVencimento)
            : tipoData === 'pagamento'
              ? desc(schema.contaPagar.dataPagamento)
              : desc(schema.contaPagar.dataCadastro),
        )
        // Vem a tabela inteira (dono 01/12/2026: "sem filtro tem que vir inteiro";
        // o corte de 500 escondia 2/3 do mês). O teto é só pra tela não travar
        // num período de ano, e aí tem o link pra mostrar todas.
        .limit(mostrarTodas ? 100_000 : LINHAS_NA_TELA)
    : [];

  // Guia / boleto / Pix copia-e-cola lançado com o código (os mesmos do
  // "Pagar esta" da tela Pagar conta): aqui a conta ganha o link pra pagar lá
  // (dono 27/11/2026 — "preciso ter todas as informações no contas a pagar").
  const comCodigo = new Set(
    contas
      .filter((c) => !c.dataPagamento && !c.borderoId && codigoPagavelDaConta(c.descricao, c.observacao))
      .map((c) => c.id),
  );
  // pagamento já saindo pela tela (aguardando aprovação/agendado): não chama
  // pra pagar de novo, mostra que está em andamento
  const pagamentoSaindo = new Set<string>();
  if (comCodigo.size > 0) {
    const emAnd = await db
      .select({ contaPagarId: schema.contaConsumoPagamento.contaPagarId })
      .from(schema.contaConsumoPagamento)
      .where(
        and(
          inArray(schema.contaConsumoPagamento.contaPagarId, [...comCodigo]),
          inArray(schema.contaConsumoPagamento.status, [...STATUS_PAGAMENTO_EM_ANDAMENTO]),
        ),
      )
      .catch(() => []);
    for (const p of emAnd) if (p.contaPagarId) pagamentoSaindo.add(p.contaPagarId);
  }
  const podePagarPeloSistema = comCodigo.size > 0 ? await podePagarPix(user.id).catch(() => false) : false;

  // Resumo do que o filtro puxou — pra não ter que rolar a lista pra saber
  // se achou alguma coisa e quanto dá. Sempre o filtro INTEIRO, mesmo quando a
  // tela não desenha todas as linhas.
  const bateuNoTeto = !mostrarTodas && contas.length >= LINHAS_NA_TELA;
  const contasDoTotal = bateuNoTeto
    ? await db
        .select({
          id: schema.contaPagar.id,
          valor: schema.contaPagar.valor,
          valorPago: schema.contaPagar.valorPago,
          dataPagamento: schema.contaPagar.dataPagamento,
          borderoId: schema.contaPagar.borderoId,
        })
        .from(schema.contaPagar)
        .leftJoin(schema.fornecedor, eq(schema.fornecedor.id, schema.contaPagar.fornecedorId))
        .leftJoin(
          schema.categoriaConta,
          eq(schema.categoriaConta.id, schema.contaPagar.categoriaId),
        )
        .where(filtroLista)
    : contas;
  const cortou = contasDoTotal.length > contas.length;
  // Conta no borderô e conta da lotérica são o mesmo dinheiro: com as duas na
  // lista, soma só a da lotérica (ver lib/contas-resumo).
  const borderoIds = [
    ...new Set(contasDoTotal.flatMap((c) => (c.borderoId ? [c.borderoId] : []))),
  ];
  const contaDoBordero = new Map(
    borderoIds.length > 0
      ? (
          await db
            .select({ id: schema.bordero.id, contaPagarId: schema.bordero.contaPagarId })
            .from(schema.bordero)
            .where(inArray(schema.bordero.id, borderoIds))
        ).map((b) => [b.id, b.contaPagarId] as const)
      : [],
  );
  const resumo = resumirContas(contasDoTotal, {
    soSaidaDeDinheiro:
      tipoData === 'pagamento' && !(categoriaId || nomeBusca || origemFiltro !== 'todas'),
    contaDoBordero,
  });

  function href(next: Partial<SP>): string {
    const qs = new URLSearchParams();
    if (todasFiliais) qs.set('filialId', 'todas');
    else if (filialSelecionada) qs.set('filialId', filialSelecionada.id);
    const t = next.tipoData ?? tipoData;
    if (t !== 'vencimento') qs.set('tipoData', t);
    qs.set('dataIni', next.dataIni ?? dataIni);
    qs.set('dataFim', next.dataFim ?? dataFim);
    const s = next.status ?? status;
    if (s !== 'todas') qs.set('status', s);
    const cat = next.categoriaId !== undefined ? next.categoriaId : categoriaId;
    if (cat) qs.set('categoriaId', cat);
    const nm = next.nome !== undefined ? next.nome : nomeBusca;
    if (nm) qs.set('nome', nm);
    const o = next.origem ?? origemFiltro;
    if (o !== 'todas') qs.set('origem', o);
    if (next.todas) qs.set('todas', next.todas);
    return `/financeiro?${qs.toString()}`;
  }
  const algumFiltroExtra = !!(categoriaId || nomeBusca || origemFiltro !== 'todas');

  // E.B. escolhida: o "a receber" dela é o que as casas devem pra E.B.
  // (repasse de rescisão, fatura de serviço): conta em aberto na casa com a
  // E.B. de favorecida. Só leitura; a baixa continua na conta da casa.
  const ebReceber =
    filialSelecionada && !todasFiliais && filialSelecionada.cnpj === EB_CNPJ
      ? ((await db.execute(sql`
          SELECT c.id, f2.nome AS casa, c.descricao, c.data_vencimento::text AS venc,
                 (c.valor - COALESCE((SELECT SUM(b.valor) FROM conta_pagar_baixa b WHERE b.conta_pagar_id = c.id), 0))::text AS saldo
            FROM conta_pagar c
            JOIN fornecedor fo ON fo.id = c.fornecedor_id
            JOIN filial f2 ON f2.id = c.filial_id
           WHERE c.data_pagamento IS NULL
             AND c.filial_id <> ${filialSelecionada.id}::uuid
             AND regexp_replace(coalesce(fo.cnpj_ou_cpf, ''), '\\D', '', 'g') = ${EB_CNPJ}
           ORDER BY c.data_vencimento, f2.nome
           LIMIT 200
        `)) as unknown as Array<{ id: string; casa: string; descricao: string | null; venc: string; saldo: string }>)
      : null;

  // Guias e boletos pra pagar, fora do filtro de datas — dono 02/12/2026:
  // "Esses pagamentos, mostrar também no contas a pagar… com link para ir para
  // o pagamento… porque fica escondido, às vezes eu esqueço de pagar".
  // Conta em aberto com código (boleto, DARF, Pix copia-e-cola) ou lançada de
  // uma guia do contador (o repasse pra quem paga a guia inteira e a guia sem
  // código, que precisa de guia nova, também). Atrasadas + as que vencem nos
  // próximos 15 dias. No "Todas" entram também a E.B. e a Lelis que o usuário
  // já vê (a guia inteira mora lá); não mexe nos totais da tela. Só leitura:
  // se a consulta falhar, a tela segue sem o quadro.
  const guiasAte = diasAtrasBr(-15);
  const guiasFiliais = todasFiliais ? filiais.map((f) => f.id) : filialSelecionada ? [filialSelecionada.id] : [];
  type GuiaPagarRow = {
    id: string;
    filial_id: string;
    descricao: string | null;
    observacao: string | null;
    venc: string;
    saldo: string;
    de_guia: boolean;
  };
  const guiasRows: GuiaPagarRow[] =
    guiasFiliais.length === 0
      ? []
      : ((await db
          .execute(
            sql`
          SELECT c.id, c.filial_id, c.descricao, c.observacao, c.data_vencimento::text AS venc,
                 (c.valor - COALESCE((SELECT SUM(b.valor) FROM conta_pagar_baixa b WHERE b.conta_pagar_id = c.id), 0))::text AS saldo,
                 EXISTS (SELECT 1 FROM imposto_guia g
                          WHERE g.status = 'LANCADA'
                            AND (g.conta_guia_id = c.id
                                 OR g.rateio @> jsonb_build_array(jsonb_build_object('contaPagarId', c.id::text)))) AS de_guia
            FROM conta_pagar c
           WHERE c.filial_id IN (${sql.join(
             guiasFiliais.map((id) => sql`${id}::uuid`),
             sql`, `,
           )})
             AND c.data_delete IS NULL
             AND c.data_pagamento IS NULL
             AND c.bordero_id IS NULL
             AND c.data_vencimento <= ${guiasAte}::date
             AND (c.observacao ILIKE '%digo de barras:%'
                  OR c.observacao ILIKE '%Pix copia-e-cola:%'
                  OR EXISTS (SELECT 1 FROM imposto_guia g
                              WHERE g.status = 'LANCADA'
                                AND (g.conta_guia_id = c.id
                                     OR g.rateio @> jsonb_build_array(jsonb_build_object('contaPagarId', c.id::text)))))
           ORDER BY c.data_vencimento, c.filial_id, c.descricao
           LIMIT 200
        `,
          )
          .catch(() => [])) as unknown as GuiaPagarRow[]);
  const guiasPagar = guiasRows
    .map((g) => {
      const codigo = codigoPagavelDaConta(g.descricao, g.observacao);
      const repasse = (g.descricao ?? '').startsWith('Repasse ');
      return {
        ...g,
        codigo,
        repasse,
        saldoNum: Number(g.saldo),
        // Pix "com vencimento" (cobv: guia do FGTS Digital) só vale até o "Pagar até"
        pixVencido: !!codigo && codigo.startsWith('000201') && codigo.includes('/cobv/') && g.venc < hoje,
        dias: Math.round((Date.parse(g.venc) - Date.parse(hoje)) / 86_400_000),
      };
    })
    .filter((g) => g.saldoNum > 0.004 && (g.codigo || g.de_guia));
  const guiasSaindo = new Set<string>();
  if (guiasPagar.length > 0) {
    const emAnd = await db
      .select({ contaPagarId: schema.contaConsumoPagamento.contaPagarId })
      .from(schema.contaConsumoPagamento)
      .where(
        and(
          inArray(
            schema.contaConsumoPagamento.contaPagarId,
            guiasPagar.map((g) => g.id),
          ),
          inArray(schema.contaConsumoPagamento.status, [...STATUS_PAGAMENTO_EM_ANDAMENTO]),
        ),
      )
      .catch(() => []);
    for (const p of emAnd) if (p.contaPagarId) guiasSaindo.add(p.contaPagarId);
  }
  const podePagarGuias = guiasPagar.some((g) => g.codigo) ? await podePagarPix(user.id).catch(() => false) : false;
  const guiasAtrasadas = guiasPagar.filter((g) => g.dias < 0);
  // Guia que o contador subiu e ninguém lançou ainda não vira conta: avisa aqui também.
  const guiasLidas = ((await db
    .execute(
      sql`
      SELECT count(*)::int AS n, COALESCE(SUM(valor), 0)::text AS total
        FROM imposto_guia
       WHERE status = 'LIDA'
         AND (vencimento IS NULL OR vencimento >= ${diasAtrasBr(90)}::date)
    `,
    )
    .catch(() => [])) as unknown as Array<{ n: number; total: string }>)[0];

  return (
    <main className="min-h-screen bg-slate-50">
      <AppHeader userEmail={user.email} />

      <section className="mx-auto max-w-7xl px-6 py-10">
        <div className="flex items-center justify-between gap-3">
          <h1 className="text-2xl font-bold text-slate-900">Financeiro — Contas a pagar</h1>
          <Link
            href={`/financeiro/boletos-inter${filialSelecionada ? `?filialId=${filialSelecionada.id}` : ''}`}
            className="ml-auto shrink-0 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Boletos pagos no Inter
          </Link>
          <Link
            href={`/financeiro/pix-inter${filialSelecionada ? `?filialId=${filialSelecionada.id}` : ''}`}
            className="shrink-0 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Pix pagos no Inter
          </Link>
          <Link
            href={`/financeiro/pedidos-pix${filialSelecionada ? `?filialId=${filialSelecionada.id}` : ''}`}
            className="shrink-0 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Pedidos a pagar por Pix
          </Link>
          <Link
            href={`/financeiro/pagar-conta${filialSelecionada ? `?filialId=${filialSelecionada.id}` : ''}`}
            className="shrink-0 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Pagar conta (código/QR)
          </Link>
          <Link
            href={`/financeiro/excluidas${filialSelecionada ? `?filialId=${filialSelecionada.id}` : ''}`}
            className="shrink-0 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Excluídas
          </Link>
          <Link
            href={`/financeiro/recibo${filialSelecionada ? `?filialId=${filialSelecionada.id}` : ''}`}
            className="shrink-0 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            🧾 Fazer recibo
          </Link>
          <Link
            href={`/financeiro/link-pagamento${filialSelecionada ? `?filialId=${filialSelecionada.id}` : ''}`}
            className="shrink-0 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            title="Link pra o cliente pagar por cartão: uso único, com confirmação do banco (3-D Secure)"
          >
            💳 Link de pagamento
          </Link>
          <Link
            href={`/financeiro/nova${filialSelecionada ? `?filialId=${filialSelecionada.id}` : ''}`}
            className="shrink-0 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800"
          >
            + Nova conta
          </Link>
        </div>
        <p className="mt-1 text-sm text-slate-600">
          Filtre por período de vencimento, pagamento ou lançamento. Cores na
          tabela: <span className="text-emerald-700 font-medium">verde</span> = pago,{' '}
          <span className="text-rose-700 font-medium">vermelho</span> = atrasado.
        </p>

        {/* Filial selector */}
        {filiais.length > 1 && (
          <div className="mt-4 flex items-center gap-2 text-sm">
            <span className="text-slate-500">Filial:</span>
            {filiais.map((f) => (
              <Link
                key={f.id}
                href={`/financeiro?filialId=${f.id}`}
                className={`rounded-md border px-3 py-1 text-xs ${
                  !todasFiliais && f.id === filialSelecionada?.id
                    ? 'border-slate-900 bg-slate-900 text-white'
                    : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                }`}
              >
                {f.nome}
              </Link>
            ))}
            <Link
              href="/financeiro?filialId=todas"
              className={`rounded-md border px-3 py-1 text-xs ${
                todasFiliais
                  ? 'border-slate-900 bg-slate-900 text-white'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              Todas as filiais
            </Link>
          </div>
        )}

        {!filialSelecionada ? (
          <p className="mt-10 text-sm text-slate-500">Nenhuma filial disponível.</p>
        ) : (
          <>
            {/* Guias e boletos pra pagar — dono 02/12/2026: "fica escondido, às vezes eu esqueço de pagar" */}
            <div
              className={`mt-6 rounded-lg border p-4 ${
                guiasAtrasadas.length > 0 ? 'border-rose-200 bg-rose-50/40' : 'border-amber-200 bg-amber-50/40'
              }`}
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-900">🔳 Guias e boletos pra pagar</h2>
                <span className="text-xs text-slate-700">
                  {int(guiasPagar.length)} em aberto ·{' '}
                  <span className="font-mono">{brl(guiasPagar.reduce((a, g) => a + g.saldoNum, 0))}</span>
                  {guiasAtrasadas.length > 0 && (
                    <>
                      {' · '}
                      <span className="font-semibold text-rose-700">
                        {int(guiasAtrasadas.length)} atrasada{guiasAtrasadas.length === 1 ? '' : 's'} ·{' '}
                        <span className="font-mono">{brl(guiasAtrasadas.reduce((a, g) => a + g.saldoNum, 0))}</span>
                      </span>
                    </>
                  )}
                </span>
              </div>
              <p className="mt-1 text-xs text-slate-600">
                Guias do contador, boletos e Pix copia-e-cola em aberto: as atrasadas e as que vencem até{' '}
                {formatDate(guiasAte)}, fora do filtro de datas lá embaixo. Cada uma tem o link pra pagar.
                {!todasFiliais && casas.length > 1 && (
                  <>
                    {' '}
                    <Link href="/financeiro?filialId=todas" className="font-medium text-slate-800 underline">
                      Ver de todas as casas
                    </Link>
                  </>
                )}
              </p>
              {guiasPagar.length === 0 ? (
                <p className="mt-3 text-xs text-emerald-700">
                  ✓ Nada atrasado nem vencendo nos próximos 15 dias.
                </p>
              ) : (
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-left text-slate-500">
                        <th className="py-1 pr-2">Vencimento</th>
                        {todasFiliais && <th className="py-1 pr-2">Casa</th>}
                        <th className="py-1 pr-2">Descrição</th>
                        <th className="py-1 pr-2 text-right">Saldo</th>
                        <th className="py-1">Pagar</th>
                      </tr>
                    </thead>
                    <tbody>
                      {guiasPagar.map((g) => {
                        const ateRepasse = g.venc > diasAtrasBr(-7) ? g.venc : diasAtrasBr(-7);
                        return (
                          <tr key={g.id} className="border-t border-slate-200/70 align-top">
                            <td className="whitespace-nowrap py-1.5 pr-2">
                              {formatDate(g.venc)}
                              <span
                                className={`ml-1 ${
                                  g.dias < 0
                                    ? 'font-semibold text-rose-700'
                                    : g.dias === 0
                                      ? 'font-semibold text-amber-700'
                                      : 'text-slate-500'
                                }`}
                              >
                                {g.dias < 0
                                  ? `atrasada ${-g.dias} dia${g.dias === -1 ? '' : 's'}`
                                  : g.dias === 0
                                    ? 'vence hoje'
                                    : `em ${g.dias} dia${g.dias === 1 ? '' : 's'}`}
                              </span>
                            </td>
                            {todasFiliais && (
                              <td className="whitespace-nowrap py-1.5 pr-2">{nomeFilial.get(g.filial_id) ?? '—'}</td>
                            )}
                            <td className="py-1.5 pr-2">
                              <Link href={`/financeiro/conta/${g.id}`} className="text-slate-800 hover:underline">
                                {g.descricao ?? '—'}
                              </Link>
                            </td>
                            <td className="whitespace-nowrap py-1.5 pr-2 text-right font-mono">{brl(g.saldoNum)}</td>
                            <td className="py-1.5">
                              {guiasSaindo.has(g.id) ? (
                                <Link
                                  href={`/financeiro/pagar-conta?filialId=${g.filial_id}`}
                                  className="inline-block whitespace-nowrap rounded-md bg-amber-100 px-2 py-0.5 text-amber-800 hover:underline"
                                  title="O pagamento já saiu pela tela Pagar conta (aguardando aprovação, agendado ou esperando a baixa). Clique pra acompanhar."
                                >
                                  ⏳ pagamento saindo
                                </Link>
                              ) : g.codigo && g.pixVencido ? (
                                <Link
                                  href={`/financeiro/conta/${g.id}`}
                                  className="inline-block rounded-md bg-amber-100 px-2 py-0.5 text-amber-900 hover:underline"
                                  title="O Pix da guia do FGTS Digital só vale até o 'Pagar até' da guia. Vencido, o banco recusa: precisa de guia atualizada do contador."
                                >
                                  ⚠ Pix vencido — pedir guia nova ao contador
                                </Link>
                              ) : g.codigo && podePagarGuias ? (
                                <Link
                                  href={`/financeiro/pagar-conta?filialId=${g.filial_id}&contaId=${g.id}`}
                                  className="inline-block whitespace-nowrap rounded-md bg-emerald-600 px-2 py-0.5 font-medium text-white hover:bg-emerald-700"
                                  title="Abre o Pagar conta já com esta conta escolhida — é só conferir e confirmar."
                                >
                                  Pagar pelo código →
                                </Link>
                              ) : g.codigo ? (
                                <Link
                                  href={`/financeiro/conta/${g.id}`}
                                  className="inline-block whitespace-nowrap rounded-md bg-slate-100 px-2 py-0.5 text-slate-700 hover:underline"
                                  title="A conta tem o código (boleto ou Pix). Quem tem permissão paga pela tela Pagar conta."
                                >
                                  🔳 ver código
                                </Link>
                              ) : g.repasse ? (
                                <Link
                                  href={`/financeiro/pedidos-pix?filialId=${g.filial_id}&ate=${ateRepasse}&ver=todas`}
                                  className="inline-block whitespace-nowrap rounded-md bg-sky-600 px-2 py-0.5 font-medium text-white hover:bg-sky-700"
                                  title="Repasse da parte desta casa pra quem paga a guia inteira: sai por Pix na tela Pagar por Pix."
                                >
                                  💠 Pagar por Pix →
                                </Link>
                              ) : (
                                <Link
                                  href={`/financeiro/conta/${g.id}`}
                                  className="inline-block rounded-md bg-amber-100 px-2 py-0.5 text-amber-900 hover:underline"
                                  title="Conta lançada de uma guia do contador, mas sem código de barras nem Pix válido. Peça a guia atualizada ao contador."
                                >
                                  ⚠ sem código — pedir guia atualizada ao contador
                                </Link>
                              )}
                              {g.codigo && g.dias < 0 && !g.pixVencido && !guiasSaindo.has(g.id) && !g.codigo.startsWith('000201') ? (
                                <div className="mt-0.5 text-[10px] leading-tight text-slate-500">
                                  vencida: se o banco recusar o código, pedir guia atualizada
                                </div>
                              ) : null}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              {guiasLidas && guiasLidas.n > 0 && (
                <p className="mt-3 text-xs text-slate-700">
                  📄 {int(guiasLidas.n)} guia{guiasLidas.n === 1 ? '' : 's'} do contador lida
                  {guiasLidas.n === 1 ? '' : 's'} e ainda não lançada{guiasLidas.n === 1 ? '' : 's'} (
                  <span className="font-mono">{brl(Number(guiasLidas.total))}</span>): sem lançar, não vira conta a
                  pagar.{' '}
                  <Link href="/financeiro/impostos" className="font-medium text-slate-900 underline">
                    Ver em Impostos →
                  </Link>
                </p>
              )}
            </div>

            {ebReceber && (
              <div className="mt-6 rounded-lg border border-emerald-200 bg-emerald-50/50 p-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h2 className="text-sm font-semibold text-emerald-900">A receber das casas</h2>
                  <span className="text-xs text-emerald-800">
                    {int(ebReceber.length)} em aberto ·{' '}
                    <span className="font-mono">{brl(ebReceber.reduce((a, r) => a + Number(r.saldo), 0))}</span>
                  </span>
                </div>
                <p className="mt-1 text-xs text-slate-600">
                  Contas das casas com a E.B. de favorecida (repasse de rescisão, fatura). A baixa é feita na conta da casa quando o Pix sai.
                </p>
                {ebReceber.length === 0 ? (
                  <p className="mt-3 text-xs text-slate-500">Nada em aberto.</p>
                ) : (
                  <table className="mt-3 w-full text-xs">
                    <thead>
                      <tr className="text-left text-slate-500">
                        <th className="py-1 pr-2">Vencimento</th>
                        <th className="py-1 pr-2">Casa</th>
                        <th className="py-1 pr-2">Descrição</th>
                        <th className="py-1 text-right">Saldo</th>
                      </tr>
                    </thead>
                    <tbody>
                      {ebReceber.map((r) => (
                        <tr key={r.id} className="border-t border-emerald-100">
                          <td className="py-1 pr-2">{formatDate(r.venc)}</td>
                          <td className="py-1 pr-2">{r.casa}</td>
                          <td className="py-1 pr-2">
                            <Link href={`/financeiro/conta/${r.id}`} className="text-slate-800 hover:underline">
                              {r.descricao ?? '—'}
                            </Link>
                          </td>
                          <td className="py-1 text-right font-mono">{brl(Number(r.saldo))}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            )}

            {/* KPIs */}
            <div className="mt-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
              <KpiCard
                label="Em aberto (total)"
                qtd={Number(kpis?.emAberto?.qtd ?? 0)}
                valor={Number(kpis?.emAberto?.total ?? 0)}
                tom="slate"
                href={href({ status: 'aberto', tipoData: 'vencimento' })}
              />
              <KpiCard
                label="Atrasadas"
                qtd={Number(kpis?.vencidas?.qtd ?? 0)}
                valor={Number(kpis?.vencidas?.total ?? 0)}
                tom="rose"
                href={href({ status: 'atrasado', tipoData: 'vencimento' })}
              />
              <KpiCard
                label="Vence hoje"
                qtd={Number(kpis?.vencehoje?.qtd ?? 0)}
                valor={Number(kpis?.vencehoje?.total ?? 0)}
                tom="amber"
                href={href({
                  tipoData: 'vencimento',
                  dataIni: hoje,
                  dataFim: hoje,
                  status: 'aberto',
                })}
              />
              <KpiCard
                label={
                  tipoData === 'pagamento' ? 'Pagas no período' : 'Pagas (últimos 30d)'
                }
                qtd={Number(kpis?.pagas?.qtd ?? 0)}
                valor={Number(kpis?.pagas?.total ?? 0)}
                tom="emerald"
                href={href({ tipoData: 'pagamento', status: 'pago' })}
              />
            </div>

            {/* Filtro de data — principal */}
            <div className="mt-6 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
              <div className="flex flex-wrap items-end gap-4">
                <div>
                  <label className="block text-[11px] font-medium uppercase tracking-wide text-slate-500">
                    Tipo de data
                  </label>
                  <div className="mt-1 flex gap-1">
                    {TIPOS_DATA.map((t) => (
                      <Link
                        key={t.value}
                        href={href({ tipoData: t.value })}
                        className={`rounded-md border px-3 py-1.5 text-xs ${
                          tipoData === t.value
                            ? 'border-slate-900 bg-slate-900 text-white'
                            : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        {t.label}
                      </Link>
                    ))}
                  </div>
                </div>

                <form action="/financeiro" method="GET" className="flex flex-wrap items-end gap-2">
                  {filialSelecionada && (
                    <input
                      type="hidden"
                      name="filialId"
                      value={todasFiliais ? 'todas' : filialSelecionada.id}
                    />
                  )}
                  <input type="hidden" name="tipoData" value={tipoData} />
                  {status !== 'todas' && (
                    <input type="hidden" name="status" value={status} />
                  )}
                  {origemFiltro !== 'todas' && (
                    <input type="hidden" name="origem" value={origemFiltro} />
                  )}
                  <div>
                    <label className="block text-[11px] font-medium uppercase tracking-wide text-slate-500">
                      De
                    </label>
                    <input
                      type="date"
                      name="dataIni"
                      defaultValue={dataIni}
                      className="mt-1 rounded-md border border-slate-300 px-2 py-1.5 text-sm font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium uppercase tracking-wide text-slate-500">
                      Até
                    </label>
                    <input
                      type="date"
                      name="dataFim"
                      defaultValue={dataFim}
                      className="mt-1 rounded-md border border-slate-300 px-2 py-1.5 text-sm font-mono"
                    />
                  </div>
                  <div className="min-w-[180px] flex-1">
                    <label className="block text-[11px] font-medium uppercase tracking-wide text-slate-500">
                      Fornecedor / descrição
                    </label>
                    <input
                      type="text"
                      name="nome"
                      defaultValue={nomeBusca}
                      placeholder="busca por nome ou texto da descrição"
                      list="fornecedores-sugestao"
                      autoComplete="off"
                      className="mt-1 w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm"
                    />
                    <datalist id="fornecedores-sugestao">
                      {fornecedoresSugestao.map((f) =>
                        f.nome ? <option key={f.nome} value={f.nome} /> : null,
                      )}
                    </datalist>
                  </div>
                  <div className="min-w-[200px]">
                    <label className="block text-[11px] font-medium uppercase tracking-wide text-slate-500">
                      Categoria
                    </label>
                    <select
                      name="categoriaId"
                      defaultValue={categoriaId ?? ''}
                      className="mt-1 w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm"
                    >
                      <option value="">todas</option>
                      {categoriasSelect.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.descricao ?? '(sem descrição)'}
                        </option>
                      ))}
                    </select>
                  </div>
                  <button
                    type="submit"
                    className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800"
                  >
                    Aplicar
                  </button>
                  {algumFiltroExtra && (
                    <Link
                      href={href({
                        categoriaId: '',
                        nome: '',
                        origem: 'todas',
                      })}
                      className="rounded-md border border-slate-300 px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-50"
                    >
                      Limpar
                    </Link>
                  )}
                </form>

                {/* Presets rapidos */}
                <div className="ml-auto flex flex-wrap items-center gap-1">
                  <span className="text-[11px] uppercase text-slate-500 mr-1">Atalhos:</span>
                  <PresetLink href={href({ dataIni: hoje, dataFim: hoje })} label="Hoje" />
                  <PresetLink
                    href={href({ dataIni: diasAtrasBr(7), dataFim: hoje })}
                    label="7d"
                  />
                  <PresetLink
                    href={href({ dataIni: diasAtrasBr(30), dataFim: hoje })}
                    label="30d"
                  />
                  <PresetLink
                    href={href({
                      dataIni: hoje.slice(0, 7) + '-01',
                      dataFim: hoje,
                    })}
                    label="Este mês"
                  />
                  <PresetLink
                    href={href({
                      dataIni: hoje,
                      dataFim: diasAtrasBr(-30),
                    })}
                    label="Próx 30d"
                  />
                </div>
              </div>

              {/* Pills de status secundario */}
              <div className="mt-4 flex flex-wrap items-center gap-2 text-xs">
                <span className="text-slate-500">Status:</span>
                {(
                  [
                    ['todas', 'Todas'],
                    ['aberto', 'Em aberto'],
                    ['pago', 'Pago'],
                    ['atrasado', 'Atrasado'],
                  ] as Array<[StatusFiltro, string]>
                ).map(([k, label]) => (
                  <Link
                    key={k}
                    href={href({ status: k })}
                    className={`rounded-md border px-3 py-1 ${
                      status === k
                        ? k === 'pago'
                          ? 'border-emerald-700 bg-emerald-700 text-white'
                          : k === 'atrasado'
                            ? 'border-rose-700 bg-rose-700 text-white'
                            : 'border-slate-900 bg-slate-900 text-white'
                        : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    {label}
                  </Link>
                ))}
              </div>

              {/* Pills de origem */}
              <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                <span className="text-slate-500">Origem:</span>
                {(
                  [
                    ['todas', 'Todas', 'slate'],
                    ['CONSUMER', '🖥 PDV', 'slate'],
                    ['NFE', '📄 NFe', 'violet'],
                    ['FOLHA', '👥 Folha', 'amber'],
                    ['MANUAL', '✍ Manual', 'slate'],
                    ['TRANSFERENCIA', '↔ Transferência', 'slate'],
                    ['ENCONTRO_CONTAS', '⚖️ Encontro', 'slate'],
                    ['MUTUO', '🤝 Empréstimo', 'slate'],
                  ] as Array<[OrigemFiltro, string, 'slate' | 'violet' | 'amber']>
                ).map(([k, label, tom]) => {
                  const ativo = origemFiltro === k;
                  const cls = ativo
                    ? tom === 'violet'
                      ? 'border-violet-700 bg-violet-700 text-white'
                      : tom === 'amber'
                        ? 'border-amber-600 bg-amber-600 text-white'
                        : 'border-slate-900 bg-slate-900 text-white'
                    : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50';
                  return (
                    <Link
                      key={k}
                      href={href({ origem: k })}
                      className={`rounded-md border px-3 py-1 ${cls}`}
                    >
                      {label}
                    </Link>
                  );
                })}
              </div>
            </div>

            {/* Tabela */}
            <div className="mt-4 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
              {contas.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-slate-200 bg-slate-50 px-4 py-2 text-xs text-slate-600">
                  <span>
                    <b className="text-slate-900">{int(resumo.listadas)}</b>{' '}
                    {resumo.listadas === 1 ? 'conta' : 'contas'} nesse filtro
                    {cortou ? ` (na tela, as ${int(contas.length)} primeiras)` : ''} ·{' '}
                    <span className="font-mono">{brl(resumo.total)}</span>
                    {resumo.noBordero > 0 && (
                      <span
                        className="text-indigo-700"
                        title="Contas pagas pela lotérica dentro de um borderô: o dinheiro delas já está na conta da lotérica, somar de novo contaria em dobro"
                      >
                        {' '}
                        · {int(resumo.noBordero)} no borderô (
                        <span className="font-mono">{brl(resumo.noBorderoValor)}</span>) já contadas na lotérica
                      </span>
                    )}
                  </span>
                  <span>
                    em aberto <span className="font-mono text-slate-900">{brl(resumo.aberto)}</span> ({int(resumo.abertas)}) · pagas{' '}
                    <span className="font-mono text-emerald-700">{brl(resumo.pago)}</span> ({int(resumo.pagas)})
                  </span>
                </div>
              )}
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-left text-xs font-medium uppercase tracking-wide text-slate-500">
                  <tr>
                    <th className="px-4 py-2 w-2"></th>
                    {todasFiliais && <th className="px-4 py-2">Filial</th>}
                    <th className="px-4 py-2">Vencimento</th>
                    <th className="px-4 py-2">Lançado em</th>
                    <th className="px-4 py-2">Fornecedor</th>
                    <th className="px-4 py-2">Descrição</th>
                    <th className="px-4 py-2">Categoria</th>
                    <th className="px-4 py-2">Parcela</th>
                    <th className="px-4 py-2 text-right">Valor</th>
                    <th className="px-4 py-2 text-right">Pago</th>
                    <th className="px-4 py-2 text-right">Saldo</th>
                    <th className="px-4 py-2">Pagamento</th>
                  </tr>
                </thead>
                <tbody>
                  {contas.length === 0 ? (
                    <tr>
                      <td colSpan={todasFiliais ? 12 : 11} className="px-4 py-6 text-center text-xs text-slate-500">
                        Nenhuma conta nesse filtro.
                      </td>
                    </tr>
                  ) : (
                    contas.map((c) => {
                      const venc = formatDate(c.dataVencimento);
                      const pgto = c.dataPagamento ? formatDate(c.dataPagamento) : '—';
                      const lanc = c.dataCadastro
                        ? new Date(c.dataCadastro).toLocaleDateString('pt-BR', {
                            timeZone: 'America/Sao_Paulo',
                          })
                        : '—';
                      const pago = !!c.dataPagamento;
                      const atrasado = !pago && c.dataVencimento < hoje;
                      const rowBg = pago
                        ? 'bg-emerald-50/40'
                        : atrasado
                          ? 'bg-rose-50/40'
                          : '';
                      const stripe = pago
                        ? 'bg-emerald-500'
                        : atrasado
                          ? 'bg-rose-500'
                          : 'bg-slate-200';
                      return (
                        <tr
                          key={c.id}
                          className={`border-t border-slate-100 ${rowBg}`}
                        >
                          <td className="px-0 py-2">
                            <div className={`h-full w-1 ${stripe}`} style={{ minHeight: '2.25rem' }} />
                          </td>
                          {todasFiliais && (
                            <td className="px-4 py-2 text-xs text-slate-700">
                              {nomeFilial.get(c.filialId) ?? '—'}
                            </td>
                          )}
                          <td
                            className={`px-4 py-2 font-mono text-xs ${
                              atrasado ? 'text-rose-700 font-medium' : 'text-slate-700'
                            }`}
                          >
                            {venc}
                          </td>
                          <td className="px-4 py-2 font-mono text-[11px] text-slate-500">
                            {lanc}
                          </td>
                          <td className="px-4 py-2 text-xs text-slate-800">
                            <div className="flex items-center gap-1.5">
                              <span>
                                {c.fornecedorNome ?? (
                                  <span className="text-slate-400">sem fornecedor</span>
                                )}
                              </span>
                              {c.origem === 'NFE' && (
                                <span
                                  className="rounded bg-violet-100 px-1 py-0.5 text-[9px] font-medium text-violet-800"
                                  title={
                                    c.notaCompraId
                                      ? 'Originada de uma NFe lançada no estoque'
                                      : 'Origem NFe'
                                  }
                                >
                                  NFe
                                </span>
                              )}
                              {c.origem === 'FOLHA' && (
                                <span
                                  className="rounded bg-amber-100 px-1 py-0.5 text-[9px] font-medium text-amber-800"
                                  title="Lançamento gerado pelo fechamento da folha semanal"
                                >
                                  FOLHA
                                </span>
                              )}
                              {c.borderoId && (
                                <span
                                  className="rounded bg-indigo-100 px-1 py-0.5 text-[9px] font-medium text-indigo-800"
                                  title="Paga pela lotérica dentro de um borderô — não conta como saída; a saída é a conta do intermediário"
                                >
                                  📦 NO BORDERÔ
                                </span>
                              )}
                              {c.origem === 'BORDERO' && (
                                <span
                                  className="rounded bg-indigo-100 px-1 py-0.5 text-[9px] font-medium text-indigo-800"
                                  title="Borderô da folha: um Pix só pro intermediário, que paga cada pessoa"
                                >
                                  📦 BORDERÔ
                                </span>
                              )}
                              {c.origem === 'MUTUO' && (
                                <Link
                                  href="/financeiro/emprestimos"
                                  className="rounded bg-sky-100 px-1 py-0.5 text-[9px] font-medium text-sky-800"
                                  title="Empréstimo (mútuo) entre empresas — não é despesa; ver em Empréstimos"
                                >
                                  🤝 EMPRÉSTIMO
                                </Link>
                              )}
                              {(c.origem === 'TRANSFERENCIA' || c.origem === 'ENCONTRO_CONTAS') && (
                                <Link
                                  href="/movimento/transferencias"
                                  className="rounded bg-teal-100 px-1 py-0.5 text-[9px] font-medium text-teal-800"
                                  title={
                                    c.origem === 'TRANSFERENCIA'
                                      ? 'Mercadoria recebida de outra casa — compensa no encontro de contas do mês'
                                      : 'Diferença do encontro de contas entre casas — pagar de verdade (Pix/TED)'
                                  }
                                >
                                  {c.origem === 'TRANSFERENCIA' ? 'TRANSF' : 'ENCONTRO'}
                                </Link>
                              )}
                            </div>
                          </td>
                          <td className="px-4 py-2 text-xs text-slate-600">
                            {c.notaCompraId ? (
                              <a
                                href={`/movimento/entrada-notas/${c.notaCompraId}`}
                                className="text-violet-700 hover:underline"
                                title="Ver a nota de origem"
                              >
                                {c.descricao ?? '—'}
                              </a>
                            ) : (
                              <Link
                                href={`/financeiro/conta/${c.id}`}
                                className="text-sky-700 underline-offset-2 hover:underline"
                                title="Abrir a conta — histórico de pagamentos, alterar, excluir"
                              >
                                {c.descricao ?? '(abrir conta)'}
                              </Link>
                            )}
                            {!pago && Number(c.valorPago ?? 0) > 0 && (
                              <span
                                className="ml-1.5 rounded bg-amber-100 px-1 py-0.5 text-[9px] font-bold text-amber-800"
                                title={`Pago parcialmente: ${brl(Number(c.valorPago))}`}
                              >
                                PARCIAL
                              </span>
                            )}
                          </td>
                          <td className="px-4 py-2 text-xs text-slate-600">
                            {c.categoriaDescricao ?? '—'}
                          </td>
                          <td className="px-4 py-2 font-mono text-xs text-slate-600">
                            {c.parcela && c.totalParcelas
                              ? `${c.parcela}/${c.totalParcelas}`
                              : '—'}
                          </td>
                          <td
                            className={`px-4 py-2 text-right font-mono text-sm font-medium ${
                              pago ? 'text-emerald-700' : 'text-slate-900'
                            }`}
                          >
                            {brl(c.valor)}
                          </td>
                          {(() => {
                            const vPago = Number(c.valorPago ?? 0);
                            const saldo = pago ? 0 : Math.max(0, Number(c.valor) - vPago);
                            return (
                              <>
                                <td className="px-4 py-2 text-right font-mono text-xs text-emerald-700">
                                  {vPago > 0 ? brl(vPago) : <span className="text-slate-300">—</span>}
                                </td>
                                <td
                                  className={`px-4 py-2 text-right font-mono text-sm font-medium ${
                                    saldo > 0 ? (atrasado ? 'text-rose-700' : 'text-slate-900') : 'text-slate-300'
                                  }`}
                                >
                                  {saldo > 0 ? brl(saldo) : '—'}
                                </td>
                              </>
                            );
                          })()}
                          <td className="px-4 py-2 text-xs">
                            {pago ? (
                              <span className="inline-flex items-center gap-1 rounded-md bg-emerald-100 px-2 py-0.5 text-emerald-800">
                                ✓ {pgto} · {brl(c.valorPago)}
                              </span>
                            ) : c.borderoId ? (
                              <span
                                className="inline-flex items-center gap-1 rounded-md bg-indigo-100 px-2 py-0.5 text-indigo-800"
                                title="Está num borderô da lotérica. A baixa entra quando chegar o comprovante do depósito da pessoa (Folha → Baixa por comprovantes)."
                              >
                                ⏳ aguardando depósito
                              </span>
                            ) : atrasado ? (
                              <span className="inline-flex items-center gap-1 rounded-md bg-rose-100 px-2 py-0.5 text-rose-800">
                                ⚠ atrasada
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-2 py-0.5 text-slate-700">
                                aberta
                              </span>
                            )}
                            {comCodigo.has(c.id) &&
                              (pagamentoSaindo.has(c.id) ? (
                                <Link
                                  href={`/financeiro/pagar-conta?filialId=${c.filialId}`}
                                  className="mt-1 block w-fit rounded-md bg-amber-100 px-2 py-0.5 text-amber-800 hover:underline"
                                  title="O pagamento desta conta já saiu pela tela Pagar conta (aguardando aprovação, agendado ou esperando a baixa). Clique pra acompanhar."
                                >
                                  ⏳ pagamento saindo
                                </Link>
                              ) : podePagarPeloSistema ? (
                                <Link
                                  href={`/financeiro/pagar-conta?filialId=${c.filialId}&contaId=${c.id}`}
                                  className="mt-1 block w-fit rounded-md bg-emerald-600 px-2 py-0.5 font-medium text-white hover:bg-emerald-700"
                                  title="Conta lançada com o código (guia, boleto ou Pix copia-e-cola). Abre o Pagar conta já com ela escolhida — é só conferir e confirmar."
                                >
                                  🔳 Pagar pelo código →
                                </Link>
                              ) : (
                                <span
                                  className="mt-1 block w-fit rounded-md bg-slate-100 px-2 py-0.5 text-slate-600"
                                  title="Conta lançada com o código (guia, boleto ou Pix copia-e-cola). Quem tem permissão paga pela tela Pagar conta."
                                >
                                  🔳 tem código pra pagar
                                </span>
                              ))}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
                {contas.length > 0 && (
                  <tfoot className="border-t-2 border-slate-300 bg-slate-50 text-xs">
                    <tr>
                      <td colSpan={todasFiliais ? 8 : 7} className="px-4 py-2 text-right text-slate-600">
                        Pagas · <b className="text-slate-900">{int(resumo.pagas)}</b>{' '}
                        {resumo.pagas === 1 ? 'pagamento' : 'pagamentos'}
                      </td>
                      <td className="px-4 py-2 text-right font-mono text-sm font-medium text-emerald-700">
                        {brl(resumo.pago)}
                      </td>
                      <td />
                      <td />
                      <td />
                    </tr>
                    <tr>
                      <td colSpan={todasFiliais ? 8 : 7} className="px-4 py-2 text-right text-slate-600">
                        Em aberto · <b className="text-slate-900">{int(resumo.abertas)}</b>{' '}
                        {resumo.abertas === 1 ? 'conta' : 'contas'}
                      </td>
                      <td className="px-4 py-2 text-right font-mono text-sm font-medium text-slate-900">
                        {brl(resumo.aberto)}
                      </td>
                      <td />
                      <td />
                      <td />
                    </tr>
                    {resumo.noBordero > 0 && (
                      <tr title="Contas pagas pela lotérica dentro de um borderô: o dinheiro delas já está na conta da lotérica, somar de novo contaria em dobro">
                        <td colSpan={todasFiliais ? 8 : 7} className="px-4 py-2 text-right text-indigo-700">
                          No borderô, já contadas na conta da lotérica ·{' '}
                          <b>{int(resumo.noBordero)}</b> {resumo.noBordero === 1 ? 'conta' : 'contas'}
                        </td>
                        <td className="px-4 py-2 text-right font-mono text-sm text-indigo-700">
                          {brl(resumo.noBorderoValor)}
                        </td>
                        <td />
                        <td />
                        <td />
                      </tr>
                    )}
                    {resumo.pagoAMaisQtd > 0 && (
                      <tr title="Diferença entre o que saiu e o valor lançado na conta. Total + esta linha = pago + falta pagar">
                        <td colSpan={todasFiliais ? 8 : 7} className="px-4 py-2 text-right text-slate-600">
                          Pago acima do valor da conta (juros, multa) · <b className="text-slate-900">{int(resumo.pagoAMaisQtd)}</b>{' '}
                          {resumo.pagoAMaisQtd === 1 ? 'conta' : 'contas'}
                        </td>
                        <td className="px-4 py-2 text-right font-mono text-sm text-slate-600">
                          + {brl(resumo.pagoAMais)}
                        </td>
                        <td />
                        <td />
                        <td />
                      </tr>
                    )}
                    {resumo.pagoAMenosQtd > 0 && (
                      <tr title="Conta baixada por menos que o valor lançado">
                        <td colSpan={todasFiliais ? 8 : 7} className="px-4 py-2 text-right text-slate-600">
                          Pago abaixo do valor da conta (desconto) · <b className="text-slate-900">{int(resumo.pagoAMenosQtd)}</b>{' '}
                          {resumo.pagoAMenosQtd === 1 ? 'conta' : 'contas'}
                        </td>
                        <td className="px-4 py-2 text-right font-mono text-sm text-slate-600">
                          − {brl(resumo.pagoAMenos)}
                        </td>
                        <td />
                        <td />
                        <td />
                      </tr>
                    )}
                    <tr className="border-t border-slate-200">
                      <td colSpan={todasFiliais ? 8 : 7} className="px-4 py-2 text-right font-medium text-slate-700">
                        Total · <b className="text-slate-900">{int(resumo.qtd)}</b>{' '}
                        {resumo.qtd === 1 ? 'conta' : 'contas'}
                      </td>
                      <td className="px-4 py-2 text-right font-mono text-sm font-bold text-slate-900">
                        {brl(resumo.total)}
                      </td>
                      <td
                        className="px-4 py-2 text-right font-mono text-sm font-bold text-emerald-700"
                        title="Tudo que já saiu pra essas contas, incluindo pagamentos parciais"
                      >
                        {brl(resumo.pagoTudo)}
                      </td>
                      <td
                        className="px-4 py-2 text-right font-mono text-sm font-bold text-slate-900"
                        title="O que ainda falta pagar"
                      >
                        {brl(resumo.aberto)}
                      </td>
                      <td />
                    </tr>
                  </tfoot>
                )}
              </table>
              {cortou && (
                <p className="border-t border-slate-200 bg-slate-50 px-4 py-2 text-center text-xs text-slate-500">
                  Na tela, {int(contas.length)} de {int(resumo.listadas)} linhas. O total acima já é de todas.{' '}
                  <Link
                    href={href({ todas: '1' })}
                    prefetch={false}
                    className="font-medium text-sky-700 underline-offset-2 hover:underline"
                  >
                    Mostrar todas
                  </Link>
                </p>
              )}
            </div>
          </>
        )}
      </section>
    </main>
  );
}

function KpiCard({
  label,
  qtd,
  valor,
  tom,
  href,
}: {
  label: string;
  qtd: number;
  valor: number;
  tom: 'slate' | 'emerald' | 'amber' | 'rose';
  href?: string;
}) {
  const cor = {
    slate: 'border-slate-200 bg-white',
    emerald: 'border-emerald-200 bg-emerald-50',
    amber: 'border-amber-200 bg-amber-50',
    rose: 'border-rose-200 bg-rose-50',
  }[tom];
  const inner = (
    <div className={`rounded-xl border p-4 ${cor} ${href ? 'cursor-pointer hover:shadow-sm' : ''}`}>
      <p className="text-[11px] font-medium uppercase tracking-wide text-slate-600">{label}</p>
      <p className="mt-1 text-2xl font-bold text-slate-900">{int(qtd)}</p>
      <p className="text-xs text-slate-700">{brl(valor)}</p>
    </div>
  );
  return href ? <Link href={href}>{inner}</Link> : inner;
}

function PresetLink({ href, label }: { href: string; label: string }) {
  return (
    <Link
      href={href}
      className="rounded border border-slate-200 px-2 py-1 text-[11px] text-slate-600 hover:bg-slate-50"
    >
      {label}
    </Link>
  );
}
