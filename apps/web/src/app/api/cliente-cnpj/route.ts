// CNPJ na identificação da mesa (Caixa/garçom do vendas-local).
//
// GET ?c=<cnpj>&f=<filial>&e=<expira>&s=<assinatura>
//
// Dono 09/12/2026, mesa 100 da Prainha Mar: digitou o CNPJ da CDL no
// "identificar" e veio "não achei" — a CDL só estava cadastrada na Prainha Bar.
// Regra 8 do CLAUDE.md: documento informado é CONSULTADO — nosso cadastro
// primeiro (cliente de QUALQUER casa do grupo), não tendo, a Receita.
//
// CNPJ é dado público de empresa: trafega aberto (o CPF segue só por hash no
// /api/cliente-documento). Autorização = mesma assinatura HMAC do /pagar-mesa.

import { NextResponse } from 'next/server';
import { db } from '@concilia/db';
import { sql } from 'drizzle-orm';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { validarCnpj } from '@/lib/nfce/documento';
import { buscarCnpjReceita } from '@/lib/receita-cnpj';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function confere(partes: string[], sig: string): boolean {
  const seg = process.env.PAGAR_MESA_SECRET;
  if (!seg || seg.length < 16) return false;
  const esperada = createHmac('sha256', seg).update(partes.join('|')).digest('hex');
  const a = Buffer.from(esperada, 'utf8');
  const b = Buffer.from(String(sig || ''), 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function GET(request: Request) {
  const sp = new URL(request.url).searchParams;
  const c = (sp.get('c') || '').replace(/\D/g, '');
  const f = sp.get('f') || '';
  const e = Number(sp.get('e'));
  const s = sp.get('s') || '';
  if (!/^[0-9a-f-]{36}$/i.test(f) || !Number.isFinite(e) || e * 1000 < Date.now() || !confere([f, c, String(e)], s)) {
    return NextResponse.json({ error: 'assinatura inválida ou expirada' }, { status: 403 });
  }
  if (!validarCnpj(c)) return NextResponse.json({ ok: false, erro: 'CNPJ inválido' });

  // 1º) cliente de qualquer casa do grupo (mesma organização da loja que pergunta)
  const rows = (await db.execute(sql`
    SELECT c.nome, NULLIF(regexp_replace(COALESCE(NULLIF(c.celular,''), c.telefone, ''), '\D', '', 'g'), '') AS tel,
           NULLIF(c.email, '') AS email, fc.nome AS casa
      FROM cliente c
      JOIN filial fc ON fc.id = c.filial_id
      JOIN filial fl ON fl.id = ${f}::uuid AND fl.organizacao_id = fc.organizacao_id
     WHERE regexp_replace(COALESCE(c.cpf_ou_cnpj, ''), '\D', '', 'g') = ${c}
       AND COALESCE(c.nome, '') <> ''
     ORDER BY (c.filial_id = ${f}::uuid) DESC, length(c.nome) DESC
     LIMIT 1
  `)) as unknown as Array<{ nome: string; tel: string | null; email: string | null; casa: string }>;
  if (rows[0]) {
    return NextResponse.json({ ok: true, achou: true, nome: rows[0].nome.trim(), telefone: rows[0].tel,
      email: rows[0].email, fonte: `cadastro · ${rows[0].casa}` });
  }

  // 2º) Receita
  const r = await buscarCnpjReceita(c);
  if (r) {
    return NextResponse.json({ ok: true, achou: true, nome: r.razaoSocial, telefone: null, email: null,
      fonte: `Receita${r.situacao ? ` · ${r.situacao}` : ''}` });
  }
  return NextResponse.json({ ok: true, achou: false });
}
