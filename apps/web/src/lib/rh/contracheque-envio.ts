// Contracheque pelo WhatsApp (dono 09/12/2026). Gera o link de cada pessoa
// (contracheque_envio: token + foto do recibo), manda pelo WhatsApp da casa e
// guarda o que a Meta devolve (entregue, lida) e a ciência da pessoa.
//
// Envio: conversa aberta nas últimas 24 h → texto com o link; fora dela →
// modelo `contracheque_mes` (UTILIDADE, botão "Ver contracheque" com o token);
// sem modelo aprovado → a tela dá o wa.me de 1 toque. Nada sai sozinho: só o
// botão da tela /rh/folha-contador/nossa/contracheques, depois da prévia.
//
// A lista "não enviar" (lib/whatsapp-nao-enviar) é de divulgação; contracheque
// é do contrato de trabalho, então lá ela só aparece como aviso.

import crypto from 'node:crypto';
import { db, schema } from '@concilia/db';
import { and, eq, sql } from 'drizzle-orm';
import { wabaDoRemetente } from '@/lib/relatorio-diario-envio';
import { contrachequesDoMes, nomeCompetencia, type PessoaComContracheque } from '@/lib/rh/contracheque-mes';

export const NOME_MODELO_CONTRACHEQUE = 'contracheque_mes';

const versao = () => process.env.WHATSAPP_API_VERSION || 'v21.0';
const token = () => process.env.WHATSAPP_TOKEN || process.env.WHATSAPP_META || '';
export const appUrl = () => {
  const v = (process.env.NEXT_PUBLIC_APP_URL || '').trim().replace(/\\n/g, '').replace(/\/+$/, '');
  return /^https:\/\//.test(v) ? v : 'https://app.prainhabar.com';
};
export const linkContracheque = (tk: string) => `${appUrl()}/contracheque/${tk}`;

/** A Meta anexa a variável ao botão de URL dinâmica e às vezes deixa o "{{1}}" na frente. */
export const limparTokenContracheque = (t: string) =>
  decodeURIComponent(t || '').replace(/^(\{\{\d+\}\})+/, '').trim();

const CORPO =
  'Olá, {{1}}! Seu contracheque de {{2}} da {{3}} está disponível. Toque em "Ver contracheque" para conferir as horas registradas no ponto e os valores, e confirme que recebeu.';
const EXEMPLO_CORPO = [['Gabriel', 'novembro/2026', 'Prainha Mar']];

export const primeiroNome = (nome: string) => {
  const p = (nome || '').trim().split(/\s+/)[0] ?? '';
  return p ? p[0].toUpperCase() + p.slice(1).toLowerCase() : '';
};

export function textoContracheque(nome: string, comp: string, casa: string, tk: string): string {
  return (
    `Olá, ${primeiroNome(nome)}! Seu contracheque de ${nomeCompetencia(comp)} da ${casa} está disponível: ${linkContracheque(tk)}\n\n` +
    'Confira as horas registradas no ponto e os valores, e toque em "Recebi" para confirmar. Qualquer dúvida, é só responder esta mensagem.'
  );
}

export const linkWaMeContracheque = (fone11: string, texto: string) =>
  `https://wa.me/55${fone11}?text=${encodeURIComponent(texto)}`;

// ---------------------------------------------------------------- modelo

export type SituacaoModelo = 'aprovado' | 'em_analise' | 'recusado' | 'nao_existe' | 'indisponivel';
export interface EstadoModeloContracheque {
  nome: string;
  situacao: SituacaoModelo;
  detalhe: string | null;
  idioma?: string;
  botaoUrl?: number | null;
}

let lembrado: { quando: number; valor: EstadoModeloContracheque } | null = null;

