// POST /api/financeiro/pedidos-pix/pagar — manda o Pix pelo Inter e, se o
// banco processar na hora, dá a baixa na conta. Pedido do dono (20/10/2026).
// UM Pix POR CONTA (nota/pedido): o dono quer saber o que pagou o quê, então
// nada de juntar valores num Pix só.
//
// Segurança:
//  - quem manda dinheiro: podePagarPix (Admin ou conta_pagar.pagar_pix);
//  - valor e chave saem do servidor (saldo das contas + cadastro do
//    fornecedor); o valor digitado na confirmação tem que bater;
//  - a linha nasce ENVIANDO antes de chamar o banco, com trava por casa, e a
//    conta que já está num Pix sem desfecho é recusada (nada de pagar 2x);
//  - resposta perdida (rede/timeout/5xx) fica ENVIANDO: conferir no Inter;
//  - SALDO (pedido do dono 22/10/2026): dentro da mesma trava, antes de criar
//    a linha, lê o saldo de agora no Inter menos os Pix do sistema sem
//    desfecho. Faltou saldo → não manda (409). Não deu pra ler o saldo → não
//    manda (503). Só depois disso o Pix vai pro banco.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db, schema } from '@concilia/db';
import { sql } from 'drizzle-orm';
import { exigirPermApi } from '@/lib/exigir-perm';
import { ebLiberadaNoFinanceiro } from '@/lib/eb/acesso-financeiro';
import { consultarPagamentoPixInter, incluirPagamentoPixInter, incluirPagamentoPixInterConta, InterPixRecusado, InterSaldoErro, motivoRecusaInter, resolverCredenciaisInterPagamentos } from '@/lib/inter';
import { conferirChavePix, recebedorBate } from '@/lib/pix-titular';
import { rescisoesDasContas } from '@/lib/rh/rescisao-pix';
import { folhaMensalDasContas } from '@/lib/rh/folha-mensal-pix';
import { decimoNoArquivoDasContas } from '@/lib/rh/decimo-terceiro-arquivo-inter';
import { travaDecimo } from '@/lib/rh/pagamento-decimo-travas';
import { travaSalario } from '@/lib/rh/folha-salario-arquivo';
import { relatorioPagamentoDecimo } from '@/lib/rh/decimo-terceiro-pagamentos';
import { destinoContaInter, folhaPessoaContaInterDasContas, folhaSemanalChavePixDasContas, folhaSemanalPixDasContas, funcionarioContaInterDasContas, rescisaoContaInterDasContas } from '@/lib/rh/folha-semanal-pix';
import { consumerParado, FORNECEDORES_CONSUMER_NO_PIX } from '@/lib/consumer-contas';
import { formaEfetiva, travaMesmaDivida } from '@/lib/conta-mesma-divida';
import { travaAguardaMercadoria } from '@/lib/conta-aguarda-mercadoria';
import { baixarContasDoPix, lerSaldoParaPix, podePagarPix, sincronizarPixAbertos, type SaldoParaPix } from '@/lib/pix-pagamento';

export const dynamic = 'force-dynamic';
// 90: saldo (até ~12 s) + envio do Pix (até 45 s) + banco.
export const maxDuration = 90;

const ORIGENS_FORA = ['CONSUMER', 'FOLHA', 'TRANSFERENCIA', 'ENCONTRO_CONTAS'];

const Body = z.object({
  filialId: z.string().uuid(),
  fornecedorId: z.string().uuid(),
  // Um Pix por conta. Exceção (dono 14/11/2026, "junte as contas diária + gratificação"):
  // os lançamentos da MESMA pessoa na folha semanal liberada saem num Pix só.
  contaIds: z.array(z.string().uuid()).min(1).max(12),
  valorConfirmado: z.number().positive(),
  // 13º "Pagar todos por Pix" (dono 30/11/2026: "pagar EB por pix em bloco direto sem arquivo"):
  // o dono escolheu o Pix no lugar do arquivo de folha. Só libera a recusa do arquivo; o resto vale igual.
  lote13: z.boolean().optional(),
});

