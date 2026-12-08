// Comprovante do Pix pago pelo sistema → WhatsApp de quem recebeu
// (pedido do dono 28/10/2026).
//
// Quando o Pix vira PAGO (baixarContasDoPix, uma vez só), monta um PDF com os
// dados que o próprio Inter devolve e manda pelo número de WhatsApp da casa
// que pagou:
//   · conversa aberta nas últimas 24 h → documento livre;
//   · fora da janela → template UTILIDADE `WHATSAPP_COMPROVANTE_TEMPLATE`
//     (cabeçalho DOCUMENTO; corpo {{1}} recebedor (nome do Inter), {{2}} casa, {{3}} valor,
//     {{4}} data);
//   · sem template configurado → fica SEM_TEMPLATE e a tela oferece o wa.me
//     com o texto + link do PDF.
// O número vem, nesta ordem: fornecedor.fone_whatsapp → telefone do
// funcionário ligado ao fornecedor → vendedor principal → fone_principal
// (só se for celular). A lista "não enviar mais" é respeitada.
// Cada tentativa vira uma linha em pix_comprovante_envio.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { db, schema } from '@concilia/db';
import { desc, eq, sql } from 'drizzle-orm';
import { consultarPagamentoPixInter, resolverCredenciaisInterPagamentos, type InterPixConsulta } from '@/lib/inter';
import { celular11, rotuloMotivoFora, telefonesForaDosEnvios } from '@/lib/whatsapp-nao-enviar';
import { estadoModeloComprovante, type EstadoModeloComprovante } from '@/lib/pix-comprovante-modelo';
import { relacoesDoPix, resumoBorderos, textoBordero } from '@/lib/bordero-relacao';
import { nomeArquivoBordero } from '@/lib/bordero-pdf';

const VALIDADE_LINK_MS = 60 * 24 * 3600 * 1000; // 60 dias

// Regra do dono (28/10/2026): "faz um comprovante com as informações corretas,
// o que não pode é enviar uma informação que não existe". O Inter não tem
// endpoint de comprovante, então o PDF é montado aqui — mas CADA campo sai da
// consulta ao vivo GET /banking/v2/pix/{codigoSolicitacao}. Nada do nosso
// cadastro (nome, chave, descrição, casa) entra como dado do comprovante, e o
// que o Inter não devolve (nome/CPF do pagador, banco do recebedor) fica fora.
// Só gera com o Pix efetivado no Inter (status PAGO/PIX_PAGO ou PIX_PAGO no
// histórico); pendente ou consulta falhou → não envia e a tela mostra o motivo.

function versao(): string {
  return process.env.WHATSAPP_API_VERSION || 'v21.0';
}
function token(): string {
  return process.env.WHATSAPP_TOKEN || process.env.WHATSAPP_META || '';
}
export function baseUrlApp(): string {
  const v = (process.env.NEXT_PUBLIC_APP_URL || '').trim().replace(/\\n/g, '').replace(/\/+$/, '');
  return /^https:\/\//.test(v) ? v : 'https://app.prainhabar.com';
}

// ── Link público assinado do PDF ───────────────────────────────────────────

function assinar(corpo: string): string {
  return createHmac('sha256', `pix-comprovante:${process.env.CREDENCIAL_SECRET ?? ''}`).update(corpo).digest('base64url');
}

export function linkComprovantePdf(pixId: string): string {
  const x = String(Date.now() + VALIDADE_LINK_MS);
  return `${baseUrlApp()}/api/financeiro/pedidos-pix/comprovante?id=${pixId}&x=${x}&s=${assinar(`${pixId}.${x}`)}`;
}

export function conferirLinkComprovante(id: string, x: string, s: string): boolean {
  if (!id || !x || !s) return false;
  const esperado = Buffer.from(assinar(`${id}.${x}`));
  const veio = Buffer.from(s);
  if (esperado.length !== veio.length || !timingSafeEqual(esperado, veio)) return false;
  return Number(x) > Date.now();
}

// Pix de BORDERÔ pro intermediário (lotérica) — dono, 13/11/2026: "já envia o
// comprovante e o borderô automaticamente". O mesmo endereço, com `b=1`,
// devolve o comprovante na 1ª página e a relação (nome, CPF, conta e valor de
// cada pessoa) nas seguintes. Assinatura própria (".b"): o link do comprovante
// puro não abre a relação, e o da relação não vira o outro trocando a URL.
export function linkComprovanteComBordero(pixId: string): string {
  const x = String(Date.now() + VALIDADE_LINK_MS);
  return `${baseUrlApp()}/api/financeiro/pedidos-pix/comprovante?id=${pixId}&x=${x}&b=1&s=${assinar(`${pixId}.${x}.b`)}`;
}