export async function estadoModeloContracheque(forcar = false): Promise<EstadoModeloContracheque> {
  if (!forcar && lembrado && Date.now() - lembrado.quando < 60_000) return lembrado.valor;
  const nome = NOME_MODELO_CONTRACHEQUE;
  if (!token()) return { nome, situacao: 'indisponivel', detalhe: 'WhatsApp não configurado neste ambiente' };
  try {
    const waba = await wabaDoRemetente();
    const resp = await fetch(
      `https://graph.facebook.com/${versao()}/${waba}/message_templates?name=${nome}&fields=id,name,status,language,rejected_reason,components&limit=50`,
      { headers: { Authorization: `Bearer ${token()}` }, cache: 'no-store', signal: AbortSignal.timeout(8000) },
    );
    const json = (await resp.json().catch(() => null)) as
      | {
          data?: Array<{
            name?: string;
            status?: string;
            language?: string;
            rejected_reason?: string;
            components?: Array<{ type?: string; buttons?: Array<{ type?: string; url?: string }> }>;
          }>;
          error?: { message?: string };
        }
      | null;
    if (!resp.ok) return { nome, situacao: 'indisponivel', detalhe: json?.error?.message ?? `HTTP ${resp.status}` };
    const iguais = (json?.data ?? []).filter((t) => t.name === nome);
    const t = iguais.find((x) => x.language === 'pt_BR') ?? iguais[0];
    let valor: EstadoModeloContracheque;
    if (!t) valor = { nome, situacao: 'nao_existe', detalhe: null };
    else {
      const botoes = (t.components ?? []).find((c) => c.type?.toUpperCase() === 'BUTTONS')?.buttons ?? [];
      const iUrl = botoes.findIndex((b) => b.type?.toUpperCase() === 'URL' && /\{\{1\}\}/.test(b.url ?? ''));
      const como = { idioma: t.language, botaoUrl: iUrl >= 0 ? iUrl : null };
      const st = (t.status ?? '').toUpperCase();
      if (st === 'APPROVED') valor = { nome, situacao: 'aprovado', detalhe: null, ...como };
      else if (st === 'PENDING' || st === 'IN_APPEAL') valor = { nome, situacao: 'em_analise', detalhe: null, ...como };
      else {
        const motivo = t.rejected_reason && t.rejected_reason !== 'NONE' ? ` (${t.rejected_reason})` : '';
        valor = { nome, situacao: 'recusado', detalhe: `${st}${motivo}`, ...como };
      }
    }
    lembrado = { quando: Date.now(), valor };
    return valor;
  } catch (e) {
    return { nome, situacao: 'indisponivel', detalhe: e instanceof Error ? e.message : String(e) };
  }
}