const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

export async function POST(req: Request) {
  const { user, error } = await exigirPermApi('conta_pagar.marcar_pago');
  if (error) return error;
  if (!(await podePagarPix(user.id))) {
    return NextResponse.json({ error: 'Só o Admin pode mandar Pix pelo sistema.' }, { status: 403 });
  }
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'dados inválidos' }, { status: 400 });
  const { filialId, fornecedorId, valorConfirmado } = parsed.data;
  const contaIds = [...new Set(parsed.data.contaIds)];

  const [acesso] = await db
    .select({ id: schema.usuarioFilial.filialId })
    .from(schema.usuarioFilial)
    .where(and(eq(schema.usuarioFilial.usuarioId, user.id), eq(schema.usuarioFilial.filialId, filialId)))
    .limit(1);
  if (!acesso && !(await ebLiberadaNoFinanceiro(user.id, filialId))) return NextResponse.json({ error: 'sem acesso à casa' }, { status: 403 });

  const cred = resolverCredenciaisInterPagamentos(filialId);
  if (!cred) {
    return NextResponse.json({ error: 'Esta casa não tem a integração de pagamentos do Inter configurada.' }, { status: 400 });
  }

  const [forn] = await db
    .select({
      nome: schema.fornecedor.nome,
      chave: schema.fornecedor.chavePix,
      favorecido: schema.fornecedor.pixFavorecido,
      doc: schema.fornecedor.cnpjOuCpf,
      forma: schema.fornecedor.formaPagamento,
    })
    .from(schema.fornecedor)
    .where(eq(schema.fornecedor.id, fornecedorId))
    .limit(1);
  if (!forn) return NextResponse.json({ error: 'Fornecedor não encontrado.' }, { status: 400 });
  // Rescisão (26/10/2026): conta ligada ao termo na ficha do funcionário. Sem
  // chave no cadastro, o Pix sai pelo CPF do próprio funcionário.
  const rescisoes = await rescisoesDasContas(contaIds);
  // Folha mensal do sistema (05/11/2026): entra como a rescisão — CPF do funcionário no salário direto, repasse sem CPF.
  for (const [id, fm] of await folhaMensalDasContas(contaIds)) if (!rescisoes.has(id)) rescisoes.set(id, fm);
  // Folha semanal liberada pra Pix (14/11/2026): passa como a folha mensal e,
  // sem chave no cadastro, o destino é a CONTA Inter do funcionário (não o CPF).
  const semanais = await folhaSemanalPixDasContas(contaIds);
  for (const id of semanais.keys()) if (!rescisoes.has(id)) rescisoes.set(id, { contaId: id, cpf: null });
  // Folha semanal liberada, funcionário com chave Pix no cadastro (15/11/2026): passa pela chave.
  for (const id of await folhaSemanalChavePixDasContas(contaIds)) if (!rescisoes.has(id)) rescisoes.set(id, { contaId: id, cpf: null });
  if (contaIds.length > 1 && !contaIds.every((id) => semanais.has(id))) {
    return NextResponse.json({ error: 'Um Pix por conta. Só os lançamentos da mesma pessoa na folha semanal saem juntos.' }, { status: 400 });
  }
  // 13º de quem vai no arquivo de folha do Inter (dono 30/11/2026: "paga lá e paga aí. Vai pagar 2 vezes"):
  // um caminho só por pessoa — quem está no arquivo não recebe Pix individual por aqui.
  if (!parsed.data.lote13 && (await decimoNoArquivoDasContas(contaIds)).size > 0) {
    return NextResponse.json(
      { error: 'Este 13º vai no arquivo de folha do Inter (13º → Pagamentos). O Pix NÃO foi enviado, pra não pagar duas vezes.' },
      { status: 409 },
    );
  }
  // Um caminho por pessoa (dono 30/11/2026: "evitar pagamentos errados"): arquivo gerado/enviado, em mãos
  // e casa sem repasse não levam Pix — vale também no "Pagar todos". Conferido de novo dentro da trava.
  const trava13 = await travaDecimo(contaIds);
  if (trava13) return NextResponse.json({ error: `${trava13} O Pix NÃO foi enviado.`, trava13: true }, { status: 409 });
  // Salário que está no arquivo de folha do Inter (dono 07/12/2026, "para não pagar 2 vezes").
  const travaSal = await travaSalario(contaIds);
  if (travaSal) return NextResponse.json({ error: `${travaSal} O Pix NÃO foi enviado, pra não pagar duas vezes.` }, { status: 409 });
  if (parsed.data.lote13) {
    // O débito do arquivo já apareceu no extrato? Então quem vai no arquivo já recebeu.
    const refs = await db
      .select({ ref: schema.contaPagar.codigoReferencia })
      .from(schema.contaPagar)
      .where(inArray(schema.contaPagar.id, contaIds));
    const m = /^d13e?:(\d+):([12]):/.exec(refs[0]?.ref ?? '');
    const rel = m ? await relatorioPagamentoDecimo(Number(m[1]), m[2] === '2' ? 2 : 1, [filialId]) : null;
    if (rel?.empresas.some((e) => e.pessoas.some((p) => contaIds.includes(p.id) && p.estado === 'debito_saiu'))) {
      return NextResponse.json(
        { error: 'O débito do arquivo de folha já está no extrato. Confira em 13º → Pagamentos. O Pix NÃO foi enviado.', trava13: true },
        { status: 409 },
      );
    }
  }
  const cpfRescisao = contaIds.map((id) => rescisoes.get(id)?.cpf).find(Boolean) ?? null;
  // Dono 10/11/2026 (permanente): Pix SÓ na chave autorizada no cadastro. O CPF do
  // funcionário NÃO vira chave sozinho (pode cair numa conta que a pessoa não usa).
  // Conta à mão de funcionário com conta Inter no cadastro (26/11/2026,
  // adiantamento do Dias): mesmo destino da folha semanal, um Pix por conta.
  const manuaisInter = await funcionarioContaInterDasContas(contaIds);
  // Folha mensal e 13º da pessoa (30/11/2026): sem chave Pix, vale a conta Inter do cadastro, como na conta à mão.
  const folhaPessoaInter = await folhaPessoaContaInterDasContas(contaIds);
  // Rescisão de quem já saiu (07/12/2026): sem chave Pix, a conta Inter do arquivo de folha.
  const rescisaoInter = await rescisaoContaInterDasContas(contaIds);
  const contaInter = !forn.chave?.trim() ? (semanais.get(contaIds[0]!) ?? manuaisInter.get(contaIds[0]!) ?? folhaPessoaInter.get(contaIds[0]!) ?? rescisaoInter.get(contaIds[0]!) ?? null) : null;
  const chave = forn.chave?.trim() || (contaInter ? destinoContaInter(contaInter.contaFmt) : null);
  if (!chave) return NextResponse.json({ error: 'Sem chave Pix autorizada no cadastro. Cadastre a chave que a pessoa informou; o sistema não usa o CPF como chave por conta própria.' }, { status: 400 });
  // Documento pra conferir a chave: o do cadastro; na rescisão sem documento, o CPF do funcionário.
  const docConferir = forn.doc?.trim() || cpfRescisao;
  // Anti-fraude (pedido do dono 22/10/2026): chave CPF/CNPJ de OUTRA pessoa ou
  // empresa, sem "quem recebe" declarado no cadastro, não recebe Pix.
  const conf = contaInter ? null : conferirChavePix({ chave, docFornecedor: docConferir, favorecido: forn.favorecido });
  if (conf?.nivel === 'diverge') {
    return NextResponse.json(
      {
        error:
          conf.tipo === 'DESCONHECIDA'
            ? `${conf.msg} O Pix NÃO foi enviado. Corrija a chave no cadastro do fornecedor.`
            : `${conf.msg} O Pix NÃO foi enviado. Corrija a chave no cadastro do fornecedor, ou preencha "quem recebe" se o Pix cai mesmo nessa pessoa.`,
      },
      { status: 409 },
    );
  }

  const c = schema.contaPagar;
  const contas = await db
    .select({
      id: c.id,
      valor: c.valor,
      origem: c.origem,
      descricao: c.descricao,
      venc: sql<string>`to_char(${c.dataVencimento}, 'DD/MM')`,
      fornecedorId: c.fornecedorId,
      // conta > nota (informada na entrada, 23/11/2026) > fornecedor
      formaConta: sql<string | null>`coalesce(${c.formaPagamento}, (select n.forma_pagamento from nota_compra n where n.id = ${c.notaCompraId}))`,
      // Pix confirmado na entrada da nota: a chave que quem deu entrada viu.
      pixChaveNota: sql<string | null>`(select n.pix_chave_confirmada from nota_compra n where n.id = ${c.notaCompraId} and n.forma_pagamento = 'pix')`,
      // "conta_pagar"."id" escrito à mão: nesta consulta de uma tabela só o drizzle
      // renderiza ${c.id} como "id" solto, que dentro da subconsulta vira b.id →
      // soma 0 e a conta com pagamento parcial era recusada ("o valor em aberto é
      // o cheio"). Pedido Lelis nº 6 da Tabuará, 27/11/2026.
      jaPago: sql<string>`coalesce((select sum(b.valor) from conta_pagar_baixa b where b.conta_pagar_id = "conta_pagar"."id"), 0)::text`,
    })
    .from(c)
    .where(and(inArray(c.id, contaIds), eq(c.filialId, filialId), isNull(c.dataPagamento), isNull(c.dataDelete), isNull(c.borderoId)));
  if (contas.length !== contaIds.length) {
    return NextResponse.json({ error: 'Alguma conta já foi paga, excluída, está num borderô da folha ou não é desta casa. Recarregue a tela.' }, { status: 409 });
  }
  // Conta do Consumer entra quando o Consumer da casa parou (28/10/2026): a
  // baixa dela é aqui, como na rota de baixas (lib/consumer-contas).
  const consumerLiberado =
    FORNECEDORES_CONSUMER_NO_PIX.includes(fornecedorId) &&
    contas.some((x) => x.origem === 'CONSUMER') &&
    (await consumerParado(filialId).catch(() => false));
  const foraDaqui = (o: string | null) => ORIGENS_FORA.includes(o ?? '') && !(o === 'CONSUMER' && consumerLiberado);
  if (contas.some((x) => x.fornecedorId !== fornecedorId || (foraDaqui(x.origem) && !rescisoes.has(x.id)))) {
    return NextResponse.json({ error: 'Conta de outro fornecedor ou que não se paga por aqui.' }, { status: 400 });
  }
  const itens = contas.map((x) => ({ id: x.id, valor: Math.round((Number(x.valor) - Number(x.jaPago)) * 100) / 100 }));
  if (itens.some((i) => i.valor <= 0)) {
    return NextResponse.json({ error: 'Conta sem saldo em aberto. Recarregue a tela.' }, { status: 409 });
  }
  const total = Math.round(itens.reduce((s, i) => s + i.valor, 0) * 100) / 100;
  if (Math.abs(total - valorConfirmado) > 0.005) {
    return NextResponse.json(
      { error: `O valor em aberto é ${brl(total)}, não ${brl(valorConfirmado)}. Recarregue a tela.` },
      { status: 409 },
    );
  }

  // Forma de pagamento (23/11/2026): fornecedor (ou conta) que recebe por
  // BOLETO não leva Pix — a dívida sai pelo boleto. Troca a forma na tela se
  // essa conta for mesmo Pix.
  if (contas.some((x) => formaEfetiva(x.formaConta, forn.forma) === 'boleto')) {
    return NextResponse.json(
      { error: 'Esta conta é paga por BOLETO (cadastro do fornecedor ou da conta). O Pix NÃO foi enviado. Se for mesmo Pix, troque a forma na tela.' },
      { status: 409 },
    );
  }
  // Conta de QR / copia-e-cola (26/11/2026): o destino é o código, não a chave.
  if (contas.some((x) => x.formaConta === 'qr')) {
    return NextResponse.json(
      { error: 'Esta conta é paga pelo QR / Pix copia-e-cola, em Pagar conta (código/QR). O Pix NÃO foi enviado.' },
      { status: 409 },
    );
  }
  // Chave confirmada NA ENTRADA da nota (23/11/2026): se o cadastro trocou a
  // chave depois, não manda — confirma de novo na nota.
  const chaveTrocada = contas.find((x) => x.pixChaveNota && x.pixChaveNota.trim() !== chave);
  if (chaveTrocada) {
    return NextResponse.json(
      {
        error: `A chave Pix do cadastro mudou depois da entrada da nota (confirmada: ${chaveTrocada.pixChaveNota}). O Pix NÃO foi enviado. Confirme a chave de novo na entrada da nota.`,
      },
      { status: 409 },
    );
  }
  // Mesma dívida (23/11/2026): gêmea já paga (boleto, baixa, borderô) → não manda.
  const dobro = await travaMesmaDivida(contaIds);
  if (dobro) return NextResponse.json({ error: `${dobro.msg} O Pix NÃO foi enviado.`, mesmaDivida: dobro.tipo }, { status: 409 });
  // Diferença de pedido pago em partes (26/11/2026): só depois que a mercadoria chegar ou com autorização.
  const aguarda = await travaAguardaMercadoria(contaIds);
  if (aguarda) return NextResponse.json({ error: `${aguarda.msg} O Pix NÃO foi enviado.`, aguardaMercadoria: true }, { status: 409 });

  // Trava por casa + confere conta presa + confere saldo + cria a linha
  // ENVIANDO, tudo junto. O saldo fica dentro da trava: dois Pix da mesma casa
  // ao mesmo tempo não passam os dois no mesmo saldo (o primeiro já entra no
  // comprometido do segundo).
  // Pix anteriores já resolvidos no Inter (aprovados no app) saem do
  // comprometido antes da conta do saldo (27/10/2026). Fora da trava: a baixa
  // é uma vez só (baixado_em) e não briga com outro pedido.
  await sincronizarPixAbertos(filialId, cred).catch(() => null);

  const conta0 = contas[0]!;
  const descricao = (contas.length > 1
    ? `${forn.nome} - folha semanal, ${contas.length} lançamentos juntos (venc ${conta0.venc})`
    : `${forn.nome} - ${conta0.descricao ?? 'pedido'} (venc ${conta0.venc})`
  ).slice(0, 140);
  const resultado = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'pix_pagamento:' + filialId}))`);
    const presas = (await tx.execute(sql`
      SELECT p.id FROM pix_pagamento p, jsonb_array_elements(p.conta_ids) e
       WHERE p.filial_id = ${filialId}::uuid
         AND (p.status IN ('ENVIANDO','APROVACAO','AGENDADO') OR (p.status = 'PAGO' AND p.baixado_em IS NULL))
         AND e->>'id' IN (${sql.join(contaIds.map((id) => sql`${id}`), sql`, `)})
       LIMIT 1
    `)) as unknown as unknown[];
    if (presas.length > 0) return { tipo: 'presa' as const };
    const trava = await travaDecimo(contaIds, tx);
    if (trava) return { tipo: 'trava13' as const, msg: trava };
    const travaSalTx = await travaSalario(contaIds, tx);
    if (travaSalTx) return { tipo: 'trava13' as const, msg: travaSalTx };

    let saldo: SaldoParaPix;
    try {
      saldo = await lerSaldoParaPix(filialId, cred, tx);
    } catch (e) {
      return { tipo: 'saldo_erro' as const, erro: e };
    }
    console.info('[pix-pagar] saldo', { filialId, total, ...saldo });
    if (Math.round(saldo.livre * 100) < Math.round(total * 100)) {
      return { tipo: 'sem_saldo' as const, saldo };
    }

    const [linha] = await tx
      .insert(schema.pixPagamento)
      .values({
        filialId,
        fornecedorId,
        favorecido: forn.favorecido ?? forn.nome,
        contaIds: itens,
        chave,
        valor: total.toFixed(2),
        descricao,
        status: 'ENVIANDO',
        usuarioId: user.id,
        usuarioEmail: user.email ?? null,
      })
      .returning({ id: schema.pixPagamento.id });
    return { tipo: 'criado' as const, linha: linha! };
  });
  if (resultado.tipo === 'presa') {
    return NextResponse.json(
      { error: 'Uma dessas contas já está num Pix enviado pelo sistema. Confira a lista "Pix enviados pelo sistema".' },
      { status: 409 },
    );
  }
  if (resultado.tipo === 'trava13') {
    return NextResponse.json({ error: `${resultado.msg} O Pix NÃO foi enviado.`, trava13: true }, { status: 409 });
  }
  if (resultado.tipo === 'saldo_erro') {
    const e = resultado.erro;
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[pix-pagar] saldo não lido — Pix NÃO enviado', { filialId, total, msg });
    const st = e instanceof InterSaldoErro ? e.status : 0;
    const semEscopo = st === 401 || st === 403 || /scope|escopo|invalid_client|unauthorized/i.test(msg);
    return NextResponse.json(
      {
        saldoErro: true,
        error: semEscopo
          ? 'Não deu pra conferir o saldo: a integração de pagamentos desta casa no Inter não tem a permissão "Consultar extrato e saldo". O Pix NÃO foi enviado — nenhum dinheiro saiu.'
          : `Não deu pra conferir o saldo da conta no Inter, então o Pix NÃO foi enviado — nenhum dinheiro saiu. Tente de novo em instantes. (${msg.slice(0, 200)})`,
      },
      { status: 503 },
    );
  }
  if (resultado.tipo === 'sem_saldo') {
    const s = resultado.saldo;
    const falta = Math.round((total - s.livre) * 100) / 100;
    const pendentes =
      s.qtdComprometidos > 0
        ? ` Já tem ${brl(s.comprometido)} em ${s.qtdComprometidos} Pix do sistema sem desfecho (esperando aprovação, agendado ou sem resposta do banco), então o livre é ${brl(s.livre)}. Se algum já saiu, clique em "Conferir no Inter" na lista "Pix enviados pelo sistema".`
        : '';
    return NextResponse.json(
      {
        semSaldo: true,
        saldo: s,
        valor: total,
        falta,
        error: `Sem saldo no Inter pra este Pix — ele NÃO foi enviado, nenhum dinheiro saiu. Saldo disponível agora: ${brl(s.disponivel)}.${pendentes} Este Pix: ${brl(total)}. Falta ${brl(falta)}.`,
      },
      { status: 409 },
    );
  }
  const criado = resultado.linha;

  const atualizar = (campos: Partial<typeof schema.pixPagamento.$inferInsert>) =>
    db
      .update(schema.pixPagamento)
      .set({ ...campos, atualizadoEm: new Date() })
      .where(eq(schema.pixPagamento.id, criado.id));

  let resp;
  try {
    resp = contaInter
      ? await incluirPagamentoPixInterConta(cred, {
          valor: total,
          nome: contaInter.nome,
          cpfCnpj: contaInter.cpf,
          conta: contaInter.conta,
          descricao,
          idempotencia: criado.id,
        })
      : await incluirPagamentoPixInter(cred, { valor: total, chave, descricao, idempotencia: criado.id });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (e instanceof InterPixRecusado) {
      await atualizar({ status: 'ERRO', erro: msg.slice(0, 1000), retorno: (e.detalhe ?? null) as object | null });
      const semEscopo = e.status === 401 || e.status === 403 || /scope|escopo|invalid_client|unauthorized/i.test(msg);
      const motivo = motivoRecusaInter(e);
      return NextResponse.json(
        {
          error: semEscopo
            ? 'O Inter não deixou: a integração de pagamentos desta casa não tem a permissão "Pagamento Pix" (escrita e leitura). Ligue no Internet Banking do Inter → Integrações. Nenhum dinheiro saiu.'
            : motivo.foraDoAr
              ? `O banco de quem recebe está fora do ar agora — não é problema do Inter nem do sistema. Nenhum dinheiro saiu. Tente de novo daqui a alguns minutos. (${motivo.texto})`
              : `O Inter recusou o Pix. Nenhum dinheiro saiu. ${motivo.texto}`,
        },
        { status: 400 },
      );
    }
    await atualizar({ erro: msg.slice(0, 1000) });
    return NextResponse.json(
      {
        pendente: true,
        error:
          'O Inter não respondeu. O Pix PODE ter saído: confira no app do Inter antes de tentar de novo. As contas ficam travadas até você conferir na lista "Pix enviados pelo sistema".',
      },
      { status: 202 },
    );
  }

  const tipo = String(resp.tipoRetorno ?? '').toUpperCase();
  await atualizar({
    statusInter: tipo || null,
    codigoSolicitacao: resp.codigoSolicitacao ?? null,
    endToEndId: resp.endToEndId ?? null,
    retorno: resp as object,
    status: tipo === 'APROVACAO' ? 'APROVACAO' : tipo === 'AGENDADO' ? 'AGENDADO' : 'ENVIANDO',
  });

  if (tipo === 'PROCESSADO') {
    const { baixadas } = await baixarContasDoPix(criado.id, resp.dataPagamento ?? null);
    // Anti-fraude (22/10/2026): quem RECEBEU de fato. O Inter só diz na
    // consulta (CPF/CNPJ + nome). Fica no retorno pra lista "Pix enviados".
    // Melhor esforço: sem resposta em 8 s, segue sem a conferência.
    let aviso = '';
    if (resp.codigoSolicitacao) {
      try {
        const consulta = await Promise.race([
          consultarPagamentoPixInter(cred, resp.codigoSolicitacao),
          new Promise<null>((r) => setTimeout(() => r(null), 8_000)),
        ]);
        const rec = consulta?.transacaoPix?.recebedor;
        if (consulta?.transacaoPix) {
          await atualizar({ retorno: { ...(resp as object), transacaoPix: consulta.transacaoPix } as object });
        }
        if (rec && recebedorBate({ recebedorDoc: rec.cpfCnpj, docFornecedor: docConferir }) === false) {
          aviso = ` ⚠ ATENÇÃO: quem recebeu foi ${rec.nome ?? '?'} (${rec.cpfCnpj ?? '?'}), que NÃO é o CPF/CNPJ do fornecedor.`;
          console.warn('[pix-pagar] recebedor diferente do fornecedor', { pix: criado.id, fornecedorId });
        }
      } catch (e) {
        console.warn('[pix-pagar] consulta do recebedor falhou', e instanceof Error ? e.message : e);
      }
    }
    return NextResponse.json({
      ok: true,
      status: 'PAGO',
      mensagem: `Pix de ${brl(total)} enviado pra ${forn.favorecido ?? forn.nome}. Baixa feita em ${baixadas} conta(s).${aviso}`,
    });
  }
  if (tipo === 'APROVACAO') {
    return NextResponse.json({
      ok: true,
      status: 'APROVACAO',
      mensagem: `Pix de ${brl(total)} criado no Inter e esperando APROVAÇÃO no app do Inter. Depois de aprovar, clique em "Conferir no Inter" pra dar a baixa.`,
    });
  }
  if (tipo === 'AGENDADO') {
    return NextResponse.json({
      ok: true,
      status: 'AGENDADO',
      mensagem: `Pix de ${brl(total)} agendado no Inter. A baixa sai quando você conferir depois do pagamento.`,
    });
  }
  return NextResponse.json({
    ok: true,
    status: 'ENVIANDO',
    mensagem: `O Inter recebeu o Pix (retorno "${tipo || 'sem tipo'}"). Clique em "Conferir no Inter" pra confirmar e dar a baixa.`,
  });
}