export function conferirLinkComprovanteComBordero(id: string, x: string, s: string): boolean {
  if (!id || !x || !s) return false;
  const esperado = Buffer.from(assinar(`${id}.${x}.b`));
  const veio = Buffer.from(s);
  if (esperado.length !== veio.length || !timingSafeEqual(esperado, veio)) return false;
  return Number(x) > Date.now();
}

// ── Dados do comprovante (só o que o Inter respondeu) ─────────────────────

export type DadosComprovantePix = {
  pixId: string;
  filialId: string;
  /** Nome da casa: só remetente da mensagem, nunca campo do comprovante. */
  casa: string;
  /** Nome do recebedor como o Inter devolveu (null se não veio). */
  recebedor: string | null;
  valor: number;
  dataHora: string | null; // dd/mm/aaaa hh:mm:ss (BRT)
  dataCurta: string; // dd/mm/aaaa (BRT)
  endToEnd: string | null;
  /** Linhas do PDF, na ordem: só campos que vieram do Inter. */
  campos: Array<[string, string]>;
  /** Campos pedidos que o Inter não devolveu (ficam fora do PDF). */
  ausentes: string[];
};

export type ResultadoDadosComprovante = { ok: true; dados: DadosComprovantePix } | { ok: false; motivo: string };

const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

