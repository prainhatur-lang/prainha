// /financeiro/pedidos-pix — pedidos que se pagam por Pix (pedido sem nota,
// hortifruti, peixe, carne…), agrupados por fornecedor, com a chave Pix pra
// copiar e o valor. Quem paga é o dono, no app do Inter; aqui ele copia chave e
// valor, cadastra a chave que falta e dá a baixa depois de pagar.
// Pedido do dono (20/10/2026), começando pela Prainha Mar.
//
// O que entra (padrão): conta em aberto com "Pedido sem nota" na descrição, ou
// lançada à mão (MANUAL), ou de fornecedor com chave Pix — menos o que tem
// cara de boleto/guia (parcela "2/4", DARF/FGTS/INSS, boleto anexado). "Todas"
// mostra também essas e as NF-e.
// Desde 03/11/2026 (dono): nota faturada com boleto NÃO entra. NF-e (ligada à
// conta, ou conta à mão que é só o número da nota) só entra se o XML diz Pix
// à vista (tPag 17/20, ou dinheiro 01 sem duplicata); boleto, duplicata,
// várias parcelas ou XML sem forma = fica de fora, mesmo com "Pedido sem nota"
// na descrição. Pedido sem nota de verdade (foto), borderô e rescisão seguem. Folha mensal do
// sistema (botão "Lançar pagamentos da folha") entra desde 05/11/2026. Folha semanal, transferência, encontro de contas e
// conta do Consumer ficam de fora (têm fluxo próprio).
// Nada aqui manda dinheiro: a baixa usa a rota de sempre
// (/api/financeiro/contas/[id]/baixas) e a chave, a do cadastro de fornecedor.
// EXCEÇÃO desde 20/10/2026 (pedido do dono): "💸 Pagar" (um Pix por conta) manda o Pix
// pela API de pagamentos do Inter (só Admin, tabela pix_pagamento) e dá a
// baixa quando o banco confirma. O caminho de copiar + baixa continua igual.

import { redirect } from 'next/navigation';
import Link from 'next/link';
import { exigirPerm } from '@/lib/exigir-perm';
import { podeUsuario } from '@/lib/permissoes-runtime';
import { createClient } from '@/lib/supabase/server';
import { filiaisDoFinanceiro } from '@/lib/eb/acesso-financeiro';
import { escolherFilial } from '@/lib/filial-ativa';
import { db, schema } from '@concilia/db';
import { and, eq, isNull, lte, notInArray, or, sql } from 'drizzle-orm';
import { AppHeader } from '@/components/app-header';
import { brl } from '@/lib/format';
import { hojeBr, diasAtrasBr } from '@/lib/datas';
import { PAGADOR_FOLHA, type EmpresaFolha } from '@/lib/rh/arquivo-pagamento-folha';
import { contaInterDoPagador, decimoNoArquivoDasContas, linhasDecimoTerceiroInter } from '@/lib/rh/decimo-terceiro-arquivo-inter';
import { salarioNoArquivoDasContas } from '@/lib/rh/folha-salario-arquivo';
import { GrupoPix, type GrupoPedidos } from './grupo-pix';
import { conferirPixAbertosNoInter, situacaoPixDasContas } from '@/lib/pix-conferir-auto';
import { PixEnviados, type PixEnviado } from './pix-enviados';
import { destinatarioDoPix, ROTULO_ORIGEM, ultimosEnviosComprovante } from '@/lib/pix-comprovante-whatsapp';
import { SaldoInterFaixa } from './saldo-inter';
import { PagarTodosPix, type PessoaPix } from '@/app/rh/decimo-terceiro/pagamentos/pagar-todos-pix';
import { contasEmPixAberto, podePagarPix } from '@/lib/pix-pagamento';
import { resolverCredenciaisInterPagamentos, buscarPagamentosInter } from '@/lib/inter';
import {
  casarBoletos,
  centavos,
  contasBaixadasPorBoleto,
  contasDaJanela,
  pagamentoAgendado,
  pagamentoCancelado,
} from '@/lib/boletos-inter';
import { urlFotoPedido } from '@/lib/pedido-sem-nota';
import { recebedorBate } from '@/lib/pix-titular';
import { rescisoesDasContas, sqlEhRescisao } from '@/lib/rh/rescisao-pix';
import { folhaMensalDasContas, sqlEhFolhaMensal } from '@/lib/rh/folha-mensal-pix';
import { destinoContaInter, folhaSemanalChavePixDasContas, folhaPessoaContaInterDasContas, folhaSemanalPixDasContas, funcionarioContaInterDasContas, rescisaoContaInterDasContas, sqlEhFolhaSemanalPix } from '@/lib/rh/folha-semanal-pix';
import { consumerParado, FORNECEDORES_CONSUMER_NO_PIX } from '@/lib/consumer-contas';
import { formaEfetiva, gemeasDasContas } from '@/lib/conta-mesma-divida';
import { sqlAguardaMercadoria } from '@/lib/conta-aguarda-mercadoria';

export const dynamic = 'force-dynamic';

interface SP {
  filialId?: string;
  ate?: string;
  ver?: string;
}

const ORIGENS_FORA = ['CONSUMER', 'FOLHA', 'TRANSFERENCIA', 'ENCONTRO_CONTAS'];

const DIA_MES = String.raw`\d{1,2}\s*\/\s*\d{1,2}(?:\s*\/\s*\d{2,4})?`;
/** Duas ou mais datas seguidas: "31/10, 01/11 e 02/11", "07/11 e 08/11/2026". */
const RE_LISTA_DATAS = new RegExp(String.raw`\b${DIA_MES}(?:\s*(?:,|\be\b)\s*${DIA_MES})+`, 'gi');

