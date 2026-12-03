// Inscrição individual em evento POR ADESÃO (link público do evento).
//
// POST { cpf, telefone, nome?, site } — identifica a pessoa pelo CPF (nosso
//       cadastro → SPC), grava a inscrição COM o CPF e gera o Pix do valor por
//       pessoa. Mesmo CPF de novo: devolve o Pix que já existe (ou "já pago").
// GET  ?i=<token da inscrição> — polling do Pix; pagou = validado no evento.
//
// ⚠️ ROTA PÚBLICA COM SPC ATRÁS: só devolve o PRIMEIRO nome, tem teto de
// consulta paga por casa/hora e teto de inscrições por IP.

import { NextResponse } from 'next/server';
import { db, schema } from '@concilia/db';
import { and, eq, gte, sql } from 'drizzle-orm';
import { validarCpf } from '@/lib/nfce/documento';
import { hashCpf, spcConfigurado } from '@/lib/spc';
import { identificarPorCpf, primeiroNome } from '@/lib/identificar-cpf';
import { normalizarTelefone } from '@/lib/fidelidade/codigo';
import { createPixPayment, queryPayment } from '@/lib/pagamento-online';
import { hojeBr } from '@/lib/datas';
import {
  avisarResponsavel,
  conferirInscricao,
  marcarInscricaoPaga,
  novoTokenAdesao,
  valorAdesao,
} from '@/lib/orcamento-adesao';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Consultas PAGAS ao SPC que uma casa dispara por este link em 1 hora. */
const TETO_SPC_HORA = 40;
/** Inscrições novas do mesmo IP por hora, no mesmo evento (grupo no mesmo wi-fi passa). */
const TETO_IP_HORA = 30;
/** QR mais velho que isso é trocado por um novo (depois de conferir que não foi pago). */
const PIX_VALE_MIN = 45;

const erro = (msg: string, status = 400) => NextResponse.json({ error: msg }, { status });

function ajeitarNome(bruto: unknown): string {
  let nome = String(bruto ?? '').trim().replace(/\s+/g, ' ').slice(0, 120);
  if (nome === nome.toLowerCase() || nome === nome.toUpperCase()) {
    nome = nome
      .toLowerCase()
      .split(' ')
      .map((p, i) => (i > 0 && /^(da|de|do|das|dos|e)$/.test(p) ? p : p.charAt(0).toUpperCase() + p.slice(1)))
      .join(' ');
  }
  return nome;
}

async function carregarEvento(token: string) {
  if (!token || token.length < 20) return null;
  const [o] = await db
    .select()
    .from(schema.orcamentoEvento)
    .where(eq(schema.orcamentoEvento.adesaoToken, token))
    .limit(1);
  return o && o.adesao ? o : null;
}