/** ISO do Inter (UTC, "Z") → horário de Brasília. */
function dataBrt(iso: string | null | undefined): { longa: string; curta: string } | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const partes = Object.fromEntries(
    new Intl.DateTimeFormat('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  ) as Record<string, string>;
  const curta = `${partes.day}/${partes.month}/${partes.year}`;
  return { curta, longa: `${curta} ${partes.hour}:${partes.minute}:${partes.second}` };
}

/** CPF/CNPJ como veio: se veio mascarado (com *), mostra mascarado. */
function docComoVeio(d: string): string {
  if (/[^\d]/.test(d.replace(/[.\-/]/g, ''))) return d; // tem máscara/asterisco → intocado
  const s = d.replace(/\D/g, '');
  if (s.length === 11) return `${s.slice(0, 3)}.${s.slice(3, 6)}.${s.slice(6, 9)}-${s.slice(9)}`;
  if (s.length === 14) return `${s.slice(0, 2)}.${s.slice(2, 5)}.${s.slice(5, 8)}/${s.slice(8, 12)}-${s.slice(12)}`;
  return d;
}

const STATUS_EFETIVADO = ['PAGO', 'PIX_PAGO'];

function texto(v: unknown): string | null {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s : null;
}

/**
 * Consulta o Pix no Inter AGORA e monta o comprovante só com a resposta.
 * Nunca lança: falha vira { ok:false, motivo }.
 */
export async function dadosComprovantePix(pixId: string): Promise<ResultadoDadosComprovante> {
  const [p] = await db
    .select({ id: schema.pixPagamento.id, filialId: schema.pixPagamento.filialId, codigo: schema.pixPagamento.codigoSolicitacao })
    .from(schema.pixPagamento)
    .where(eq(schema.pixPagamento.id, pixId))
    .limit(1);
  if (!p) return { ok: false, motivo: 'Pix não encontrado.' };
  if (!p.codigo) return { ok: false, motivo: 'Pix sem código de solicitação do Inter — não dá pra consultar o banco.' };
  const cred = resolverCredenciaisInterPagamentos(p.filialId);
  if (!cred) return { ok: false, motivo: 'Casa sem credencial de pagamentos do Inter — não dá pra consultar o banco.' };
  let resp: InterPixConsulta;
  try {
    resp = await consultarPagamentoPixInter(cred, p.codigo);
  } catch (e) {
    return { ok: false, motivo: `Consulta ao Inter falhou: ${e instanceof Error ? e.message : String(e)}`.slice(0, 400) };
  }
  const t = resp.transacaoPix ?? {};
  const hist = (Array.isArray(resp.historico) ? resp.historico : []) as Array<{ status?: string; dataHoraEvento?: string }>;
  const evPago = hist.find((h) => String(h?.status ?? '').toUpperCase() === 'PIX_PAGO');
  const status = texto(t.status)?.toUpperCase() ?? null;
  if (!(status && STATUS_EFETIVADO.includes(status)) && !evPago) {
    return {
      ok: false,
      motivo: `O Inter ainda não deu o Pix como efetivado (status ${status ?? 'não informado'}). Comprovante não gerado.`,
    };
  }
  const valorNum = t.valor != null && t.valor !== '' ? Number(t.valor) : NaN;
  if (!Number.isFinite(valorNum)) return { ok: false, motivo: 'O Inter não devolveu o valor do Pix. Comprovante não gerado.' };

  const [f] = await db.select({ nome: schema.filial.nome }).from(schema.filial).where(eq(schema.filial.id, p.filialId)).limit(1);
  const quando = dataBrt(texto(t.dataHoraMovimento) ?? texto(evPago?.dataHoraEvento));
  const recNome = texto(t.recebedor?.nome);
  const recDoc = texto(t.recebedor?.cpfCnpj);
  const e2e = texto(t.endToEnd);
  const chave = texto(t.chave);
  const codigo = texto(t.codigoSolicitacao);
  const conta = texto((t as Record<string, unknown>).contaCorrente);
  const instRec = texto((t.recebedor as Record<string, unknown> | undefined)?.instituicaoFinanceira)
    ?? texto((t.recebedor as Record<string, unknown> | undefined)?.banco);

  const campos: Array<[string, string]> = [];
  const ausentes: string[] = [];
  const add = (rotulo: string, v: string | null) => (v ? campos.push([rotulo, v]) : ausentes.push(rotulo));
  add('Data/hora (Brasília)', quando?.longa ?? null);
  add('Status no Inter', status ?? (evPago ? 'PIX_PAGO' : null));
  add('Recebedor', recNome);
  add('CPF/CNPJ do recebedor', recDoc ? docComoVeio(recDoc) : null);
  add('Instituição do recebedor', instRec);
  add('Chave Pix', chave);
  add('Conta pagadora (Inter)', conta);
  add('Código da solicitação', codigo);
  // Nome e CPF/CNPJ do pagador: a consulta do Inter não devolve.
  ausentes.push('Nome do pagador', 'CPF/CNPJ do pagador');

  return {
    ok: true,
    dados: {
      pixId,
      filialId: p.filialId,
      casa: f?.nome ?? 'Prainha',
      recebedor: recNome,
      valor: valorNum,
      dataHora: quando?.longa ?? null,
      dataCurta: quando?.curta ?? '',
      endToEnd: e2e,
      campos,
      ausentes: e2e ? ausentes : [...ausentes, 'E2E'],
    },
  };
}

// ── PDF mínimo (Helvetica, WinAnsi) — sem biblioteca ───────────────────────

function pdfTexto(s: string): string {
  // WinAnsi ≈ latin1 pra acentos do português; fora disso vira '?'
  // travessão = 0x97 e meia-risca = 0x96 no WinAnsi
  const limpo = s.replace(/—/g, '\x97').replace(/–/g, '\x96').replace(/[^\x20-\x7e\x96\x97\xa0-\xff]/g, '?');
  return limpo.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function quebrar(s: string, max: number): string[] {
  const out: string[] = [];
  let resto = s;
  while (resto.length > max) {
    let i = resto.lastIndexOf(' ', max);
    if (i < max * 0.5) i = max;
    out.push(resto.slice(0, i).trimEnd());
    resto = resto.slice(i).trimStart();
  }
  out.push(resto);
  return out;
}

export function pdfComprovantePix(d: DadosComprovantePix): Buffer {
  const ops: string[] = [];
  const txt = (x: number, y: number, tam: number, negrito: boolean, s: string) =>
    ops.push(`BT /${negrito ? 'F2' : 'F1'} ${tam} Tf ${x} ${y} Td (${pdfTexto(s)}) Tj ET`);
  let y = 790;
  txt(50, y, 17, true, 'Comprovante de Pix \u2014 dados do Banco Inter');
  y -= 20;
  txt(50, y, 9, false, 'Cada campo abaixo veio da consulta do Pix na API do Banco Inter. O que o banco não informa não aparece.');
  y -= 34;
  txt(50, y, 26, true, brl(d.valor));
  y -= 24;
  if (d.endToEnd) {
    ops.push(`0.95 g 50 ${y - 34} 495 46 re f 0 g`);
    txt(60, y - 2, 9, true, 'ID da transação (E2E)');
    txt(60, y - 20, 13, true, d.endToEnd);
    y -= 44;
    txt(50, y, 9, false, 'O E2E pode ser conferido no extrato de quem recebeu.');
    y -= 14;
  }
  ops.push(`0.8 G 50 ${y} m 545 ${y} l S`);
  y -= 24;
  for (const [k, v] of d.campos) {
    txt(50, y, 10, true, k);
    for (const l of quebrar(v, 55)) {
      txt(210, y, 10, false, l);
      y -= 15;
    }
    y -= 7;
  }
  y -= 8;
  ops.push(`0.8 G 50 ${y} m 545 ${y} l S`);
  y -= 16;
  txt(50, y, 8, false, `Pago pela conta Inter da ${d.casa}. Gerado pelo sistema do Prainha com a resposta do Inter.`);

  const conteudo = Buffer.from(ops.join('\n'), 'latin1');
  const objs: Buffer[] = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>',
    ),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'),
    Buffer.concat([Buffer.from(`<< /Length ${conteudo.length} >>\nstream\n`), conteudo, Buffer.from('\nendstream')]),
  ];
  const partes: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let pos = partes[0].length;
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(pos);
    const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), o, Buffer.from('\nendobj\n')]);
    partes.push(b);
    pos += b.length;
  });
  const xref =
    `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('') +
    `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${pos}\n%%EOF\n`;
  partes.push(Buffer.from(xref));
  return Buffer.concat(partes);
}

export function nomeArquivoComprovante(d: DadosComprovantePix): string {
  const data = d.dataCurta.replace(/\//g, '-') || 'pix';
  return `comprovante-pix-${data}.pdf`;
}

// ── Destinatário ───────────────────────────────────────────────────────────

export type OrigemFone = 'fone_whatsapp' | 'funcionario' | 'vendedor' | 'fone_principal' | 'outra_casa' | 'chave_pix';

export const ROTULO_ORIGEM: Record<string, string> = {
  fone_whatsapp: 'WhatsApp do cadastro',
  funcionario: 'telefone do funcionário (RH)',
  vendedor: 'WhatsApp do vendedor',
  fone_principal: 'telefone do cadastro da empresa',
  outra_casa: 'WhatsApp do cadastro em outra casa',
  chave_pix: 'chave Pix é o celular dele',
};

export async function destinatarioDoPix(
  fornecedorId: string | null,
  chave?: string | null,
): Promise<{ telefone: string; origem: OrigemFone } | null> {
  const proprio = await destinatarioDoCadastro(fornecedorId);
  if (proprio) return proprio;
  // 03/11/2026 (José Vitor, Tabuará): o Pix estava num cadastro sem celular,
  // e o WhatsApp dele estava em outro cadastro / nas outras casas.
  //  · o mesmo fornecedor nas outras casas (grupo econômico ou CPF/CNPJ);
  //  · a chave Pix, quando é celular E é o WhatsApp de algum fornecedor ou
  //    funcionário cadastrado (CPF de 11 dígitos pode ter cara de celular —
  //    sem essa conferência não manda).
  if (fornecedorId) {
    const irmaos = (await db.execute(sql`
      SELECT o.fone_whatsapp, o.fone_principal
        FROM fornecedor f
        JOIN fornecedor o ON o.id <> f.id AND o.data_delete IS NULL AND (
             (f.grupo_economico_id IS NOT NULL AND o.grupo_economico_id = f.grupo_economico_id)
          OR (length(regexp_replace(coalesce(f.cnpj_ou_cpf, ''), '\D', '', 'g')) IN (11, 14)
              AND regexp_replace(coalesce(o.cnpj_ou_cpf, ''), '\D', '', 'g') = regexp_replace(f.cnpj_ou_cpf, '\D', '', 'g')))
       WHERE f.id = ${fornecedorId}::uuid
       ORDER BY (o.fone_whatsapp IS NOT NULL AND o.fone_whatsapp <> '') DESC
       LIMIT 20
    `)) as unknown as Array<{ fone_whatsapp: string | null; fone_principal: string | null }>;
    for (const campo of ['fone_whatsapp', 'fone_principal'] as const) {
      for (const i of irmaos) {
        const c = celular11(i[campo]);
        if (c) return { telefone: c, origem: 'outra_casa' };
      }
    }
    // 08/12/2026 (rescisões do Paulo e do Cauã pela E.B.): o Pix sai pelo
    // cadastro da pessoa na E.B. (CPF, sem telefone, sem ficha ligada) e paga
    // na conta Inter, sem chave — o celular está na ficha do funcionário da
    // casa onde ele trabalhou. Busca a ficha pelo CPF do cadastro (qualquer
    // casa) ou ligada a um cadastro irmão. Igualdade exata de CPF.
    const fuDoc = (await db.execute(sql`
      SELECT fu.telefone FROM fornecedor f
        JOIN funcionario fu ON fu.telefone IS NOT NULL AND fu.telefone <> '' AND (
             (length(regexp_replace(coalesce(f.cnpj_ou_cpf, ''), '\D', '', 'g')) = 11
              AND regexp_replace(coalesce(fu.cpf, ''), '\D', '', 'g') = regexp_replace(f.cnpj_ou_cpf, '\D', '', 'g'))
          OR fu.fornecedor_id IN (
               SELECT o.id FROM fornecedor o
                WHERE o.data_delete IS NULL AND f.grupo_economico_id IS NOT NULL
                  AND o.grupo_economico_id = f.grupo_economico_id))
       WHERE f.id = ${fornecedorId}::uuid
       ORDER BY fu.ativo DESC NULLS LAST
       LIMIT 5
    `)) as unknown as Array<{ telefone: string | null }>;
    for (const f of fuDoc) {
      const c = celular11(f.telefone);
      if (c) return { telefone: c, origem: 'funcionario' };
    }
  }
  // 04/11/2026 (rescisão da Geovana pela E.B.): Pix pra pessoa, sem fornecedor,
  // com a chave no CPF. O celular vem da ficha do funcionário com esse CPF
  // (qualquer casa). Igualdade exata de CPF — não confunde com celular.
  const docChave = (chave ?? '').replace(/\D/g, '');
  if (docChave.length === 11) {
    const fu = (await db.execute(sql`
      SELECT telefone FROM funcionario
       WHERE regexp_replace(coalesce(cpf, ''), '\D', '', 'g') = ${docChave}
         AND telefone IS NOT NULL AND telefone <> ''
       ORDER BY ativo DESC NULLS LAST
       LIMIT 5
    `)) as unknown as Array<{ telefone: string | null }>;
    for (const f of fu) {
      const c = celular11(f.telefone);
      if (c) return { telefone: c, origem: 'funcionario' };
    }
  }
  const daChave = celular11(chave);
  if (daChave) {
    const conhecido = (await db.execute(sql`
      SELECT 1 FROM fornecedor
       WHERE data_delete IS NULL
         AND right(regexp_replace(coalesce(fone_whatsapp, ''), '\D', '', 'g'), 8) = ${daChave.slice(-8)}
      UNION ALL
      SELECT 1 FROM funcionario
       WHERE right(regexp_replace(coalesce(telefone, ''), '\D', '', 'g'), 8) = ${daChave.slice(-8)}
      LIMIT 1
    `)) as unknown as unknown[];
    if (conhecido.length > 0) return { telefone: daChave, origem: 'chave_pix' };
  }
  return null;
}

async function destinatarioDoCadastro(
  fornecedorId: string | null,
): Promise<{ telefone: string; origem: OrigemFone } | null> {
  if (!fornecedorId) return null;
  const r = (await db.execute(sql`
    SELECT f.fone_whatsapp,
           (SELECT fu.telefone FROM funcionario fu
             WHERE fu.fornecedor_id = f.id AND fu.telefone IS NOT NULL AND fu.telefone <> ''
             LIMIT 1) AS fone_func,
           (SELECT v.whatsapp FROM vendedor_fornecedor vf JOIN vendedor v ON v.id = vf.vendedor_id
             WHERE vf.fornecedor_id = f.id AND v.whatsapp IS NOT NULL AND v.whatsapp <> ''
             ORDER BY vf.principal DESC, vf.criado_em ASC LIMIT 1) AS fone_vend,
           f.fone_principal
      FROM fornecedor f WHERE f.id = ${fornecedorId}::uuid
  `)) as unknown as Array<{
    fone_whatsapp: string | null;
    fone_func: string | null;
    fone_vend: string | null;
    fone_principal: string | null;
  }>;
  const l = r[0];
  if (!l) return null;
  const ordem: Array<[OrigemFone, string | null]> = [
    ['fone_whatsapp', l.fone_whatsapp],
    ['funcionario', l.fone_func],
    ['vendedor', l.fone_vend],
    ['fone_principal', l.fone_principal],
  ];
  for (const [origem, fone] of ordem) {
    const c = celular11(fone);
    if (c) return { telefone: c, origem };
  }
  return null;
}

// ── Envio ──────────────────────────────────────────────────────────────────

async function remetenteDaCasa(filialId: string): Promise<string | null> {
  const linhas = await db
    .select({ id: schema.whatsappNumero.phoneNumberId, ativo: schema.whatsappNumero.atendenteAtivo })
    .from(schema.whatsappNumero)
    .where(eq(schema.whatsappNumero.filialId, filialId));
  linhas.sort((a, b) => Number(b.ativo) - Number(a.ativo));
  return linhas[0]?.id ?? process.env.WHATSAPP_PHONE_ID ?? null;
}

async function janelaAberta(filialId: string, fone11: string): Promise<boolean> {
  const r = (await db.execute(sql`
    SELECT 1 FROM atendimento_conversa
     WHERE filial_id = ${filialId}::uuid
       AND right(regexp_replace(telefone, '\D', '', 'g'), 8) = ${fone11.slice(-8)}
       AND ultima_msg_cliente_em > now() - interval '23 hours 50 minutes'
     LIMIT 1
  `)) as unknown as unknown[];
  return r.length > 0;
}

async function postar(phoneId: string, corpo: unknown): Promise<{ wamid: string | null; erro?: string }> {
  try {
    const resp = await fetch(`https://graph.facebook.com/${versao()}/${phoneId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(corpo),
    });
    const json = (await resp.json().catch(() => null)) as
      | { messages?: Array<{ id?: string }>; error?: { message?: string; code?: number } }
      | null;
    if (!resp.ok) {
      return { wamid: null, erro: `${json?.error?.code ?? resp.status}: ${json?.error?.message ?? 'erro desconhecido'}` };
    }
    return { wamid: json?.messages?.[0]?.id ?? null };
  } catch (e) {
    return { wamid: null, erro: e instanceof Error ? e.message : String(e) };
  }
}

