// Pix do link de pagamento (/cobranca/<token>) — só links com aceita_pix
// (os do fiado, 09/12/2026). Público: o cliente abre pelo WhatsApp.
// POST — gera o QR na operadora da casa (idempotente: já tem, devolve o mesmo).
// GET  — polling: confere na operadora e, pago, marca o link e dá baixa no
//        fiado. O cron pix-sistema-conferir faz o mesmo de 5 em 5 min, pra
//        quem pagou e fechou a página.

import { NextResponse } from 'next/server';
import { db, schema } from '@concilia/db';
import { and, eq, isNull } from 'drizzle-orm';
import { createPixPayment } from '@/lib/pagamento-online';
import { situacaoLinkPagamento } from '@/lib/link-pagamento';
import { confirmarPixDoLink } from '@/lib/link-pagamento-fiado';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

function limpar(token: string): string {
  return decodeURIComponent(token).replace(/^\{\{\d+\}\}/, '').trim();
}

async function carregar(bruto: string) {
  const token = limpar(bruto);
  if (!token || token.length < 16) return null;
  const [l] = await db.select().from(schema.linkPagamento).where(eq(schema.linkPagamento.token, token)).limit(1);
  return l ?? null;
}

export async function POST(_req: Request, ctx: { params: Promise<{ token: string }> }) {
  const l = await carregar((await ctx.params).token);
  if (!l || !l.aceitaPix) return NextResponse.json({ error: 'link inválido' }, { status: 404 });
  const situacao = situacaoLinkPagamento(l);
  if (situacao === 'pago') return NextResponse.json({ status: 'pago' });
  if (situacao !== 'aberto')
    return NextResponse.json({ error: 'Este link não está mais disponível. Peça um novo à casa.' }, { status: 409 });
  if (l.pixPaymentId && l.pixQrcode)
    return NextResponse.json({ status: 'aguardando', qrCodeString: l.pixQrcode, qrCodeImg: l.pixQrcodeImg });

  const amount = Math.round(Number(l.valor) * 100);
  try {
    const pix = await createPixPayment({
      orderId: `LP${l.numero}-PIX`,
      amount,
      customerName: (l.clienteNome || 'Cliente').slice(0, 100),
      filialId: l.filialId,
    });
    // Duas abas ao mesmo tempo: só a primeira grava; a outra devolve a gravada.
    const [gravado] = await db
      .update(schema.linkPagamento)
      .set({ pixPaymentId: pix.paymentId, pixQrcode: pix.qrCodeString, pixQrcodeImg: pix.qrCodeBase64 })
      .where(and(eq(schema.linkPagamento.id, l.id), isNull(schema.linkPagamento.pixPaymentId)))
      .returning();
    const fim = gravado ?? (await carregar(l.token));
    return NextResponse.json({ status: 'aguardando', qrCodeString: fim?.pixQrcode, qrCodeImg: fim?.pixQrcodeImg });
  } catch (e) {
    console.error('Link de pagamento', l.numero, '— erro gerando Pix:', (e as Error).message);
    return NextResponse.json({ error: 'Não consegui gerar o Pix agora — tente de novo em instantes.' }, { status: 502 });
  }
}

export async function GET(_req: Request, ctx: { params: Promise<{ token: string }> }) {
  const l = await carregar((await ctx.params).token);
  if (!l || !l.aceitaPix) return NextResponse.json({ error: 'link inválido' }, { status: 404 });
  if (situacaoLinkPagamento(l) === 'pago') return NextResponse.json({ status: 'pago' });
  if (!l.pixPaymentId) return NextResponse.json({ status: 'sem_pix' });
  try {
    if (await confirmarPixDoLink(l.id)) return NextResponse.json({ status: 'pago' });
  } catch (e) {
    console.error('Link de pagamento', l.numero, '— erro consultando Pix:', (e as Error).message);
  }
  return NextResponse.json({ status: 'aguardando', qrCodeString: l.pixQrcode, qrCodeImg: l.pixQrcodeImg });
}