/** Cria o `contracheque_mes` na Meta (botão na tela). Depois é esperar a aprovação. */
export async function criarModeloContracheque(): Promise<EstadoModeloContracheque> {
  const atual = await estadoModeloContracheque(true);
  if (atual.situacao !== 'nao_existe') return atual;
  const waba = await wabaDoRemetente();
  const resp = await fetch(`https://graph.facebook.com/${versao()}/${waba}/message_templates`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: NOME_MODELO_CONTRACHEQUE,
      language: 'pt_BR',
      category: 'UTILITY',
      components: [
        { type: 'BODY', text: CORPO, example: { body_text: EXEMPLO_CORPO } },
        {
          type: 'BUTTONS',
          buttons: [
            {
              type: 'URL',
              text: 'Ver contracheque',
              url: `${appUrl()}/contracheque/{{1}}`,
              example: [`${appUrl()}/contracheque/exemplo123`],
            },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(15000),
  });
  const json = (await resp.json().catch(() => null)) as { error?: { message?: string; error_user_msg?: string } } | null;
  lembrado = null;
  if (!resp.ok) {
    return {
      nome: NOME_MODELO_CONTRACHEQUE,
      situacao: 'indisponivel',
      detalhe: json?.error?.error_user_msg ?? json?.error?.message ?? `HTTP ${resp.status}`,
    };
  }
  const depois = await estadoModeloContracheque(true);
  return depois.situacao === 'nao_existe' || depois.situacao === 'indisponivel'
    ? { nome: NOME_MODELO_CONTRACHEQUE, situacao: 'em_analise', detalhe: null }
    : depois;
}

// ---------------------------------------------------------------- links

/**
 * Gera (ou atualiza) o link de cada pessoa do mês. Quem já deu ciência fica
 * com a foto que viu; os outros recebem o cálculo de agora, com o mesmo token.
 */
export async function gerarContracheques(filialId: string, comp: string, userId: string | null) {
  const { dentro, fora, casa } = await contrachequesDoMes(filialId, comp);
  const T = schema.contrachequeEnvio;
  const existentes = await db
    .select({ id: T.id, funcionarioId: T.funcionarioId, cienciaEm: T.cienciaEm })
    .from(T)
    .where(and(eq(T.filialId, filialId), eq(T.competencia, comp)));
  const porPessoa = new Map(existentes.map((e) => [e.funcionarioId, e]));
  let novos = 0;
  let atualizados = 0;
  for (const p of dentro) {
    const e = porPessoa.get(p.funcionarioId);
    if (!e) {
      await db
        .insert(T)
        .values({
          filialId,
          funcionarioId: p.funcionarioId,
          competencia: comp,
          token: crypto.randomBytes(24).toString('base64url'),
          tipo: p.tipo,
          calculo: p.foto,
          telefone: p.telefone,
          geradoPor: userId,
        })
        .onConflictDoNothing();
      novos++;
    } else if (!e.cienciaEm) {
      await db
        .update(T)
        .set({ calculo: p.foto, tipo: p.tipo, telefone: p.telefone, geradoEm: new Date(), geradoPor: userId, atualizadoEm: new Date() })
        .where(eq(T.id, e.id));
      atualizados++;
    }
  }
  return { dentro, fora, casa, novos, atualizados };
}

// ---------------------------------------------------------------- envio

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
      signal: AbortSignal.timeout(15000),
    });
    const json = (await resp.json().catch(() => null)) as
      | { messages?: Array<{ id?: string }>; error?: { message?: string; code?: number } }
      | null;
    if (!resp.ok) return { wamid: null, erro: `${json?.error?.code ?? resp.status}: ${json?.error?.message ?? 'erro desconhecido'}` };
    return { wamid: json?.messages?.[0]?.id ?? null };
  } catch (e) {
    return { wamid: null, erro: e instanceof Error ? e.message : String(e) };
  }
}

export type ResultadoEnvio =
  | { id: string; nome: string; ok: true; modo: 'TEXTO' | 'MODELO' }
  | { id: string; nome: string; ok: false; motivo: 'SEM_CELULAR' | 'SEM_MODELO' | 'ERRO'; erro?: string; waMe?: string };