export function textoComprovante(d: DadosComprovantePix): string {
  return (
    `Olá${d.recebedor ? `, ${d.recebedor}` : ''}! Segue o comprovante do Pix de ${brl(d.valor)} pago pela ${d.casa}` +
    `${d.dataHora ? ` em ${d.dataHora}` : ''}.`
  );
}

type AnexoBordero = {
  link: string;
  arquivo: string;
  /** Texto da conversa aberta / wa.me. */
  legenda: string;
  /** {{1}}..{{4}} do modelo aprovado (sem quebra de linha). */
  parametros: string[];
};

/** Pix que paga borderô (folha, vale-transporte ou avulso) ao intermediário: o
 *  PDF leva a relação junto. null = Pix comum, relação que não fecha com o
 *  valor do borderô, ou qualquer erro → segue o envio de sempre (só o
 *  comprovante). Nunca lança. */
async function anexoDoBordero(pixId: string, d: DadosComprovantePix): Promise<AnexoBordero | null> {
  try {
    const relacoes = await relacoesDoPix(pixId);
    if (relacoes.length === 0 || relacoes.some((r) => !r.confere)) return null;
    const contato = relacoes.map((r) => r.intermediario.contatoNome).find((n) => !!n) ?? null;
    const umaLinha = (s: string) => s.replace(/\s+/g, ' ').trim();
    return {
      link: linkComprovanteComBordero(pixId),
      arquivo: nomeArquivoBordero({ comprovante: d, relacoes }),
      legenda: textoBordero(relacoes, { comComprovante: true, casa: d.casa }),
      parametros: [
        contato || d.recebedor || 'tudo bem',
        d.casa,
        brl(d.valor),
        `${d.dataCurta || 'hoje'}, referente ao ${resumoBorderos(relacoes)} (a relação com nome, CPF, conta e valor de cada pessoa está no mesmo PDF)`,
      ].map(umaLinha),
    };
  } catch (e) {
    console.error('pix-comprovante: relação do borderô', e instanceof Error ? e.message : e);
    return null;
  }
}