/** Conta com cara de boleto ou guia — não se paga por Pix ao fornecedor. */
function pareceBoleto(descricao: string, fornecedor: string, temBoleto: boolean) {
  if (temBoleto) return true;
  if (/(darf|fgts|inss|guia|boleto)/i.test(descricao)) return true;
  // Datas não são parcela (26/10/2026): "16/10/2026" e "09/10 a 16/10" saem antes do teste.
  // Lista de datas também não é parcela (12/11/2026, recibos do Glaedson:
  // "31/10, 01/11 e 02/11" e "07/11 e 08/11/2026" liam "01/11" como parcela
  // 1 de 11 e as contas sumiam do Pix): 2+ datas ligadas por vírgula ou "e".
  const semDatas = descricao
    .replace(RE_LISTA_DATAS, ' ')
    .replace(/\b\d{1,2}\s*\/\s*\d{1,2}\s*(?:a|até|ate|-|–)\s*\d{1,2}\s*\/\s*\d{1,2}(?:\s*\/\s*\d{2,4})?\b/gi, ' ')
    .replace(/\b\d{1,2}\s*\/\s*\d{1,2}\s*\/\s*\d{2,4}\b/g, ' ');
  // Parcela "2/4": n ≤ total. "TOCOU 23/10" (27/10/2026) é data do show, não
  // parcela — 23 de 10 não existe, e a conta da banda sumia da lista do Pix.
  for (const m of semDatas.matchAll(/\b(\d{1,2})\s*\/\s*(\d{1,2})\b/g)) {
    const n = Number(m[1]);
    const total = Number(m[2]);
    if (n >= 1 && total >= 2 && n <= total) return true;
  }
  if (/^receita\b/i.test(fornecedor.trim())) return true;
  return false;
}

/** Conta à mão cuja descrição é o número da nota: "18010", "0008850", "NF 2560 1/2". */
const RE_NUMERO_NOTA = /^\s*(?:nf-?e?\s*(?:n[º°o.]?\s*)?)?0*\d{3,}\b/i;

/**
 * NF-e paga à vista no Pix (17/20) ou dinheiro (01), pela forma do XML.
 * Boleto (15), duplicata (14), mais de uma parcela ou XML não lido = faturada.
 */
function notaAVistaPix(pag: { parcelas?: number; formas?: { tPag?: string }[] } | null, dups: number) {
  if (!pag) return false;
  const t = new Set((pag.formas ?? []).map((f) => String(f.tPag ?? '').padStart(2, '0')));
  if (t.has('14') || t.has('15')) return false;
  if ((pag.parcelas ?? 0) > 1 || dups > 1) return false;
  if (t.has('17') || t.has('20')) return true;
  return t.has('01') && dups === 0;
}