/** Manda o link de cada envio (ids da tabela contracheque_envio, mesma casa). */
export async function enviarContracheques(filialId: string, ids: string[], userId: string | null): Promise<ResultadoEnvio[]> {
  const T = schema.contrachequeEnvio;
  const linhas = await db
    .select({
      id: T.id,
      token: T.token,
      telefone: T.telefone,
      competencia: T.competencia,
      calculo: T.calculo,
    })
    .from(T)
    .where(and(eq(T.filialId, filialId), sql`${T.id} IN (${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)})`));
  const phoneId = await remetenteDaCasa(filialId);
  const modelo = await estadoModeloContracheque();
  const out: ResultadoEnvio[] = [];
  for (const l of linhas) {
    const foto = l.calculo as PessoaComContracheque['foto'];
    const nome = foto.nome;
    const texto = textoContracheque(nome, l.competencia, foto.empregador || foto.casa, l.token);
    if (!l.telefone) {
      out.push({ id: l.id, nome, ok: false, motivo: 'SEM_CELULAR' });
      continue;
    }
    const waMe = linkWaMeContracheque(l.telefone, texto);
    if (!phoneId || !token()) {
      out.push({ id: l.id, nome, ok: false, motivo: 'SEM_MODELO', erro: 'WhatsApp da casa não configurado', waMe });
      continue;
    }
    let r: { wamid: string | null; erro?: string };
    let modo: 'TEXTO' | 'MODELO';
    if (await janelaAberta(filialId, l.telefone)) {
      modo = 'TEXTO';
      r = await postar(phoneId, {
        messaging_product: 'whatsapp',
        to: `55${l.telefone}`,
        type: 'text',
        text: { body: texto, preview_url: true },
      });
    } else if (modelo.situacao === 'aprovado' && modelo.botaoUrl != null) {
      modo = 'MODELO';
      r = await postar(phoneId, {
        messaging_product: 'whatsapp',
        to: `55${l.telefone}`,
        type: 'template',
        template: {
          name: NOME_MODELO_CONTRACHEQUE,
          language: { code: modelo.idioma || 'pt_BR' },
          components: [
            {
              type: 'body',
              parameters: [
                { type: 'text', text: primeiroNome(nome) || 'tudo bem' },
                { type: 'text', text: nomeCompetencia(l.competencia) },
                { type: 'text', text: foto.empregador || foto.casa },
              ],
            },
            { type: 'button', sub_type: 'url', index: String(modelo.botaoUrl), parameters: [{ type: 'text', text: l.token }] },
          ],
        },
      });
    } else {
      out.push({
        id: l.id,
        nome,
        ok: false,
        motivo: 'SEM_MODELO',
        erro: `modelo ${NOME_MODELO_CONTRACHEQUE}: ${modelo.situacao}${modelo.detalhe ? ` (${modelo.detalhe})` : ''}`,
        waMe,
      });
      continue;
    }
    if (r.wamid) {
      await db
        .update(T)
        .set({ status: 'ENVIADO', modo, wamid: r.wamid, erro: null, enviadoEm: new Date(), enviadoPor: userId, atualizadoEm: new Date() })
        .where(eq(T.id, l.id));
      out.push({ id: l.id, nome, ok: true, modo });
    } else {
      await db.update(T).set({ status: 'ERRO', modo, erro: r.erro ?? 'sem retorno', atualizadoEm: new Date() }).where(eq(T.id, l.id));
      out.push({ id: l.id, nome, ok: false, motivo: 'ERRO', erro: r.erro, waMe });
    }
  }
  return out;
}

/** Marca que o link foi mandado à mão pelo wa.me (tela). */
export async function marcarEnviadoWaMe(filialId: string, id: string, userId: string | null) {
  const T = schema.contrachequeEnvio;
  await db
    .update(T)
    .set({ status: sql`CASE WHEN ${T.status} IN ('ENTREGUE','LIDA') THEN ${T.status} ELSE 'WAME' END`, modo: 'WAME', enviadoEm: new Date(), enviadoPor: userId, atualizadoEm: new Date() })
    .where(and(eq(T.id, id), eq(T.filialId, filialId)));
}

/** Webhook da Meta: entregue / lida / falhou. */
export async function registrarStatusContracheque(wamid: string, status: string, erro: string | null): Promise<void> {
  const novo = status === 'delivered' ? 'ENTREGUE' : status === 'read' ? 'LIDA' : status === 'failed' ? 'ERRO' : null;
  if (!novo) return;
  await db.execute(sql`
    UPDATE contracheque_envio
       SET status = ${novo},
           erro = CASE WHEN ${novo}::text = 'ERRO' THEN COALESCE(${erro}::text, erro) ELSE erro END,
           entregue_em = CASE WHEN ${novo}::text IN ('ENTREGUE','LIDA') THEN COALESCE(entregue_em, now()) ELSE entregue_em END,
           lido_em = CASE WHEN ${novo}::text = 'LIDA' THEN COALESCE(lido_em, now()) ELSE lido_em END,
           atualizado_em = now()
     WHERE wamid = ${wamid}
       AND NOT (status = 'LIDA' AND ${novo}::text = 'ENTREGUE')
  `);
}