export type ResultadoEnvioComprovante = {
  status: 'ENVIADO' | 'ERRO' | 'SEM_NUMERO' | 'SEM_TEMPLATE' | 'NAO_ENVIAR' | 'INDISPONIVEL';
  telefone: string | null;
  modo: 'janela' | 'template' | null;
  mensagem: string;
};

/** Manda o comprovante e grava a tentativa. Nunca lança. */
export async function enviarComprovantePix(
  pixId: string,
  opts: { auto: boolean; usuarioEmail?: string | null },
): Promise<ResultadoEnvioComprovante> {
  let filialId: string | null = null;
  let telefone: string | null = null;
  let origem: string | null = null;
  let comBordero = false;
  const gravar = async (r: ResultadoEnvioComprovante, wamid: string | null, erro: string | null) => {
    if (!filialId) return;
    await db
      .insert(schema.pixComprovanteEnvio)
      .values({
        pixPagamentoId: pixId,
        filialId,
        telefone,
        origemFone: origem,
        modo: r.modo,
        status: r.status,
        wamid,
        erro,
        usuarioEmail: opts.usuarioEmail ?? null,
        auto: opts.auto,
        comBordero,
      })
      .catch((e) => console.error('pix-comprovante: gravar envio', e instanceof Error ? e.message : e));
  };
  try {
    const [p] = await db
      .select({ id: schema.pixPagamento.id, filialId: schema.pixPagamento.filialId, status: schema.pixPagamento.status, fornecedorId: schema.pixPagamento.fornecedorId, chave: schema.pixPagamento.chave })
      .from(schema.pixPagamento)
      .where(eq(schema.pixPagamento.id, pixId))
      .limit(1);
    if (!p) return { status: 'ERRO', telefone: null, modo: null, mensagem: 'Pix não encontrado.' };
    filialId = p.filialId;
    if (p.status !== 'PAGO') {
      const r: ResultadoEnvioComprovante = { status: 'ERRO', telefone: null, modo: null, mensagem: 'O Pix ainda não está pago.' };
      return r;
    }
    // Só com o Pix efetivado no Inter e a consulta respondendo.
    const dd = await dadosComprovantePix(pixId);
    if (!dd.ok) {
      const r: ResultadoEnvioComprovante = { status: 'INDISPONIVEL', telefone: null, modo: null, mensagem: `${dd.motivo} Nada foi enviado.` };
      await gravar(r, null, dd.motivo);
      return r;
    }
    const d = dd.dados;
    const dest = await destinatarioDoPix(p.fornecedorId, p.chave);
    if (!dest) {
      const r: ResultadoEnvioComprovante = {
        status: 'SEM_NUMERO',
        telefone: null,
        modo: null,
        mensagem: 'Recebedor sem celular no cadastro — preencha o WhatsApp dele na linha do Pix.',
      };
      await gravar(r, null, null);
      return r;
    }
    telefone = dest.telefone;
    origem = dest.origem;
    const fora = await telefonesForaDosEnvios([dest.telefone]);
    const motivo = fora.get(dest.telefone);
    if (motivo) {
      const r: ResultadoEnvioComprovante = {
        status: 'NAO_ENVIAR',
        telefone,
        modo: null,
        mensagem: `Número na lista "não enviar mais" (${rotuloMotivoFora(motivo)}).`,
      };
      await gravar(r, null, motivo);
      return r;
    }
    const phoneId = await remetenteDaCasa(p.filialId);
    if (!token() || !phoneId) {
      const r: ResultadoEnvioComprovante = { status: 'ERRO', telefone, modo: null, mensagem: 'WhatsApp não configurado.' };
      await gravar(r, null, 'WHATSAPP_TOKEN/META ou número da casa ausente');
      return r;
    }
    const para = `55${dest.telefone}`;
    // Pix de borderô: o PDF leva a relação junto. Sem borderô (ou relação que
    // não fecha), `bord` é null e tudo abaixo sai igual a antes.
    const bord = await anexoDoBordero(pixId, d);
    comBordero = !!bord;
    const link = bord?.link ?? linkComprovantePdf(pixId);
    const arquivo = bord?.arquivo ?? nomeArquivoComprovante(d);
    const enviado = bord ? 'Comprovante e borderô enviados.' : 'Comprovante enviado.';

    if (await janelaAberta(p.filialId, dest.telefone)) {
      const res = await postar(phoneId, {
        messaging_product: 'whatsapp',
        to: para,
        type: 'document',
        document: { link, filename: arquivo, caption: bord?.legenda ?? textoComprovante(d) },
      });
      if (res.wamid) {
        const r: ResultadoEnvioComprovante = { status: 'ENVIADO', telefone, modo: 'janela', mensagem: enviado };
        await gravar(r, res.wamid, null);
        return r;
      }
      // conversa achou que estava aberta e não estava → tenta o template abaixo
      if (!process.env.WHATSAPP_COMPROVANTE_TEMPLATE && (await estadoModeloComprovante()).situacao !== 'aprovado') {
        const r: ResultadoEnvioComprovante = { status: 'ERRO', telefone, modo: 'janela', mensagem: `WhatsApp recusou: ${res.erro}` };
        await gravar(r, null, res.erro ?? null);
        return r;
      }
    }

    const template = process.env.WHATSAPP_COMPROVANTE_TEMPLATE;
    // Sem a env (nunca foi criada): usa o `comprovante_pix` que o próprio
    // sistema cria na Meta pelo botão da tela (03/11/2026), se já aprovado.
    let padrao: EstadoModeloComprovante | null = null;
    if (!template) {
      padrao = await estadoModeloComprovante();
      if (padrao.situacao !== 'aprovado') {
        const porque =
          padrao.situacao === 'em_analise'
            ? 'o modelo do comprovante está em análise na Meta'
            : padrao.situacao === 'recusado'
              ? `a Meta recusou o modelo do comprovante (${padrao.detalhe ?? ''})`
              : 'o modelo do comprovante ainda não foi criado na Meta';
        const r: ResultadoEnvioComprovante = {
          status: 'SEM_TEMPLATE',
          telefone,
          modo: null,
          mensagem: `Sem conversa aberta e ${porque} — use o botão do wa.me.`,
        };
        await gravar(r, null, `modelo ${padrao.nome}: ${padrao.situacao}`);
        return r;
      }
    }
    const corpo = {
      type: 'body',
      parameters: (bord?.parametros ?? [d.recebedor || 'tudo bem', d.casa, brl(d.valor), d.dataCurta || 'hoje']).map((t) => ({
        type: 'text',
        text: t,
      })),
    };
    const components: unknown[] = [];
    if (!padrao || padrao.comDocumento) {
      components.push({ type: 'header', parameters: [{ type: 'document', document: { link, filename: arquivo } }] });
    }
    components.push(corpo);
    if (padrao && padrao.botaoUrl != null) {
      components.push({
        type: 'button',
        sub_type: 'url',
        index: String(padrao.botaoUrl),
        parameters: [{ type: 'text', text: link.slice(link.indexOf('?') + 1) }],
      });
    }
    const res = await postar(phoneId, {
      messaging_product: 'whatsapp',
      to: para,
      type: 'template',
      template: {
        name: template || padrao!.nome,
        language: { code: process.env.WHATSAPP_COMPROVANTE_LANG || padrao?.idioma || 'pt_BR' },
        components,
      },
    });
    if (res.wamid) {
      const r: ResultadoEnvioComprovante = { status: 'ENVIADO', telefone, modo: 'template', mensagem: enviado };
      await gravar(r, res.wamid, null);
      return r;
    }
    const r: ResultadoEnvioComprovante = { status: 'ERRO', telefone, modo: 'template', mensagem: `WhatsApp recusou: ${res.erro}` };
    await gravar(r, null, res.erro ?? null);
    return r;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const r: ResultadoEnvioComprovante = { status: 'ERRO', telefone, modo: null, mensagem: msg };
    await gravar(r, null, msg);
    return r;
  }
}