export default async function PedidosPixPage(props: { searchParams: Promise<SP> }) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect('/login');
  await exigirPerm(user.id, 'conta_pagar.read');

  const sp = await props.searchParams;
  // Casas do usuário + E.B. e Lelis no fim, só pro Admin (rescisão de quem é
  // registrado na E.B.: a casa repassa pra E.B. e a E.B. paga a pessoa daqui).
  const filiais = await filiaisDoFinanceiro(user.id);
  const escolhidaX = await escolherFilial(filiais, sp.filialId);

  const hoje = hojeBr();
  const ate = sp.ate && /^\d{4}-\d{2}-\d{2}$/.test(sp.ate) ? sp.ate : diasAtrasBr(-7);
  const verTodas = sp.ver === 'todas';

  const [podeBaixar, podeEditarFornecedor] = await Promise.all([
    podeUsuario(user.id, 'conta_pagar.marcar_pago'),
    podeUsuario(user.id, 'fornecedor.update'),
  ]);

  function href(next: Partial<SP>): string {
    const qs = new URLSearchParams();
    const f = next.filialId ?? escolhidaX?.id;
    if (f) qs.set('filialId', f);
    qs.set('ate', next.ate ?? ate);
    const v = next.ver ?? (verTodas ? 'todas' : '');
    if (v === 'todas') qs.set('ver', 'todas');
    return `/financeiro/pedidos-pix?${qs.toString()}`;
  }

  if (!escolhidaX) {
    return (
      <main className="min-h-screen bg-slate-50">
        <AppHeader userEmail={user.email} />
        <section className="mx-auto max-w-5xl px-4 py-10">
          <p className="text-sm text-slate-500">Nenhuma filial disponível.</p>
        </section>
      </main>
    );
  }
  const escolhida = escolhidaX;

  // 13º pelo arquivo de folha do Inter (dono 30/11/2026: "não faz um arquivo de
  // folha para pagamento"): o mesmo arquivo de /rh/decimo-terceiro, oferecido
  // aqui quando a casa aberta é a empresa que paga (E.B. ou Prainha Turismo).
  // Só leitura; se falhar, a tela segue sem o quadro.
  // Conta do Inter de cada empresa pagadora, pra vir preenchida no arquivo (dono 30/11/2026).
  const contas13: Record<string, string> = { EB: await contaInterDoPagador('EB'), PRAINHA: await contaInterDoPagador('PRAINHA') };
  const empresa13 = (Object.keys(PAGADOR_FOLHA) as EmpresaFolha[]).find((e) => PAGADOR_FOLHA[e].cnpj === escolhida.cnpj);
  const ano13 = Number(hoje.slice(0, 4));
  const lotes13 = empresa13
    ? (
        await Promise.all(
          ([1, 2] as const).map(async (parcela) => ({
            parcela,
            ...(await linhasDecimoTerceiroInter(ano13, parcela, empresa13, filiais.map((f) => f.id)).catch(() => ({ pagar: [], semConta: [] }))),
          })),
        )
      ).filter((l) => l.pagar.length > 0)
    : [];

  // Pix pelo sistema (20/10/2026). Se a tabela falhar, a tela segue sem isso.
  const pagaPix = await podePagarPix(user.id).catch(() => false);
  const temInterPix = !!resolverCredenciaisInterPagamentos(escolhida.id);
  let travadas: string[] = [];
  let situacaoPix: Record<string, string> = {};
  let enviados: PixEnviado[] = [];
  // 22/10/2026: confere sozinho no Inter os Pix em andamento (aprovado no app → baixa).
  if (temInterPix) await conferirPixAbertosNoInter(escolhida.id).catch(() => null);
  try {
    travadas = [...(await contasEmPixAberto(escolhida.id))];
    situacaoPix = await situacaoPixDasContas(escolhida.id).catch(() => ({}));
    type Row = {
      id: string;
      quando: string;
      favorecido: string | null;
      chave: string;
      valor: string;
      status: string;
      status_inter: string | null;
      codigo_solicitacao: string | null;
      erro: string | null;
      quem: string | null;
      baixado: boolean;
      qtd: number;
      rec_nome: string | null;
      rec_doc: string | null;
      forn_doc: string | null;
      fornecedor_id: string | null;
    };
    const rows = (await db.execute(sql`
      SELECT p.id, to_char(p.criado_em AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI') AS quando,
             p.favorecido, p.chave, p.valor::text AS valor, p.status, p.status_inter, p.codigo_solicitacao,
             p.erro, coalesce(u.nome, p.usuario_email) AS quem, (p.baixado_em IS NOT NULL) AS baixado,
             jsonb_array_length(p.conta_ids) AS qtd,
             p.retorno->'transacaoPix'->'recebedor'->>'nome' AS rec_nome,
             p.retorno->'transacaoPix'->'recebedor'->>'cpfCnpj' AS rec_doc,
             fo.cnpj_ou_cpf AS forn_doc, p.fornecedor_id
        FROM pix_pagamento p
        LEFT JOIN usuario u ON u.id = p.usuario_id
        LEFT JOIN fornecedor fo ON fo.id = p.fornecedor_id
       WHERE p.filial_id = ${escolhida.id}::uuid
         AND (p.criado_em > now() - interval '30 days'
              OR (p.baixado_em IS NULL AND p.status NOT IN ('ERRO','CANCELADO')))
       ORDER BY p.criado_em DESC
       LIMIT 50
    `)) as unknown as Row[];
    enviados = rows.map((r) => ({
      id: r.id,
      quando: r.quando,
      favorecido: r.favorecido,
      chave: r.chave,
      valor: Number(r.valor),
      status: r.status,
      statusInter: r.status_inter,
      codigo: r.codigo_solicitacao,
      erro: r.erro,
      quem: r.quem && r.quem.includes('@') ? r.quem.split('@')[0]! : r.quem,
      baixado: r.baixado,
      qtdContas: Number(r.qtd),
      recebedorNome: r.rec_nome,
      recebedorDoc: r.rec_doc,
      recebedorBate: recebedorBate({ recebedorDoc: r.rec_doc, docFornecedor: r.forn_doc }),
      fornecedorId: r.fornecedor_id,
    }));
  } catch (e) {
    console.error('[pedidos-pix] pix enviados', e);
  }
  // Comprovante no WhatsApp de quem recebeu (28/10/2026): último envio + número.
  try {
    const pagos = enviados.filter((p) => p.status === 'PAGO');
    const ultimos = await ultimosEnviosComprovante(pagos.map((p) => p.id));
    await Promise.all(
      pagos.map(async (p) => {
        const dest = await destinatarioDoPix(p.fornecedorId ?? null, p.chave).catch(() => null);
        p.foneDestino = dest?.telefone ?? null;
        p.origemFone = dest ? (ROTULO_ORIGEM[dest.origem] ?? dest.origem) : null;
        const u = ultimos.get(p.id);
        p.comprovante = u
          ? {
              quando: u.criadoEm.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }),
              telefone: u.telefone,
              status: u.status,
              erro: u.erro,
              modo: u.modo,
              auto: u.auto,
            }
          : null;
      }),
    );
  } catch (e) {
    console.error('[pedidos-pix] comprovante whatsapp', e);
  }

  const c = schema.contaPagar;
  const f = schema.fornecedor;
  // Conta do Consumer (28/10/2026, caso Graziella R$ 500/mês no Bar): com o
  // Consumer da casa parado a baixa é aqui (lib/consumer-contas), então entra
  // quando o fornecedor tem chave Pix e a conta não tem cara de boleto.
  const consumerDaCasaParado = await consumerParado(escolhida.id).catch(() => false);
  const linhas = await db
    .select({
      id: c.id,
      venc: sql<string>`${c.dataVencimento}::text`,
      // Data de inclusão (dono 26/11/2026): quando a conta entrou no sistema, em BRT.
      incluida: sql<string | null>`(coalesce(${c.criadoEm}, ${c.dataCadastro}) AT TIME ZONE 'America/Sao_Paulo')::date::text`,
      valor: c.valor,
      descricao: c.descricao,
      origem: c.origem,
      temBoleto: sql<boolean>`(${c.boletoStoragePath} is not null)`,
      jaPago: sql<string>`coalesce((select sum(b.valor) from conta_pagar_baixa b where b.conta_pagar_id = ${c.id}), 0)::text`,
      fornecedorId: c.fornecedorId,
      fornecedorNome: f.nome,
      chavePix: f.chavePix,
      pixFavorecido: f.pixFavorecido,
      documento: f.cnpjOuCpf,
      // Como recebe (23/11/2026): boleto | pix | null — a da conta vale por cima.
      formaForn: f.formaPagamento,
      // Forma informada NA ENTRADA da nota (23/11/2026) vale quando a conta não tem a dela.
      formaConta: sql<string | null>`coalesce(${c.formaPagamento}, (select n.forma_pagamento from nota_compra n where n.id = ${c.notaCompraId}))`,
      // Diferença de pedido pago em partes (26/11/2026): travada até a mercadoria chegar ou o Admin autorizar.
      aguardaMercadoria: sql<boolean>`${sqlAguardaMercadoria(sql`"conta_pagar"`)}`,
      liberadaEm: sql<string | null>`to_char(${c.liberadaEm} AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI')`,
      liberadaMotivo: c.liberadaMotivo,
    })
    .from(c)
    .leftJoin(f, eq(f.id, c.fornecedorId))
    .where(
      and(
        eq(c.filialId, escolhida.id),
        isNull(c.dataPagamento),
        isNull(c.dataDelete),
        isNull(c.borderoId), // borderô: quem paga é a lotérica
        // Rescisão (26/10/2026): origem FOLHA, mas ligada ao termo na ficha → entra.
        or(
          notInArray(c.origem, ORIGENS_FORA),
          sqlEhRescisao(c.id),
          // Folha mensal do sistema (05/11/2026): "Lançar pagamentos da folha" → Pix aqui.
          sqlEhFolhaMensal(c),
          // Folha semanal LIBERADA pra Pix (14/11/2026): só quem tem conta Inter.
          sqlEhFolhaSemanalPix(),
          consumerDaCasaParado ? eq(c.origem, 'CONSUMER') : undefined,
        ),
        // Rescisão entra mesmo vencendo depois do "até" (06/11/2026, Felipe
        // Feitosa vencia 15/11 e não aparecia): o dono paga assim que assina.
        or(lte(c.dataVencimento, ate), sqlEhRescisao(c.id)),
      ),
    )
    // Desempate fixo (12/12/2026): só pelo vencimento, contas do mesmo dia vinham
    // na ordem que o banco quisesse — e a ordem mudava a cada pagamento.
    .orderBy(c.dataVencimento, f.nome, c.id);

  // Pedido ligado, quem lançou e quem conferiu (dono 20/10/2026). Consulta à
  // parte: se falhar, a tela continua igual, só sem essas linhas.
  type Origem = {
    id: string;
    nota_id: string | null;
    nota_numero: number | null;
    nota_origem: string | null;
    lancou_conta: string | null;
    lancou_estoque: string | null;
    conferida_em: string | null;
    conferiu: string | null;
    foto_pedido: string | null;
    fotos_extras: string[] | null;
    foto_boleto: string | null;
    // Forma de pagamento da NF-e (03/11/2026): da nota ligada ou, na conta
    // lançada à mão só com o número ("18010"), da nota da SEFAZ com esse
    // número do mesmo CNPJ.
    nf_real: boolean | null;
    nf_pagamento: { parcelas?: number; formas?: { tPag?: string }[] } | null;
    nf_dups: number | null;
    // Conta à mão só com o número e sem nota achada: o fornecedor (CNPJ, grupo
    // ou as 2 primeiras palavras do nome) já mandou nota com boleto?
    forn_fatura: boolean | null;
  };
  const origens = new Map<string, Origem>();
  if (linhas.length > 0) {
    try {
      const rows = (await db.execute(sql`
        SELECT c.id,
               n.id AS nota_id, n.numero AS nota_numero, n.origem_importacao AS nota_origem,
               coalesce(uc.nome, uc.email) AS lancou_conta,
               (SELECT coalesce(u2.nome, u2.email)
                  FROM movimento_estoque m
                  JOIN nota_compra_item i ON i.id = m.nota_compra_item_id
                  JOIN usuario u2 ON u2.id = m.criado_por
                 WHERE i.nota_compra_id = n.id
                 ORDER BY m.criado_em LIMIT 1) AS lancou_estoque,
               to_char(n.conferida_em AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI') AS conferida_em,
               coalesce(ucf.nome, ucf.email) AS conferiu,
               CASE WHEN n.origem_importacao IN ('PEDIDO_FOTO', 'NFSE_PDF') THEN n.xml_storage_path END AS foto_pedido,
               CASE WHEN n.origem_importacao = 'PEDIDO_FOTO' THEN n.fotos_extras END AS fotos_extras,
               c.boleto_storage_path AS foto_boleto,
               (coalesce(n.origem_importacao, nn.origem_importacao) NOT IN ('PEDIDO_FOTO', 'NFSE_PDF')) AS nf_real,
               coalesce(n.pagamento_xml, nn.pagamento_xml) AS nf_pagamento,
               (SELECT count(*)::int FROM nota_compra_duplicata d2
                 WHERE d2.nota_compra_id = coalesce(n.id, nn.id)) AS nf_dups,
               CASE WHEN n.id IS NULL AND nn.id IS NULL AND c.origem = 'MANUAL' THEN EXISTS (
                 SELECT 1 FROM nota_compra n4
                   JOIN fornecedor f4 ON f4.id = n4.fornecedor_id
                  WHERE n4.filial_id = c.filial_id
                    AND n4.origem_importacao NOT IN ('PEDIDO_FOTO', 'NFSE_PDF')
                    AND (f4.id = c.fornecedor_id
                         OR (fc.cnpj_ou_cpf IS NOT NULL AND left(f4.cnpj_ou_cpf, 8) = left(fc.cnpj_ou_cpf, 8))
                         OR (fc.grupo_economico_id IS NOT NULL AND f4.grupo_economico_id = fc.grupo_economico_id)
                         OR (array_length(regexp_split_to_array(trim(lower(regexp_replace(fc.nome, '[^[:alnum:]]+', ' ', 'g'))), ' '), 1) >= 2
                             AND (regexp_split_to_array(trim(lower(regexp_replace(f4.nome, '[^[:alnum:]]+', ' ', 'g'))), ' '))[1:2]
                               = (regexp_split_to_array(trim(lower(regexp_replace(fc.nome, '[^[:alnum:]]+', ' ', 'g'))), ' '))[1:2]))
                    AND (EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(n4.pagamento_xml->'formas', '[]'::jsonb)) x
                                  WHERE x->>'tPag' IN ('14', '15'))
                         OR (SELECT count(*) FROM nota_compra_duplicata d4 WHERE d4.nota_compra_id = n4.id) >= 2))
               END AS forn_fatura
          FROM conta_pagar c
          LEFT JOIN usuario uc ON uc.id = c.criado_por
          LEFT JOIN fornecedor fc ON fc.id = c.fornecedor_id
          LEFT JOIN nota_compra n ON n.id = coalesce(
                 c.nota_compra_id,
                 (SELECT d.nota_compra_id FROM nota_compra_duplicata d WHERE d.conta_pagar_id = c.id LIMIT 1))
          LEFT JOIN LATERAL (
                 SELECT n3.id, n3.origem_importacao, n3.pagamento_xml
                   FROM nota_compra n3
                   JOIN fornecedor f3 ON f3.id = n3.fornecedor_id
                  WHERE n.id IS NULL
                    AND fc.cnpj_ou_cpf IS NOT NULL
                    AND left(f3.cnpj_ou_cpf, 8) = left(fc.cnpj_ou_cpf, 8)
                    AND n3.numero::text = substring(lower(coalesce(c.descricao, ''))
                          FROM '^[[:space:]]*(?:nf-?e?[[:space:]]*(?:n[º°o.]?[[:space:]]*)?)?0*([0-9]{3,})')
                  ORDER BY n3.data_emissao DESC NULLS LAST
                  LIMIT 1) nn ON true
          LEFT JOIN usuario ucf ON ucf.id = n.conferida_por
         WHERE c.id IN (${sql.join(
           linhas.map((l) => sql`${l.id}::uuid`),
           sql`, `,
         )})
      `)) as unknown as Origem[];
      for (const r of rows) origens.set(r.id, r);
    } catch (e) {
      console.error('[pedidos-pix] origem dos pedidos', e);
    }
  }

  // Rescisões da lista: CPF do funcionário vira a chave quando falta chave.
  const rescisoes = await rescisoesDasContas(linhas.map((l) => l.id)).catch(() => new Map());
  // Folha mensal do sistema (05/11/2026): mesma regra da rescisão.
  for (const [id, fm] of await folhaMensalDasContas(linhas.map((l) => l.id)).catch(() => new Map())) if (!rescisoes.has(id)) rescisoes.set(id, fm);

  // Folha semanal liberada pra Pix (14/11/2026): destino = conta Inter do funcionário.
  const semanais = await folhaSemanalPixDasContas(linhas.map((l) => l.id)).catch(() => new Map<string, Awaited<ReturnType<typeof folhaSemanalPixDasContas>> extends Map<string, infer V> ? V : never>());

  // Folha semanal liberada, funcionário com chave Pix no cadastro (15/11/2026,
  // Antonio da Mar no Pix da esposa): entra como a folha mensal, pela chave.
  const semanaisChave = await folhaSemanalChavePixDasContas(linhas.map((l) => l.id)).catch(() => new Set<string>());
  for (const id of semanaisChave) {
    if (!rescisoes.has(id)) rescisoes.set(id, { contaId: id, cpf: null });
  }

  // Conta à mão de funcionário com conta Inter no cadastro (26/11/2026,
  // adiantamento do Dias da Mar): sem chave Pix, paga na conta Inter dele.
  const manuaisInter = await funcionarioContaInterDasContas(linhas.map((l) => l.id)).catch(() => new Map<string, { contaFmt: string; nome: string }>());
  // Folha mensal e 13º da pessoa (30/11/2026, "todo mês isso"): sem chave Pix, a conta Inter do cadastro é o destino.
  const folhaPessoaInter = await folhaPessoaContaInterDasContas(linhas.map((l) => l.id)).catch(() => new Map<string, { contaFmt: string; nome: string }>());
  // Rescisão de quem já saiu (07/12/2026, Cauã: "na conta Inter"): sem chave Pix, a conta Inter do arquivo de folha.
  const rescisaoInter = await rescisaoContaInterDasContas(linhas.map((l) => l.id)).catch(() => new Map<string, { contaFmt: string; nome: string }>());
  // 13º que vai no arquivo de folha do Inter (dono 30/11/2026, "vai pagar 2 vezes"): sem Pix individual aqui.
  // Se a consulta falhar, trava todas as contas de 13º da tela (melhor sem botão do que pagar em dobro).
  const noArquivo13 = await decimoNoArquivoDasContas(linhas.map((l) => l.id)).catch(
    () => new Set(linhas.filter((l) => /^13º salário/.test(l.descricao ?? '')).map((l) => l.id)),
  );

  // Salário no arquivo de folha do Inter já gerado (dono 07/12/2026, "para não pagar 2 vezes").
  // Consulta falhou = trava os salários da folha do sistema da tela.
  const noArquivoSalario = await salarioNoArquivoDasContas(linhas.map((l) => l.id)).catch(
    () => new Set(linhas.filter((l) => l.origem === 'FOLHA').map((l) => l.id)),
  );

  let escondidas = 0;
  const grupos = new Map<string, GrupoPedidos>();
  for (const l of linhas) {
    const descricao = l.descricao ?? '';
    const nome = l.fornecedorNome ?? '';
    const temChave = !!l.chavePix?.trim();
    const semNota = /pedido sem nota/i.test(descricao);
    // Repasse da guia do contador (02/12/2026, dono: "não aparece"): a conta
    // "Repasse E.B. Serviços — DARF INSS…" carrega o PDF da guia e tem DARF/INSS
    // no nome, mas é Pix da casa pra quem paga a guia inteira — não é boleto.
    const repasseGuia = l.origem === 'MANUAL' && descricao.startsWith('Repasse ') && temChave;
    const boleto = !repasseGuia && pareceBoleto(descricao, nome, l.temBoleto);
    // Borderô da folha (22/10/2026): conta única do intermediário (Sobral) se
    // paga por Pix — aparece mesmo sem chave cadastrada, pra cadastrar e pagar.
    const rescisao = rescisoes.get(l.id);
    const semanal = semanais.get(l.id);
    // Conta do Consumer só dos fornecedores liberados (hoje só a Maria Mistão),
    // com chave Pix, sem cara de boleto e vencida há no
    // máximo 30 dias (nem em "Todas"): as mais velhas do Bar (Pescados 2022,
    // bandas de jun/jul) já foram pagas fora e iam virar Pix em dobro.
    if (l.origem === 'CONSUMER' && !rescisao && (!FORNECEDORES_CONSUMER_NO_PIX.includes(l.fornecedorId ?? '') || !temChave || boleto || l.venc < diasAtrasBr(30))) continue;
    // Dono 03/11/2026: nota faturada (boleto/duplicata) não entra aqui. NF-e
    // só entra se foi paga à vista no Pix (ou dinheiro); "Pedido sem nota" com
    // NF-e da SEFAZ ligada ou com boleto anexado também sai. Conta à mão que é
    // só o número da nota ("18010") é nota: sem forma Pix conhecida, sai.
    const o = origens.get(l.id);
    // nf_real: true = NF-e da SEFAZ/upload; false = foto do pedido ou recibo
    // (conta deles também nasce com origem NFE); null = sem nota achada.
    const soNumero = l.origem === 'MANUAL' && RE_NUMERO_NOTA.test(descricao);
    // Só o número sem nota achada (GUGA, dono 03/11/2026: é Pix) segue o jeito
    // antigo, menos quando o fornecedor fatura com boleto (SET SISTEMAS 18010).
    const ehNota = o
      ? o.nf_real === true || (o.nf_real == null && (l.origem === 'NFE' || (soNumero && o.forn_fatura === true)))
      : l.origem === 'NFE' && !semNota;
    const ehPix =
      !!rescisao ||
      !!semanal ||
      l.origem === 'BORDERO' ||
      (ehNota
        ? !l.temBoleto && notaAVistaPix(o?.nf_pagamento ?? null, o?.nf_dups ?? 0)
        : (semNota && !l.temBoleto) ||
          // Recibo/foto de pedido (05/11/2026, Vidromax da Mar sem chave): é
          // Pix como o "Pedido sem nota" — entra pra cadastrar a chave e pagar.
          // NFS-e em PDF (Preshh) segue de fora.
          ((o?.nota_origem === 'PEDIDO_FOTO' || /^recibo de servi/i.test(descricao)) &&
            !l.temBoleto && !boleto) ||
          (!boleto && (l.origem === 'MANUAL' || temChave)));
    // Forma marcada no fornecedor/conta (23/11/2026, PMP Ocean Food): PIX entra
    // aqui; BOLETO continua na lista, mas como "aguardando boleto" — sem cobrar
    // chave Pix e sem 💸 Pagar.
    const forma = formaEfetiva(l.formaConta, l.formaForn);
    const ehBoletoMarcado = forma === 'boleto';
    // Conta de QR / copia-e-cola (26/11/2026) se paga no Pagar conta (código/QR),
    // não por chave: fica de fora daqui (aparece em "Todas").
    const entra = l.formaConta === 'qr' ? false : ehPix || forma === 'pix';
    if (!entra && !verTodas) {
      escondidas += 1;
      continue;
    }
    const saldo = Number(l.valor) - Number(l.jaPago);
    if (saldo <= 0.005) continue;
    const chave = l.fornecedorId ?? 'sem-fornecedor';
    let g = grupos.get(chave);
    if (!g) {
      g = {
        fornecedorId: l.fornecedorId,
        nome: l.fornecedorNome ?? 'Sem fornecedor',
        documento: l.documento,
        chavePix: l.chavePix,
        pixFavorecido: l.pixFavorecido,
        formaPagamento: formaEfetiva(null, l.formaForn),
        contas: [],
      };
      grupos.set(chave, g);
    }
    if (rescisao?.cpf && !g.chaveCpfRescisao) g.chaveCpfRescisao = rescisao.cpf;
    if (semanal && !g.contaInterFolha) g.contaInterFolha = { destino: destinoContaInter(semanal.contaFmt), nome: semanal.nome, contaIds: [] };
    if (semanal) g.contaInterFolha?.contaIds?.push(l.id);
    // Conta à mão: mostra a conta Inter como destino, sem juntar lançamentos (contaIds vazio).
    const manualInter = manuaisInter.get(l.id) ?? folhaPessoaInter.get(l.id) ?? rescisaoInter.get(l.id);
    if (manualInter && !g.contaInterFolha) g.contaInterFolha = { destino: destinoContaInter(manualInter.contaFmt), nome: manualInter.nome, contaIds: [] };
    g.contas.push({
      id: l.id,
      venc: l.venc,
      incluida: l.incluida,
      descricao: descricao || '—',
      valor: Number(l.valor),
      saldo,
      parcial: Number(l.jaPago) > 0,
      pareceBoleto: !entra || ehBoletoMarcado,
      forma,
      formaConta: formaEfetiva(l.formaConta, null),
      aguardandoBoleto: ehBoletoMarcado && !l.temBoleto,
      aguardaMercadoria: !!l.aguardaMercadoria,
      noArquivoFolha: noArquivo13.has(l.id),
      noArquivoSalario: noArquivoSalario.has(l.id),
      liberada: l.liberadaEm ? { em: l.liberadaEm, motivo: l.liberadaMotivo } : null,
      origem: (() => {
        const o = origens.get(l.id);
        if (!o) return undefined;
        return {
          notaId: o.nota_id,
          notaNumero: o.nota_numero,
          ehPedidoFoto: o.nota_origem === 'PEDIDO_FOTO',
          ehBordero: l.origem === 'BORDERO',
          // Folha do sistema (mensal, semanal ou rescisão) — dono 07/12/2026: aparecia
          // como "lançada à mão" e parecia lançamento de alguém.
          ehFolha: l.origem === 'FOLHA',
          lancouConta: o.lancou_conta,
          lancouEstoque: o.lancou_estoque,
          conferidaEm: o.conferida_em,
          conferiu: o.conferiu,
          // Foto do pedido (tirada ou subida no lançamento) e do boleto anexado
          // na conta, pra conferir antes de pagar (dono 20/10/2026).
          fotos: [
            ...[o.foto_pedido, ...(o.fotos_extras ?? [])].flatMap((p, i) => {
              const url = urlFotoPedido(p);
              return url ? [{ url, rotulo: i === 0 ? (o.nota_origem === 'NFSE_PDF' ? 'nota' : 'pedido') : `pedido ${i + 1}` }] : [];
            }),
            ...(urlFotoPedido(o.foto_boleto) ? [{ url: urlFotoPedido(o.foto_boleto)!, rotulo: 'boleto' }] : []),
          ],
        };
      })(),
    });
  }

  // 26/10/2026: conta que já foi paga por BOLETO no Inter (CRBS 497020: pediu
  // Pix, pagaram o boleto com juros). Mesmo casamento da tela Boletos Inter;
  // a linha ganha "Boleto pago no Inter" com a baixa pronta (data e juros do
  // banco). Falhou o Inter → a tela segue igual, sem a faixa.
  const credBoleto = resolverCredenciaisInterPagamentos(escolhida.id);
  if (credBoleto && grupos.size > 0) {
    try {
      const ini = diasAtrasBr(30);
      const fim = hojeBr();
      const pags = (await buscarPagamentosInter(credBoleto, ini, fim)).filter(
        (p) => !pagamentoCancelado(p) && !pagamentoAgendado(p) && !!p.dataPagamento,
      );
      if (pags.length > 0) {
        const ids = filiais.map((f) => f.id);
        const contasJ = await contasDaJanela(ids, ini, fim);
        const baixadasJ = await contasBaixadasPorBoleto(ids, pags, ini, fim);
        const casadas = casarBoletos(pags, contasJ, escolhida.id, baixadasJ);
        const porConta = new Map<string, (typeof pags)[number]>();
        casadas.forEach((c, i) => {
          if (c) porConta.set(c.id, pags[i]!);
        });
        for (const g of grupos.values()) {
          for (const c of g.contas) {
            const p = porConta.get(c.id);
            if (!p) continue;
            const pago = Number(p.valorPago ?? p.valorNominal ?? 0);
            c.boletoInter = {
              codigo: p.codigoTransacao,
              data: p.dataPagamento!.slice(0, 10),
              hora: /\d{2}:\d{2}/.exec(p.dataInclusao ?? '')?.[0] ?? null,
              valorPago: pago,
              juros: Math.max(0, (centavos(pago) - centavos(c.saldo)) / 100),
              beneficiario: p.nomeBeneficiario ?? null,
            };
          }
        }
      }
    } catch {
      // Inter fora: sem a faixa
    }
  }

  // Mesma dívida em dobro (23/11/2026): gêmeas (boleto × Pix) de cada conta.
  // Falhou → a tela segue igual, sem o aviso (a trava do servidor continua).
  try {
    const todas = [...grupos.values()].flatMap((g) => g.contas.map((x) => x.id));
    const gem = await gemeasDasContas(todas);
    for (const g of grupos.values()) {
      for (const x of g.contas) {
        const arr = gem.get(x.id);
        if (!arr) continue;
        x.gemeas = arr;
        x.jaPagaPorGemea = arr.some((y) => y.vinculo && y.paga);
      }
    }
  } catch (e) {
    console.error('[pedidos-pix] gemeas', e);
  }

  // mais atrasado primeiro
  // Mesmo vencimento: ordem alfabética, sempre a mesma — pagou um, os de baixo
  // só sobem, ninguém troca de lugar (dono 12/12/2026, folha semanal por Pix).
  const lista = [...grupos.values()].sort(
    (a, b) =>
      a.contas[0]!.venc.localeCompare(b.contas[0]!.venc) ||
      a.nome.localeCompare(b.nome, 'pt-BR') ||
      a.contas[0]!.id.localeCompare(b.contas[0]!.id),
  );
  // Folha semanal liberada: "Pagar todos por Pix" (dono 12/12/2026, "cadê o botão
  // que soma e paga tudo de uma vez?"). Um Pix por pessoa, pela mesma rota do
  // botão de cada card, com as mesmas travas. Quem recebe na conta Inter leva os
  // lançamentos juntos; quem recebe por chave, um Pix por lançamento (regra da rota).
  // O botão de cada pessoa continua igual.
  const folhaTodos: PessoaPix[] = [];
  if (pagaPix && temInterPix) {
    const travadasSet = new Set(travadas);
    for (const g of lista) {
      if (!g.fornecedorId) continue;
      const temDestino = !!g.chavePix?.trim() || !!g.contaInterFolha;
      if (!temDestino) continue;
      const cs = g.contas.filter(
        (x) =>
          (semanais.has(x.id) || semanaisChave.has(x.id)) &&
          !travadasSet.has(x.id) &&
          x.forma !== 'boleto' &&
          !x.jaPagaPorGemea &&
          !(x.gemeas ?? []).some((y) => y.paga) &&
          !x.aguardaMercadoria &&
          !x.noArquivoFolha &&
          !x.noArquivoSalario,
      );
      if (cs.length === 0) continue;
      const juntas = cs.length > 1 && cs.every((x) => semanais.has(x.id));
      for (const parte of juntas ? [cs] : cs.map((x) => [x])) {
        folhaTodos.push({
          id: parte[0]!.id,
          filialId: escolhida.id,
          fornecedorId: g.fornecedorId,
          nome: g.nome,
          valor: Math.round(parte.reduce((t, x) => t + x.saldo, 0) * 100) / 100,
          contaIds: parte.map((x) => x.id),
        });
      }
    }
  }
  // Conta já paga pela gêmea vinculada não soma no "a pagar".
  const total = lista.reduce((s, g) => s + g.contas.filter((x) => !x.jaPagaPorGemea).reduce((t, x) => t + x.saldo, 0), 0);
  const vencido = lista.reduce(
    (s, g) => s + g.contas.filter((x) => x.venc <= hoje && !x.jaPagaPorGemea).reduce((t, x) => t + x.saldo, 0),
    0,
  );
  const qtd = lista.reduce((s, g) => s + g.contas.length, 0);
  // Fornecedor que recebe por BOLETO não conta como "sem chave" (23/11/2026).
  const semChave = lista.filter(
    (g) => g.fornecedorId && !g.chavePix?.trim() && !g.contaInterFolha && !g.contas.every((x) => x.forma === 'boleto'),
  ).length;

  return (
    <main className="min-h-screen bg-slate-50">
      <AppHeader userEmail={user.email} />
      <section className="mx-auto max-w-5xl px-4 py-8">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-2xl font-bold text-slate-900">Pedidos a pagar por Pix</h1>
          <div className="flex shrink-0 gap-2">
            <Link
              href={`/financeiro/pix-inter?filialId=${escolhida.id}`}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Pix pagos no Inter
            </Link>
            <Link
              href={`/financeiro?filialId=${escolhida.id}`}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              ← Contas a pagar
            </Link>
          </div>
        </div>
        <p className="mt-1 text-sm text-slate-600">
          Pedidos em aberto por fornecedor, com a chave Pix e o valor pra copiar. Você paga no app
          do Inter e volta aqui pra dar a baixa. Nenhum dinheiro sai por esta tela.
          {pagaPix && (
            <>
              {' '}
              <b className="font-medium text-violet-800">
                Exceção: o botão 💸 Pagar de cada conta manda o Pix daquela conta pelo Inter (um Pix por nota)
                {temInterPix ? '' : ' (esta casa ainda não tem a integração de pagamentos do Inter)'}.
              </b>
            </>
          )}
        </p>

        {filiais.length > 1 && (
          <div className="mt-4 flex flex-wrap items-center gap-2 text-sm">
            <span className="text-slate-500">Casa:</span>
            {filiais.map((fl) => (
              <Link
                key={fl.id}
                href={href({ filialId: fl.id })}
                className={`rounded-md border px-3 py-1 text-xs ${
                  fl.id === escolhida.id
                    ? 'border-slate-900 bg-slate-900 text-white'
                    : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                }`}
              >
                {fl.nome}
              </Link>
            ))}
          </div>
        )}

        {empresa13 && lotes13.length > 0 && (
          <div className="mt-4 rounded-xl border border-orange-200 bg-orange-50 p-4 text-sm">
            <p className="font-medium text-slate-900">13º: pagar pelo arquivo de folha do Inter, num lote só</p>
            <p className="mt-0.5 text-xs text-slate-600">
              Em vez de um Pix por pessoa: o arquivo “Folha de pagamento” do Inter com o 13º em aberto de quem tem conta
              Inter no próprio CPF. Gerar o arquivo não dá baixa em nada — depois que o lote sair no Inter, a baixa é
              aqui embaixo, em “Paguei no Inter”. Quem for no arquivo não paga de novo pelo botão 💸.
            </p>
            <a
              href={`/rh/decimo-terceiro/pagamentos?ano=${ano13}`}
              className="mt-2 inline-block rounded-md border border-orange-300 bg-white px-3 py-1.5 text-xs font-medium text-orange-800 hover:bg-orange-100"
            >
              Ver repasses, envio, confirmação e comprovantes →
            </a>
            {lotes13.map((l) => (
              <div key={l.parcela} className="mt-3 border-t border-orange-200 pt-3">
                <p className="text-xs font-medium text-slate-800">
                  {PAGADOR_FOLHA[empresa13].curto} · {l.parcela}ª parcela — {l.pagar.length} pessoas,{' '}
                  {brl(l.pagar.reduce((t, x) => t + x.valor, 0))}
                </p>
                <form action="/api/rh/decimo-terceiro-inter" method="get" className="mt-1 flex flex-wrap items-end gap-2">
                  <input type="hidden" name="ano" value={ano13} />
                  <input type="hidden" name="parcela" value={l.parcela} />
                  <input type="hidden" name="empresa" value={empresa13} />
                  <label className="text-xs text-slate-600">
                    Data do débito
                    <input type="date" name="data" defaultValue={hoje} min={hoje} className="mt-0.5 block rounded border border-slate-300 px-2 py-1 text-sm" />
                  </label>
                  <label className="text-xs text-slate-600">
                    Conta do Inter da {PAGADOR_FOLHA[empresa13].curto}
                    <input name="conta" required defaultValue={contas13[empresa13] ?? ''} placeholder="00000000-0" className="mt-0.5 block w-36 rounded border border-slate-300 px-2 py-1 text-sm" />
                  </label>
                  <button type="submit" className="rounded-lg border border-orange-300 bg-white px-3 py-1.5 text-sm font-medium text-orange-800 hover:bg-orange-100">
                    Gerar arquivo pra enviar ao Inter
                  </button>
                </form>
                {l.semConta.length > 0 && (
                  <p className="mt-2 text-xs text-slate-600">
                    Fora do arquivo (sem conta Inter): {l.semConta.map((x) => `${x.nome} ${brl(x.valor)}`).join(' · ')}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}

        <form
          action="/financeiro/pedidos-pix"
          method="GET"
          className="mt-4 flex flex-wrap items-end gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm"
        >
          <input type="hidden" name="filialId" value={escolhida.id} />
          {verTodas && <input type="hidden" name="ver" value="todas" />}
          <div>
            <label className="block text-[11px] font-medium uppercase tracking-wide text-slate-500">
              Vencendo até
            </label>
            <input
              type="date"
              name="ate"
              defaultValue={ate}
              className="mt-1 rounded-md border border-slate-300 px-2 py-1.5 font-mono text-sm"
            />
          </div>
          <button className="rounded-md bg-slate-900 px-3 py-1.5 text-sm font-medium text-white">
            Ver
          </button>
          <div className="ml-auto flex gap-1 text-xs">
            <Link
              href={href({ ver: '' })}
              className={`rounded-md border px-3 py-1.5 ${
                !verTodas ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-300 bg-white text-slate-700'
              }`}
            >
              Só pedidos
            </Link>
            <Link
              href={href({ ver: 'todas' })}
              className={`rounded-md border px-3 py-1.5 ${
                verTodas ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-300 bg-white text-slate-700'
              }`}
            >
              Todas (com boletos e NF-e)
            </Link>
          </div>
        </form>

        <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Resumo rotulo="Em aberto" valor={brl(total)} sub={`${qtd} conta(s)`} />
          <Resumo rotulo="Vencido até hoje" valor={brl(vencido)} destaque={vencido > 0} />
          <Resumo rotulo="Fornecedores" valor={String(lista.length)} />
          <Resumo
            rotulo="Sem chave Pix"
            valor={String(semChave)}
            sub={semChave > 0 ? 'cadastre no card' : undefined}
            destaque={semChave > 0}
          />
        </div>
        {pagaPix && temInterPix && <SaldoInterFaixa filialId={escolhida.id} />}
        {folhaTodos.length > 1 && (
          <PagarTodosPix
            empresa={escolhida.nome}
            pessoas={folhaTodos}
            lote13={false}
            titulo="Folha semanal por Pix"
            nota="Um Pix por pessoa, na chave autorizada ou na conta Inter do cadastro, com comprovante e baixa de cada um. Só entra a folha semanal liberada; as outras contas da tela seguem no botão de cada card."
          />
        )}
        {!verTodas && escondidas > 0 && (
          <p className="mt-2 text-xs text-slate-500">
            {escondidas} conta(s) de boleto, guia ou nota faturada ficaram de fora —{' '}
            <Link href={href({ ver: 'todas' })} className="underline">
              ver todas
            </Link>
            .
          </p>
        )}

        <div className="mt-6 space-y-4">
          {lista.length === 0 ? (
            <p className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">
              Nenhum pedido em aberto vencendo até {ate.split('-').reverse().join('/')}.
            </p>
          ) : (
            lista.map((g) => (
              <GrupoPix
                key={g.fornecedorId ?? 'sem-fornecedor'}
                grupo={g}
                hoje={hoje}
                podeBaixar={podeBaixar}
                podeEditarFornecedor={podeEditarFornecedor}
                filialId={escolhida.id}
                podePagarPix={pagaPix}
                temInterPix={temInterPix}
                contasTravadas={travadas}
                situacaoPix={situacaoPix}
              />
            ))
          )}
        </div>

        <PixEnviados itens={enviados} podeMexer={pagaPix} />
      </section>
    </main>
  );
}

function Resumo({
  rotulo,
  valor,
  sub,
  destaque,
}: {
  rotulo: string;
  valor: string;
  sub?: string;
  destaque?: boolean;
}) {
  return (
    <div
      className={`rounded-xl border p-3 shadow-sm ${
        destaque ? 'border-amber-300 bg-amber-50' : 'border-slate-200 bg-white'
      }`}
    >
      <div className="text-[11px] font-medium uppercase tracking-wide text-slate-500">{rotulo}</div>
      <div className="mt-0.5 text-lg font-bold text-slate-900">{valor}</div>
      {sub && <div className="text-[11px] text-slate-500">{sub}</div>}
    </div>
  );
}