export async function POST(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const o = await carregarEvento(token);
  if (!o) return erro('evento não encontrado', 404);

  const b = (await req.json().catch(() => null)) as
    | { cpf?: string; telefone?: string; nome?: string; site?: string; aceite?: boolean }
    | null;
  if (!b) return erro('dados inválidos');
  if (typeof b.site === 'string' && b.site.trim()) return erro('não foi possível concluir');

  const cpf = String(b.cpf ?? '').replace(/\D/g, '');
  if (!validarCpf(cpf)) return erro('CPF inválido — confere os números.');
  const telefone = normalizarTelefone(b.telefone);
  if (!telefone || !/^\d{2}9\d{8}$/.test(telefone)) {
    return erro('Informe o celular com DDD (WhatsApp).');
  }

  const valor = valorAdesao(o);
  if (valor == null) return erro('este evento ainda não tem valor por pessoa definido', 409);

  let [insc] = await db
    .select()
    .from(schema.orcamentoInscricao)
    .where(and(eq(schema.orcamentoInscricao.orcamentoId, o.id), eq(schema.orcamentoInscricao.cpf, cpf)))
    .limit(1);

  if (insc?.status === 'pago') {
    return NextResponse.json({ status: 'pago', primeiroNome: primeiroNome(insc.nome), inscricao: insc.token });
  }

  // Aceite do cardápio e das condições vem antes do Pix (dono, 03/12/2026).
  // Quem já pagou segue passando direto, como acima.
  if (b.aceite !== true && !insc?.aceiteEm) {
    return erro('Marque que leu e aceita o cardápio e as condições do evento.');
  }

  if (!insc || insc.status !== 'inscrito') {
    // Gente nova: confere se o evento ainda aceita.
    if (o.adesaoEncerrada || String(o.dataEvento).slice(0, 10) < hojeBr()) {
      return erro('As inscrições deste evento estão encerradas.', 409);
    }
    if (o.adesaoLimite != null) {
      const [{ n }] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.orcamentoInscricao)
        .where(and(eq(schema.orcamentoInscricao.orcamentoId, o.id), eq(schema.orcamentoInscricao.status, 'pago')));
      if (n >= o.adesaoLimite) return erro('As vagas deste evento estão esgotadas.', 409);
    }
  }

  if (!insc) {
    const ip = (req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || 'sem-ip';
    const [{ n: doIp }] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.orcamentoInscricao)
      .where(and(
        eq(schema.orcamentoInscricao.orcamentoId, o.id),
        eq(schema.orcamentoInscricao.ip, ip),
        gte(schema.orcamentoInscricao.criadoEm, sql`now() - interval '1 hour'`),
      ));
    if (doIp >= TETO_IP_HORA) return erro('Muitas inscrições seguidas. Tenta de novo daqui a pouco.', 429);

    // Quem é: nosso cadastro → cache → SPC (pago, com teto). O que vier do SPC
    // vira cadastro de cliente nas casas (regra 7) dentro do identificarPorCpf.
    let permitirSpc = spcConfigurado();
    if (permitirSpc) {
      const [jaTem] = await db
        .select({ cpfHash: schema.spcConsulta.cpfHash })
        .from(schema.spcConsulta)
        .where(eq(schema.spcConsulta.cpfHash, hashCpf(cpf)))
        .limit(1);
      if (!jaTem) {
        const [{ n }] = await db
          .select({ n: sql<number>`count(*)::int` })
          .from(schema.spcConsulta)
          .where(and(
            eq(schema.spcConsulta.filialId, o.filialId),
            gte(schema.spcConsulta.consultadoEm, sql`now() - interval '1 hour'`),
          ));
        if (n >= TETO_SPC_HORA) permitirSpc = false;
      }
    }
    let nome = '';
    let nomeFonte = 'digitado';
    try {
      const r = await identificarPorCpf(cpf, o.filialId, { permitirSpc });
      nome = ajeitarNome(r.dados.nome);
      if (nome.length >= 3) nomeFonte = r.fonte === 'spc' || r.fonte === 'spc-cache' ? 'spc' : 'cadastro';
    } catch (e) {
      console.error('[adesao] identificar', (e as Error)?.message);
    }
    if (nome.length < 3) {
      nome = ajeitarNome(b.nome);
      nomeFonte = 'digitado';
      if (nome.length < 5 || !nome.includes(' ')) {
        return NextResponse.json({
          precisaNome: true,
          error: 'Não encontramos seu nome pelo CPF. Informe seu nome completo.',
        });
      }
    }

    await db
      .insert(schema.orcamentoInscricao)
      .values({
        orcamentoId: o.id,
        filialId: o.filialId,
        cpf,
        nome,
        telefone,
        valor: valor.toFixed(2),
        token: novoTokenAdesao(),
        nomeFonte,
        ip,
        aceiteEm: sql`now()`,
      })
      .onConflictDoNothing();
    [insc] = await db
      .select()
      .from(schema.orcamentoInscricao)
      .where(and(eq(schema.orcamentoInscricao.orcamentoId, o.id), eq(schema.orcamentoInscricao.cpf, cpf)))
      .limit(1);
    if (!insc) return erro('não consegui registrar a inscrição — tenta de novo', 500);
    await avisarResponsavel(o.id, 'inscreveu', insc.nome);
  } else if (insc.telefone !== telefone || insc.status !== 'inscrito') {
    // Voltou com outro celular, ou tinha sido estornado e quer entrar de novo.
    await db
      .update(schema.orcamentoInscricao)
      .set({ telefone, status: 'inscrito', pagoEm: null, atualizadoEm: sql`now()` })
      .where(eq(schema.orcamentoInscricao.id, insc.id));
    if (insc.status !== 'inscrito') {
      insc = { ...insc, status: 'inscrito', pagamentoId: null, pagamentoQrcode: null };
    }
  }

  if (!insc.aceiteEm) {
    // Inscrito de antes do aceite existir (ou corrida no insert): registra agora.
    await db
      .update(schema.orcamentoInscricao)
      .set({ aceiteEm: sql`now()` })
      .where(eq(schema.orcamentoInscricao.id, insc.id));
  }

  const nomeCurto = primeiroNome(insc.nome);

  // Já tem Pix: confere no provedor antes de qualquer coisa (QR antigo pode ter sido pago).
  if (insc.pagamentoId && insc.pagamentoQrcode) {
    let st = 'pendente';
    try {
      st = (await queryPayment(insc.pagamentoId, insc.filialId)).status;
    } catch {
      st = 'pendente';
    }
    if (st === 'pago') {
      await marcarInscricaoPaga(insc.id);
      return NextResponse.json({ status: 'pago', primeiroNome: nomeCurto, inscricao: insc.token });
    }
    const idadeMin = insc.pagamentoGeradoEm ? (Date.now() - insc.pagamentoGeradoEm.getTime()) / 60000 : 9999;
    if (st === 'pendente' && idadeMin < PIX_VALE_MIN) {
      return NextResponse.json({
        status: 'aguardando',
        primeiroNome: nomeCurto,
        inscricao: insc.token,
        qrCodeString: insc.pagamentoQrcode,
        qrCodeImg: insc.pagamentoQrcodeImg,
        valor: Number(insc.valor),
      });
    }
  }

  try {
    const pix = await createPixPayment({
      orderId: `ADE-${o.numero}-${Math.floor(Math.random() * 1000000)}`,
      amount: Math.round(valor * 100),
      customerName: insc.nome,
      customerCpf: cpf,
      filialId: o.filialId,
    });
    await db
      .update(schema.orcamentoInscricao)
      .set({
        valor: valor.toFixed(2),
        pagamentoId: pix.paymentId,
        pagamentoQrcode: pix.qrCodeString,
        pagamentoQrcodeImg: pix.qrCodeBase64,
        pagamentoGeradoEm: sql`now()`,
        atualizadoEm: sql`now()`,
      })
      .where(eq(schema.orcamentoInscricao.id, insc.id));
    return NextResponse.json({
      status: 'aguardando',
      primeiroNome: nomeCurto,
      inscricao: insc.token,
      qrCodeString: pix.qrCodeString,
      qrCodeImg: pix.qrCodeBase64,
      valor,
    });
  } catch (e) {
    console.error('[adesao] erro criando Pix:', (e as Error).message);
    return erro('Sua inscrição foi registrada, mas não consegui gerar o Pix agora — tenta de novo em instantes.', 502);
  }
}

export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const o = await carregarEvento(token);
  if (!o) return erro('evento não encontrado', 404);
  const i = new URL(req.url).searchParams.get('i') ?? '';
  if (i.length < 20) return erro('inscrição não encontrada', 404);
  const [insc] = await db
    .select()
    .from(schema.orcamentoInscricao)
    .where(and(eq(schema.orcamentoInscricao.orcamentoId, o.id), eq(schema.orcamentoInscricao.token, i)))
    .limit(1);
  if (!insc) return erro('inscrição não encontrada', 404);
  const status = await conferirInscricao(insc);
  return NextResponse.json({ status: status === 'pago' ? 'pago' : status === 'inscrito' ? 'aguardando' : status });
}
