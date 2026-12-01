// POST /api/rh/decimo-terceiro-pagamentos/lote
// O que aconteceu com o arquivo de folha do 13º (dono 30/11/2026: "evitar
// pagamentos errados"). Só registra; não fala com o banco e não dá baixa.
//   enviado    → o dono subiu o arquivo no Inter: ninguém dele recebe Pix.
//   descartar  → não subiu (ou cancelou lá): as pessoas voltam pro Pix.
//   ja_enviei / nao_enviei → resposta sobre o arquivo gerado ANTES do registro.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { and, eq, inArray } from 'drizzle-orm';
import { db, schema } from '@concilia/db';
import { exigirPermApi } from '@/lib/exigir-perm';
import { filiaisDoFinanceiro } from '@/lib/eb/acesso-financeiro';
import { relatorioPagamentoDecimo } from '@/lib/rh/decimo-terceiro-pagamentos';
import { arquivoSemResposta, contasEmPix, loteAtivo, travarPagamentos } from '@/lib/rh/pagamento-decimo-travas';

export const dynamic = 'force-dynamic';

const Body = z.object({
  ano: z.number().int().min(2026),
  parcela: z.union([z.literal(1), z.literal(2)]),
  empresa: z.enum(['EB', 'PRAINHA']),
  acao: z.enum(['enviado', 'descartar', 'ja_enviei', 'nao_enviei']),
  loteId: z.string().uuid().optional(),
});

export async function POST(req: Request) {
  const { user, error } = await exigirPermApi('conta_pagar.marcar_pago');
  if (error) return error;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'pedido inválido' }, { status: 400 });
  const { ano, parcela, empresa, acao, loteId } = parsed.data;

  const filiais = await filiaisDoFinanceiro(user.id);
  const r = await relatorioPagamentoDecimo(ano, parcela, filiais.map((f) => f.id));
  const e = r.empresas.find((x) => x.empresaFolha === empresa);
  if (!e) return NextResponse.json({ error: 'sem acesso à empresa que paga, ou sem 13º lançado nela' }, { status: 403 });
  const quem = user.email ?? user.id;

  // O extrato já mostra o débito do arquivo: descartar liberaria pagar de novo.
  if ((acao === 'descartar' || acao === 'nao_enviei') && e.debitosFolha.some((d) => d.pareceLote)) {
    return NextResponse.json(
      { error: 'O débito deste arquivo já está no extrato: ele saiu. Valide o lote em vez de descartar.' },
      { status: 409 },
    );
  }

  const falha = await db.transaction(async (tx): Promise<string | null> => {
    await travarPagamentos(e.filialId, tx);

    if (acao === 'ja_enviei' || acao === 'nao_enviei') {
      const geradoEm = await arquivoSemResposta(empresa, ano, parcela, tx);
      if (!geradoEm) return 'Isso já foi respondido. Atualize a tela.';
      // Vai no registro quem estava no arquivo: em aberto hoje ou pago depois que ele foi gerado.
      const itens =
        acao === 'ja_enviei'
          ? e.pessoas
              .filter((p) => p.caminho === 'arquivo' && (!p.pagoEm || p.pagoEm >= geradoEm))
              .map((p) => ({ contaId: p.id, nome: p.favorecido, valor: p.valor }))
          : [];
      if (acao === 'ja_enviei' && (await contasEmPix(e.filialId, itens.map((i) => i.contaId), tx)).size) {
        return 'Alguém deste arquivo tem Pix esperando o banco. Espere a resposta do Pix antes.';
      }
      await tx.insert(schema.folhaArquivoLote).values({
        filialId: e.filialId,
        empresa,
        ano,
        parcela,
        itens,
        total: itens.reduce((t, i) => t + i.valor, 0).toFixed(2),
        status: acao === 'ja_enviei' ? 'ENVIADO' : 'DESCARTADO',
        observacao: `Arquivo gerado em ${geradoEm}, antes do registro. ${acao === 'ja_enviei' ? 'Enviado ao Inter' : 'Não enviado'}, segundo ${quem}.`,
        usuarioId: user.id,
        usuarioEmail: user.email ?? null,
        atualizadoPor: quem,
      });
      return null;
    }

    const ativo = await loteAtivo(e.filialId, ano, parcela, tx);
    if (!ativo || ativo.id !== loteId) return 'Este arquivo mudou. Atualize a tela.';
    await tx
      .update(schema.folhaArquivoLote)
      .set({ status: acao === 'enviado' ? 'ENVIADO' : 'DESCARTADO', atualizadoEm: new Date(), atualizadoPor: quem })
      .where(and(eq(schema.folhaArquivoLote.id, ativo.id), inArray(schema.folhaArquivoLote.status, ['GERADO', 'ENVIADO'])));
    return null;
  });
  if (falha) return NextResponse.json({ error: falha }, { status: 409 });
  return NextResponse.json({ ok: true });
}