/** Disparo automático quando o Pix vira PAGO: uma vez só por Pix. */
export async function enviarComprovantePixAuto(pixId: string): Promise<void> {
  const [ja] = await db
    .select({ id: schema.pixComprovanteEnvio.id })
    .from(schema.pixComprovanteEnvio)
    .where(sql`${schema.pixComprovanteEnvio.pixPagamentoId} = ${pixId}::uuid AND ${schema.pixComprovanteEnvio.auto}`)
    .limit(1);
  if (ja) return;
  // O Pix pode virar PAGO aqui (ENVIADO) um instante antes do PIX_PAGO no
  // Inter: espera até ~30 s pelo efetivado antes de tentar.
  for (let i = 0; i < 6; i++) {
    const dd = await dadosComprovantePix(pixId);
    if (dd.ok) break;
    if (!/ainda não deu o Pix como efetivado/.test(dd.motivo)) break;
    await new Promise((r) => setTimeout(r, 5000));
  }
  await enviarComprovantePix(pixId, { auto: true });
}

/** Atualiza ENTREGUE/LIDA/ERRO pelo wamid (webhook da Meta). */
export async function registrarStatusComprovante(wamid: string, status: string, erro: string | null): Promise<void> {
  const novo = status === 'delivered' ? 'ENTREGUE' : status === 'read' ? 'LIDA' : status === 'failed' ? 'ERRO' : null;
  if (!novo) return;
  // não volta de LIDA pra ENTREGUE (a Meta às vezes manda fora de ordem)
  await db.execute(sql`
    UPDATE pix_comprovante_envio
       SET status = ${novo}, erro = COALESCE(${erro}::text, erro), atualizado_em = now()
     WHERE wamid = ${wamid}
       AND NOT (status = 'LIDA' AND ${novo}::text = 'ENTREGUE')
  `);
}

/** Último envio de cada Pix (pra tela). */
export async function ultimosEnviosComprovante(pixIds: string[]) {
  if (!pixIds.length) return new Map<string, typeof schema.pixComprovanteEnvio.$inferSelect>();
  const linhas = await db
    .select()
    .from(schema.pixComprovanteEnvio)
    .where(sql`${schema.pixComprovanteEnvio.pixPagamentoId} IN (${sql.join(pixIds.map((i) => sql`${i}::uuid`), sql`, `)})`)
    .orderBy(desc(schema.pixComprovanteEnvio.criadoEm));
  const m = new Map<string, (typeof linhas)[number]>();
  for (const l of linhas) if (!m.has(l.pixPagamentoId)) m.set(l.pixPagamentoId, l);
  return m;
}

/** Link wa.me com o texto e o link do PDF (fallback de 1 toque). */
export async function linkWaMeComprovante(
  pixId: string,
  telefone: string | null,
): Promise<{ ok: true; link: string } | { ok: false; motivo: string }> {
  const dd = await dadosComprovantePix(pixId);
  if (!dd.ok) return dd;
  const bord = await anexoDoBordero(pixId, dd.dados);
  const texto = bord
    ? `${bord.legenda}\n\nComprovante e borderô: ${bord.link}`
    : `${textoComprovante(dd.dados)}\n\nComprovante: ${linkComprovantePdf(pixId)}`;
  return { ok: true, link: `https://wa.me/${telefone ? `55${telefone}` : ''}?text=${encodeURIComponent(texto)}` };
}
