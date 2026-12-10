/**
 * Cliente da API do Banco Inter (Open Finance — módulo Banking) pra buscar o
 * extrato automaticamente, sem depender de upload manual do CNAB240.
 *
 * Auth: OAuth2 client_credentials + mTLS (certificado gerado no Internet
 * Banking) — TODA chamada, incluindo a de token, exige o cert. fetch() global
 * do Node não expõe client cert, então usamos https.request diretamente.
 *
 * Multi-conta: cada filial com Inter tem seu próprio client_id/secret/cert —
 * mesmo CNPJ raiz (matriz/filial) não implica mesma conta bancária. Config
 * via pares de env `INTER_<SUFIXO>_*` mapeados pra um filialId (ver
 * `contasConfiguradas`/`resolverCredenciaisInter`).
 */

import https from 'node:https';
import crypto from 'node:crypto';

const BASE_URL = 'cdpj.partners.bancointer.com.br';

interface InterTransacao {
  dataEntrada: string; // YYYY-MM-DD
  tipoTransacao: string; // PIX, TED, COMPRA_DEBITO, PAGAMENTO, ...
  tipoOperacao: 'C' | 'D';
  valor: string; // ex: "5482.91"
  titulo: string;
  descricao: string;
}

export interface InterCredenciais {
  clientId: string;
  clientSecret: string;
  certB64: string;
  keyB64: string;
}

/** Contas Inter configuradas via env, uma por filial. */
export function contasConfiguradas(): Array<{ filialId: string; cred: InterCredenciais }> {
  const contas: Array<{ filialId: string; cred: InterCredenciais }> = [];
  const prefixos = ['INTER', 'INTER_TABUARA'];
  for (const p of prefixos) {
    const filialId = process.env[`${p}_FILIAL_ID`];
    const clientId = process.env[`${p}_CLIENT_ID`];
    const clientSecret = process.env[`${p}_CLIENT_SECRET`];
    const certB64 = process.env[`${p}_CERT_B64`];
    const keyB64 = process.env[`${p}_KEY_B64`];
    if (filialId && clientId && clientSecret && certB64 && keyB64) {
      contas.push({ filialId, cred: { clientId, clientSecret, certB64, keyB64 } });
    }
  }
  // Prainha Mar (12/10/2026): não tem integração de extrato própria. A de
  // pagamentos dela (INTER_MAR_PAG_*) também lê o extrato (escopo extrato.read
  // conferido), então entra aqui amarrada à filial 03. Se um dia existir
  // INTER_MAR_* de extrato, essa tem precedência.
  const PRAINHA_MAR = 'e899dae2-38bf-4f3f-9149-7effd059fab8';
  if (!contas.some((c) => c.filialId === PRAINHA_MAR)) {
    const p = process.env.INTER_MAR_CLIENT_ID?.trim() ? 'INTER_MAR' : 'INTER_MAR_PAG';
    const clientId = process.env[`${p}_CLIENT_ID`]?.trim();
    const clientSecret = process.env[`${p}_CLIENT_SECRET`]?.trim();
    const certB64 = process.env[`${p}_CERT_B64`]?.trim();
    const keyB64 = process.env[`${p}_KEY_B64`]?.trim();
    if (clientId && clientSecret && certB64 && keyB64) {
      contas.push({ filialId: PRAINHA_MAR, cred: { clientId, clientSecret, certB64, keyB64 } });
    }
  }
  return contas;
}

export function resolverCredenciaisInter(filialId: string): InterCredenciais | null {
  return contasConfiguradas().find((c) => c.filialId === filialId)?.cred ?? null;
}

/**
 * Credencial pra consultar PAGAMENTOS (escopo pagamento-boleto.read). É uma
 * integração à parte no Inter, em `INTER_<SUFIXO>_PAG_*`; o extrato segue na
 * integração de sempre. Sem a de pagamentos configurada, devolve null.
 */
export function resolverCredenciaisInterPagamentos(filialId: string): InterCredenciais | null {
  // A Prainha Mar não tem integração de extrato (nem INTER_MAR_FILIAL_ID); a de
  // pagamentos dela entra só com INTER_MAR_PAG_*, amarrada à filial 03.
  const PRAINHA_MAR = 'e899dae2-38bf-4f3f-9149-7effd059fab8';
  for (const p of ['INTER', 'INTER_TABUARA', 'INTER_MAR']) {
    const dona = process.env[`${p}_FILIAL_ID`]?.trim() || (p === 'INTER_MAR' ? PRAINHA_MAR : '');
    if (dona !== filialId) continue;
    const clientId = process.env[`${p}_PAG_CLIENT_ID`]?.trim();
    const clientSecret = process.env[`${p}_PAG_CLIENT_SECRET`]?.trim();
    const certB64 = process.env[`${p}_PAG_CERT_B64`]?.trim();
    const keyB64 = process.env[`${p}_PAG_KEY_B64`]?.trim();
    if (clientId && clientSecret && certB64 && keyB64) {
      return { clientId, clientSecret, certB64, keyB64 };
    }
  }
  // Empresas fora das casas (E.B. Serviços, Lelis): pagam Pix pela integração
  // `INTER_<SIGLA>_PAG_*`; sem ela, tentam a de extrato `INTER_<SIGLA>_*` (se a
  // integração no Inter tiver o escopo de Pix, paga; senão o Inter recusa e a
  // tela mostra o erro). Filial pelo `INTER_<SIGLA>_FILIAL_ID` ou o id fixo.
  const EMPRESAS: { sigla: string; filial: string }[] = [
    { sigla: 'EB', filial: '69717762-31ef-4134-9b0c-6e1cd6e56d01' },
    { sigla: 'LELIS', filial: '90cad0c0-1404-49d2-884e-4d6554fc10f8' },
  ];
  for (const e of EMPRESAS) {
    const p = `INTER_${e.sigla}`;
    const dona = process.env[`${p}_FILIAL_ID`]?.trim() || e.filial;
    if (dona !== filialId) continue;
    const clientId = process.env[`${p}_PAG_CLIENT_ID`]?.trim();
    const clientSecret = process.env[`${p}_PAG_CLIENT_SECRET`]?.trim();
    const certB64 = process.env[`${p}_PAG_CERT_B64`]?.trim();
    const keyB64 = process.env[`${p}_PAG_KEY_B64`]?.trim();
    if (clientId && clientSecret && certB64 && keyB64) return { clientId, clientSecret, certB64, keyB64 };
    // A da Lelis foi cadastrada como INTER_LELES_* (mesmo fallback do extrato).
    return credenciaisInterEmpresa(e.sigla) ?? (e.sigla === 'LELIS' ? credenciaisInterEmpresa('LELES') : null);
  }
  return null;
}

/**
 * Credencial de extrato de uma EMPRESA que não é filial (hoje só a E.B.
 * Serviços, sigla 'EB' → `INTER_EB_CLIENT_ID`, `_CLIENT_SECRET`, `_CERT_B64`,
 * `_KEY_B64`). Não entra em `contasConfiguradas()` de propósito: o extrato dela
 * vai pra `extrato_empresa`, fora da conciliação das casas.
 */
export function credenciaisInterEmpresa(sigla: string): InterCredenciais | null {
  const p = `INTER_${sigla.toUpperCase()}`;
  const clientId = process.env[`${p}_CLIENT_ID`]?.trim();
  const clientSecret = process.env[`${p}_CLIENT_SECRET`]?.trim();
  const certB64 = process.env[`${p}_CERT_B64`]?.trim();
  const keyB64 = process.env[`${p}_KEY_B64`]?.trim();
  if (clientId && clientSecret && certB64 && keyB64) return { clientId, clientSecret, certB64, keyB64 };
  return null;
}

function certAgente(cred: InterCredenciais): https.Agent {
  return new https.Agent({
    cert: Buffer.from(cred.certB64, 'base64'),
    key: Buffer.from(cred.keyB64, 'base64'),
  });
}

function requestJson<T>(opts: {
  method: 'GET' | 'POST' | 'PUT';
  path: string;
  body?: string;
  contentType?: string;
  authorization?: string;
  /** Cabeçalhos extras (ex.: idempotência do Pix). */
  headers?: Record<string, string>;
  /** Corta a espera (ms). Sem isso, espera o banco. */
  timeoutMs?: number;
  cred: InterCredenciais;
}): Promise<{ status: number; data: T }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: BASE_URL,
        path: opts.path,
        method: opts.method,
        agent: certAgente(opts.cred),
        headers: {
          ...(opts.body ? { 'Content-Type': opts.contentType ?? 'application/json' } : {}),
          ...(opts.body ? { 'Content-Length': Buffer.byteLength(opts.body) } : {}),
          ...(opts.authorization ? { Authorization: opts.authorization } : {}),
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => (raw += chunk));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode ?? 0, data: raw ? JSON.parse(raw) : ({} as T) });
          } catch (e) {
            reject(new Error(`Inter: resposta não-JSON (${res.statusCode}): ${raw.slice(0, 300)}`));
          }
        });
      },
    );
    req.on('error', reject);
    if (opts.timeoutMs) req.setTimeout(opts.timeoutMs, () => req.destroy(new Error('Inter: sem resposta (timeout)')));
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

// Cache de token por clientId — cada conta tem o seu.
const tokenCache = new Map<string, { token: string; expiraEm: number }>();

// Token guardado no banco (tabela inter_token, cifrado) pra todos os servidores
// da Vercel usarem o mesmo. Antes cada servidor novo pedia o seu e uma rajada
// de Pix estourava o limite do Inter (429 no Pix da Márcia, 06/11/2026).
// Qualquer falha aqui cai no caminho antigo (pedir token ao Inter).
function chaveBanco(chaveCache: string): string {
  return crypto.createHash('sha256').update(chaveCache).digest('hex');
}

async function lerTokenBanco(chaveCache: string): Promise<{ token: string; expiraEm: number } | null> {
  try {
    const [{ db }, { sql }, { decifrar }] = await Promise.all([
      import('@concilia/db'),
      import('drizzle-orm'),
      import('@/lib/segredo'),
    ]);
    const r = (await db.execute(sql`
      SELECT token, extract(epoch from expira_em) * 1000 AS expira
        FROM inter_token
       WHERE chave = ${chaveBanco(chaveCache)} AND expira_em > now() + interval '30 seconds'`)) as unknown as {
      token: string;
      expira: string | number;
    }[];
    const linha = r[0];
    if (!linha) return null;
    return { token: decifrar(linha.token), expiraEm: Number(linha.expira) };
  } catch (e) {
    console.warn('[inter] token do banco indisponível:', (e as Error).message);
    return null;
  }
}

async function gravarTokenBanco(chaveCache: string, token: string, expiraEm: number): Promise<void> {
  try {
    const [{ db }, { sql }, { cifrar, segredoConfigurado }] = await Promise.all([
      import('@concilia/db'),
      import('drizzle-orm'),
      import('@/lib/segredo'),
    ]);
    if (!segredoConfigurado()) return;
    const exp = new Date(expiraEm).toISOString();
    await db.execute(sql`
      INSERT INTO inter_token (chave, token, expira_em, atualizado_em)
      VALUES (${chaveBanco(chaveCache)}, ${cifrar(token)}, ${exp}::timestamptz, now())
      ON CONFLICT (chave) DO UPDATE SET token = excluded.token, expira_em = excluded.expira_em, atualizado_em = now()`);
  } catch (e) {
    console.warn('[inter] não gravou token no banco:', (e as Error).message);
  }
}

async function getAccessToken(cred: InterCredenciais, scope = 'extrato.read'): Promise<string> {
  const chaveCache = scope === 'extrato.read' ? cred.clientId : `${cred.clientId}|${scope}`;
  const cached = tokenCache.get(chaveCache);
  if (cached && cached.expiraEm > Date.now()) return cached.token;

  const doBanco = await lerTokenBanco(chaveCache);
  if (doBanco) {
    tokenCache.set(chaveCache, doBanco);
    return doBanco.token;
  }

  const body = new URLSearchParams({
    client_id: cred.clientId,
    client_secret: cred.clientSecret,
    grant_type: 'client_credentials',
    scope,
  }).toString();

  // 429 = o Inter limita quantos tokens se pede por minuto (vários Pix pagos
  // seguidos, cada um num servidor diferente, estouravam — 03/11/2026).
  // Espera e tenta de novo em vez de falhar na hora.
  let status = 0;
  let data = {} as { access_token: string; expires_in: number; error?: string };
  for (let tentativa = 0; tentativa < 4; tentativa++) {
    if (tentativa > 0) await new Promise((r) => setTimeout(r, 3000 * tentativa));
    ({ status, data } = await requestJson<{ access_token: string; expires_in: number; error?: string }>({
      method: 'POST',
      path: '/oauth/v2/token',
      body,
      contentType: 'application/x-www-form-urlencoded',
      cred,
    }));
    if (status !== 429) break;
    // Outro servidor pode ter pegado um token enquanto esperávamos.
    const outro = await lerTokenBanco(chaveCache);
    if (outro) {
      tokenCache.set(chaveCache, outro);
      return outro.token;
    }
  }
  if (status !== 200 || !data.access_token) {
    throw new Error(`Inter OAuth erro (${status}): ${JSON.stringify(data)}`);
  }

  const expiraEm = Date.now() + (data.expires_in - 60) * 1000;
  tokenCache.set(chaveCache, { token: data.access_token, expiraEm });
  await gravarTokenBanco(chaveCache, data.access_token, expiraEm);
  return data.access_token;
}

/** Busca o extrato bruto da API (sem transformar em lancamento_banco). */
export async function buscarExtratoInter(
  cred: InterCredenciais,
  dataInicio: string,
  dataFim: string,
): Promise<InterTransacao[]> {
  const token = await getAccessToken(cred);
  const { status, data } = await requestJson<{ transacoes?: InterTransacao[]; title?: string }>({
    method: 'GET',
    path: `/banking/v2/extrato?dataInicio=${dataInicio}&dataFim=${dataFim}`,
    authorization: `Bearer ${token}`,
    cred,
  });
  if (status !== 200) {
    throw new Error(`Inter extrato erro (${status}): ${JSON.stringify(data)}`);
  }
  return data.transacoes ?? [];
}

/** Transação do extrato completo (GET /banking/v2/extrato/completo): igual à
 *  do extrato simples + `detalhes` (quem recebeu, chave, endToEnd...). O
 *  formato de `detalhes` muda por tipo de transação, por isso fica solto. */
export interface InterTransacaoCompleta {
  idTransacao?: string;
  dataInclusao?: string;
  dataTransacao?: string; // YYYY-MM-DD
  tipoTransacao?: string;
  tipoOperacao?: 'C' | 'D';
  valor?: string | number;
  titulo?: string;
  descricao?: string;
  detalhes?: Record<string, unknown>;
}

/** Extrato completo do período (todas as páginas). Só leitura (extrato.read). */
export async function buscarExtratoCompletoInter(
  cred: InterCredenciais,
  dataInicio: string,
  dataFim: string,
): Promise<InterTransacaoCompleta[]> {
  const token = await getAccessToken(cred);
  const todas: InterTransacaoCompleta[] = [];
  for (let pagina = 0; pagina < 20; pagina++) {
    const { status, data } = await requestJson<{ transacoes?: InterTransacaoCompleta[]; totalPaginas?: number }>({
      method: 'GET',
      path: `/banking/v2/extrato/completo?dataInicio=${dataInicio}&dataFim=${dataFim}&pagina=${pagina}&tamanhoPagina=1000`,
      authorization: `Bearer ${token}`,
      timeoutMs: 30_000,
      cred,
    });
    if (status !== 200) throw new Error(`Inter extrato completo erro (${status}): ${JSON.stringify(data).slice(0, 300)}`);
    todas.push(...(data.transacoes ?? []));
    if (!data.totalPaginas || pagina + 1 >= data.totalPaginas) break;
  }
  return todas;
}

/** PDF oficial do extrato do período, gerado pelo Inter
 *  (GET /banking/v2/extrato/exportar → { pdf: base64 }). */
export async function exportarExtratoPdfInter(
  cred: InterCredenciais,
  dataInicio: string,
  dataFim: string,
): Promise<Buffer> {
  const token = await getAccessToken(cred);
  const { status, data } = await requestJson<{ pdf?: string }>({
    method: 'GET',
    path: `/banking/v2/extrato/exportar?dataInicio=${dataInicio}&dataFim=${dataFim}`,
    authorization: `Bearer ${token}`,
    timeoutMs: 45_000,
    cred,
  });
  if (status !== 200 || !data.pdf) {
    throw new Error(`Inter extrato PDF erro (${status}): ${JSON.stringify(data).slice(0, 300)}`);
  }
  return Buffer.from(data.pdf, 'base64');
}

/**
 * Saldo da conta no fim do dia `data` (GET /banking/v2/saldo, mesmo escopo do
 * extrato). Devolve o disponível, ou null se o banco não responder o campo.
 */
export async function buscarSaldoInter(cred: InterCredenciais, data: string): Promise<number | null> {
  const token = await getAccessToken(cred);
  const { status, data: r } = await requestJson<{ disponivel?: number | string }>({
    method: 'GET',
    path: `/banking/v2/saldo?dataSaldo=${data}`,
    authorization: `Bearer ${token}`,
    cred,
  });
  if (status !== 200) throw new Error(`Inter saldo erro (${status}): ${JSON.stringify(r)}`);
  const n = Number(r.disponivel);
  return Number.isFinite(n) ? n : null;
}

/** Saldo de AGORA da conta (GET /banking/v2/saldo sem data). */
export interface InterSaldoAtual {
  /** O que dá pra gastar agora. Não inclui o limite (cheque especial). */
  disponivel: number;
  bloqueadoCheque: number | null;
  bloqueadoJudicialmente: number | null;
  bloqueadoAdministrativo: number | null;
  limite: number | null;
}

/** Não deu pra ler o saldo (status 0 = sem resposta / timeout). */
export class InterSaldoErro extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

/**
 * Saldo de agora (antes de mandar Pix — pedido do dono 22/10/2026). Mesmo
 * escopo do extrato (extrato.read). Lança `InterSaldoErro` se o banco não
 * responder em `timeoutMs`, responder fora do 200 ou sem o campo disponível:
 * quem chama NÃO manda o Pix nesse caso.
 */
export async function consultarSaldoAtualInter(cred: InterCredenciais, timeoutMs = 15_000): Promise<InterSaldoAtual> {
  const num = (v: unknown) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const buscar = async (): Promise<InterSaldoAtual> => {
    let token: string;
    try {
      token = await getAccessToken(cred);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const st = Number(/\((\d{3})\)/.exec(msg)?.[1] ?? 0);
      throw new InterSaldoErro(`Inter saldo: token recusado. ${msg}`.slice(0, 500), st);
    }
    let resp: { status: number; data: Record<string, unknown> };
    try {
      resp = await requestJson<Record<string, unknown>>({
        method: 'GET',
        path: '/banking/v2/saldo',
        authorization: `Bearer ${token}`,
        timeoutMs,
        cred,
      });
    } catch (e) {
      throw new InterSaldoErro(`Inter saldo: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500), 0);
    }
    if (resp.status !== 200) {
      throw new InterSaldoErro(`Inter saldo erro (${resp.status}): ${JSON.stringify(resp.data)}`.slice(0, 500), resp.status);
    }
    const disponivel = num(resp.data.disponivel);
    if (disponivel === null) {
      throw new InterSaldoErro(`Inter saldo: resposta sem o campo disponível: ${JSON.stringify(resp.data)}`.slice(0, 500), 200);
    }
    return {
      disponivel,
      bloqueadoCheque: num(resp.data.bloqueadoCheque),
      bloqueadoJudicialmente: num(resp.data.bloqueadoJudicialmente),
      bloqueadoAdministrativo: num(resp.data.bloqueadoAdministrativo),
      limite: num(resp.data.limite),
    };
  };
  // O token não tem timeout próprio: o limite vale pra conta toda.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limite = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new InterSaldoErro('Inter saldo: sem resposta (timeout)', 0)), timeoutMs + 2_000);
  });
  try {
    return await Promise.race([buscar(), limite]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Pagamento de boleto/convênio feito ou agendado pela conta (GET /banking/v2/pagamento). */
export interface InterPagamento {
  codigoTransacao: string;
  nsu?: string;
  codigoBarra?: string;
  tipo?: string;
  dataVencimentoDigitada?: string; // YYYY-MM-DD
  dataVencimentoTitulo?: string; // YYYY-MM-DD
  dataInclusao?: string; // DD/MM/YYYY HH:mm:ss
  dataPagamento?: string; // YYYY-MM-DD
  valorPago?: number;
  valorNominal?: number;
  statusPagamento?: string; // REALIZADO, CANCELADO, AGENDADO, ...
  cpfCnpjBeneficiario?: string;
  nomeBeneficiario?: string;
  /** Autenticação bancária (a mesma do comprovante do app) */
  autenticacao?: string;
}

/** Boletos pagos ou agendados no período. Só leitura (pagamento-boleto.read). */
export async function buscarPagamentosInter(
  cred: InterCredenciais,
  dataInicio: string,
  dataFim: string,
): Promise<InterPagamento[]> {
  const token = await getAccessToken(cred, 'pagamento-boleto.read');
  const { status, data } = await requestJson<InterPagamento[] | { title?: string }>({
    method: 'GET',
    path: `/banking/v2/pagamento?dataInicio=${dataInicio}&dataFim=${dataFim}`,
    authorization: `Bearer ${token}`,
    cred,
  });
  if (status !== 200 || !Array.isArray(data)) {
    throw new Error(`Inter pagamentos erro (${status}): ${JSON.stringify(data)}`);
  }
  return data;
}

// ---------------------------------------------------------------------------
// Pagamento Pix (20/10/2026 — tela Pedidos a pagar por Pix). Escopos
// pagamento-pix.write / pagamento-pix.read, na integração de pagamentos
// (INTER_*_PAG_*). Contrato conferido no SDK oficial do Inter (pj-sdk-python):
// POST /banking/v2/pix e GET /banking/v2/pix/{codigoSolicitacao}.

export interface InterPixIncluirResposta {
  tipoRetorno?: string; // PROCESSADO | APROVACAO | AGENDADO
  codigoSolicitacao?: string;
  endToEndId?: string;
  dataPagamento?: string;
  dataOperacao?: string;
  codigoAgendamento?: string;
  [k: string]: unknown;
}

/** Erro de quando o Inter recusou com certeza (4xx) — nenhum dinheiro saiu. */
export class InterPixRecusado extends Error {
  constructor(
    message: string,
    public status: number,
    public detalhe: unknown,
  ) {
    super(message);
  }
}

/**
 * Descrição do Pix dentro do limite do Inter (dono 09/12/2026: "A descrição
 * informada não pode ser maior que 140 caracteres [PIXP72]" no repasse da Mar
 * pra E.B.). O texto já era cortado em 140 letras, mas o banco conta mais que
 * isso quando tem "—", "º", acento: tira os acentos, troca os sinais por
 * ASCII e corta em 140 bytes, com folga.
 */
export function descricaoPixInter(texto: string): string {
  const ascii = texto
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[º°]/g, 'o')
    .replace(/ª/g, 'a')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  // 10/12/2026: mesmo em ASCII com 140 letras exatas o Inter voltou a recusar
  // com PIXP72 (repasse da Mar pra E.B., 09/12 18:42, já com o corte acima no
  // ar). Os que passam têm até ~120. Corta em 100 pra ficar longe do limite.
  return ascii.slice(0, 100).trim();
}

/**
 * Motivo da recusa em português de gente, tirado do corpo que o Inter devolve
 * ({title, detail}) — em vez de jogar o JSON cru na tela. `foraDoAr` = o banco
 * de quem recebe está indisponível (PIXIF03): não é erro nosso nem do Inter,
 * é só tentar de novo mais tarde.
 */
export function motivoRecusaInter(e: InterPixRecusado): { texto: string; foraDoAr: boolean } {
  const d = (e.detalhe ?? null) as { title?: unknown; detail?: unknown } | null;
  const detail = d && typeof d.detail === 'string' ? d.detail.trim() : '';
  const title = d && typeof d.title === 'string' ? d.title.trim() : '';
  const texto = detail || title || e.message;
  const foraDoAr = /PIXIF03|institui[cç][aã]o indispon[ií]vel/i.test(`${title} ${detail}`);
  return { texto, foraDoAr };
}

/**
 * Manda o Pix pra uma chave. Lança `InterPixRecusado` quando o banco recusou
 * (4xx: nada saiu). Qualquer outro erro (rede, timeout, 5xx) é AMBÍGUO: o Pix
 * pode ter saído — quem chama trata como pendente, nunca como "não pagou".
 * `idempotencia` vai em x-id-idempotente: reenviar o mesmo id não paga 2x.
 */
export async function incluirPagamentoPixInter(
  cred: InterCredenciais,
  p: { valor: number; chave: string; descricao?: string; idempotencia: string },
): Promise<InterPixIncluirResposta> {
  let token: string;
  try {
    token = await getAccessToken(cred, 'pagamento-pix.write');
  } catch (e) {
    // Sem token nada foi enviado ao banco — é recusa certa.
    throw new InterPixRecusado(e instanceof Error ? e.message : String(e), 401, null);
  }
  const body = JSON.stringify({
    valor: p.valor.toFixed(2),
    ...(p.descricao ? { descricao: descricaoPixInter(p.descricao) } : {}),
    destinatario: { tipo: 'CHAVE', chave: p.chave },
  });
  const { status, data } = await requestJson<InterPixIncluirResposta>({
    method: 'POST',
    path: '/banking/v2/pix',
    body,
    authorization: `Bearer ${token}`,
    headers: { 'x-id-idempotente': p.idempotencia },
    timeoutMs: 45_000,
    cred,
  });
  // 408 (timeout) e 409 (duplicado) não garantem que nada saiu: ficam ambíguos.
  if (status >= 400 && status < 500 && status !== 408 && status !== 409) {
    throw new InterPixRecusado(`Inter recusou o Pix (${status}): ${JSON.stringify(data).slice(0, 500)}`, status, data);
  }
  if (status < 200 || status >= 300) {
    throw new Error(`Inter Pix resposta ${status}: ${JSON.stringify(data).slice(0, 500)}`);
  }
  return data;
}

/**
 * Pix pra uma CONTA do próprio Inter (agência 0001 + conta), sem chave — folha
 * semanal liberada pra Pix (dono 14/11/2026). Contrato da documentação do Inter
 * (developers.inter.co → Pix Pagamento → "dadosBancarios"): destinatario com
 * tipo DADOS_BANCARIOS, nome, contaCorrente, tipoConta, cpfCnpj, agencia e
 * instituicaoFinanceira.ispb. Mesmos erros de `incluirPagamentoPixInter`.
 */
export async function incluirPagamentoPixInterConta(
  cred: InterCredenciais,
  p: { valor: number; nome: string; cpfCnpj: string; conta: string; descricao?: string; idempotencia: string },
): Promise<InterPixIncluirResposta> {
  let token: string;
  try {
    token = await getAccessToken(cred, 'pagamento-pix.write');
  } catch (e) {
    throw new InterPixRecusado(e instanceof Error ? e.message : String(e), 401, null);
  }
  const body = JSON.stringify({
    valor: p.valor.toFixed(2),
    ...(p.descricao ? { descricao: descricaoPixInter(p.descricao) } : {}),
    destinatario: {
      tipo: 'DADOS_BANCARIOS',
      nome: p.nome.slice(0, 100),
      contaCorrente: p.conta.replace(/\D/g, ''),
      tipoConta: 'CONTA_CORRENTE',
      cpfCnpj: p.cpfCnpj.replace(/\D/g, ''),
      agencia: '0001',
      instituicaoFinanceira: { ispb: '00416968' }, // Banco Inter
    },
  });
  const { status, data } = await requestJson<InterPixIncluirResposta>({
    method: 'POST',
    path: '/banking/v2/pix',
    body,
    authorization: `Bearer ${token}`,
    headers: { 'x-id-idempotente': p.idempotencia },
    timeoutMs: 45_000,
    cred,
  });
  if (status >= 400 && status < 500 && status !== 408 && status !== 409) {
    throw new InterPixRecusado(`Inter recusou o Pix (${status}): ${JSON.stringify(data).slice(0, 500)}`, status, data);
  }
  if (status < 200 || status >= 300) {
    throw new Error(`Inter Pix resposta ${status}: ${JSON.stringify(data).slice(0, 500)}`);
  }
  return data;
}

// ---------------------------------------------------------------------------
// Conta de consumo / boleto fora do DDA (23/11/2026 — tela Pagar conta).
// Contrato do SDK oficial do Inter (pj-sdk-python, banking):
//  - POST /banking/v2/pagamento (escopo pagamento-boleto.write): body
//    {codBarraLinhaDigitavel, valorPagar, dataPagamento, dataVencimento,
//    cpfCnpjBeneficiario} → {quantidadeAprovadores, statusPagamento,
//    codigoTransacao, dataAgendamento}.
//  - GET /banking/v2/pagamento?dataInicio&dataFim&codBarraLinhaDigitavel
//    &codigoTransacao (pagamento-boleto.read).
//  - Pix copia-e-cola: POST /banking/v2/pix com destinatario
//    {tipo: 'PIX_COPIA_E_COLA', pixCopiaECola}.
// Mesma regra de erro do Pix: 4xx (fora 408/409) = recusa certa, nada saiu;
// o resto é AMBÍGUO e quem chama deixa pendente pra conferir.

export interface InterBoletoIncluirResposta {
  quantidadeAprovadores?: number;
  dataAgendamento?: string;
  statusPagamento?: string; // REALIZADO | AGUARDANDO_APROVACAO | AGENDADO ...
  codigoTransacao?: string;
  [k: string]: unknown;
}

export async function incluirPagamentoBoletoInter(
  cred: InterCredenciais,
  p: {
    codigo: string;
    valor: number;
    dataPagamento: string; // YYYY-MM-DD
    dataVencimento?: string | null; // YYYY-MM-DD
    cpfCnpjBeneficiario?: string | null;
    idempotencia: string;
  },
): Promise<InterBoletoIncluirResposta> {
  let token: string;
  try {
    token = await getAccessToken(cred, 'pagamento-boleto.write');
  } catch (e) {
    throw new InterPixRecusado(e instanceof Error ? e.message : String(e), 401, null);
  }
  const body = JSON.stringify({
    codBarraLinhaDigitavel: p.codigo.replace(/\D/g, ''),
    valorPagar: Number(p.valor.toFixed(2)),
    dataPagamento: p.dataPagamento,
    ...(p.dataVencimento ? { dataVencimento: p.dataVencimento } : {}),
    ...(p.cpfCnpjBeneficiario ? { cpfCnpjBeneficiario: p.cpfCnpjBeneficiario.replace(/\D/g, '') } : {}),
  });
  const { status, data } = await requestJson<InterBoletoIncluirResposta>({
    method: 'POST',
    path: '/banking/v2/pagamento',
    body,
    authorization: `Bearer ${token}`,
    headers: { 'x-id-idempotente': p.idempotencia },
    timeoutMs: 45_000,
    cred,
  });
  if (status >= 400 && status < 500 && status !== 408 && status !== 409) {
    throw new InterPixRecusado(`Inter recusou o pagamento (${status}): ${JSON.stringify(data).slice(0, 500)}`, status, data);
  }
  if (status < 200 || status >= 300) {
    throw new Error(`Inter pagamento resposta ${status}: ${JSON.stringify(data).slice(0, 500)}`);
  }
  return data;
}

/** Pagamentos de boleto filtrados por código de barras e/ou codigoTransacao. */
export async function buscarPagamentoBoletoInter(
  cred: InterCredenciais,
  f: { dataInicio: string; dataFim: string; codigoBarras?: string; codigoTransacao?: string },
): Promise<InterPagamento[]> {
  const token = await getAccessToken(cred, 'pagamento-boleto.read');
  const q = new URLSearchParams({ dataInicio: f.dataInicio, dataFim: f.dataFim });
  if (f.codigoBarras) q.set('codBarraLinhaDigitavel', f.codigoBarras);
  if (f.codigoTransacao) q.set('codigoTransacao', f.codigoTransacao);
  const { status, data } = await requestJson<InterPagamento[] | { title?: string }>({
    method: 'GET',
    path: `/banking/v2/pagamento?${q.toString()}`,
    authorization: `Bearer ${token}`,
    timeoutMs: 30_000,
    cred,
  });
  if (status !== 200 || !Array.isArray(data)) {
    throw new Error(`Inter consulta pagamento erro (${status}): ${JSON.stringify(data).slice(0, 500)}`);
  }
  return data;
}

/**
 * Pagamentos de boleto num período longo, em janelas de até 30 dias e sem
 * filtro de código no Inter (período longo/futuro + codBarraLinhaDigitavel deu
 * 400 "semanticamente errada" na Lelis, 23/11/2026 — as telas que funcionam
 * consultam ≤30 dias até hoje). O passado é obrigatório (erro sobe); o futuro
 * (agendados) é melhor-esforço. Quem chama filtra pelo código aqui.
 */
export async function buscarPagamentosBoletoJanelas(
  cred: InterCredenciais,
  f: { dataInicio: string; dataFim: string; futuroAte?: string },
): Promise<InterPagamento[]> {
  const dia = 86_400_000;
  const toMs = (ymd: string) => Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10)));
  const toYmd = (ms: number) => new Date(ms).toISOString().slice(0, 10); // calendário puro (UTC)
  const janelas = (ini: string, fim: string): Array<[string, string]> => {
    const out: Array<[string, string]> = [];
    for (let a = toMs(ini); a <= toMs(fim); a += 30 * dia) out.push([toYmd(a), toYmd(Math.min(a + 29 * dia, toMs(fim)))]);
    return out;
  };
  const vistos = new Map<string, InterPagamento>();
  const add = (l: InterPagamento[]) => l.forEach((p, i) => vistos.set(p.codigoTransacao ?? `${p.codigoBarra}-${i}`, p));
  for (const [a, b] of janelas(f.dataInicio, f.dataFim)) add(await buscarPagamentosInter(cred, a, b));
  if (f.futuroAte && f.futuroAte > f.dataFim) {
    for (const [a, b] of janelas(toYmd(toMs(f.dataFim) + dia), f.futuroAte)) {
      try {
        add(await buscarPagamentosInter(cred, a, b));
      } catch {
        /* futuro não aceito pelo Inter — segue com o passado */
      }
    }
  }
  return [...vistos.values()];
}

/** O código do Inter (44 ou 48 dígitos) é o mesmo boleto? */
export function mesmoCodigoBoleto(codigoInter: string | null | undefined, ...nossos: Array<string | null | undefined>): boolean {
  const c = (codigoInter ?? '').replace(/\D/g, '');
  if (!c) return false;
  return nossos.some((n) => {
    const d = (n ?? '').replace(/\D/g, '');
    if (!d) return false;
    if (d === c) return true;
    // 48 (linha de convênio) → 44: tira o DV de cada bloco de 12
    const para44 = (x: string) => (x.length === 48 && x[0] === '8' ? [0, 1, 2, 3].map((b) => x.slice(b * 12, b * 12 + 11)).join('') : x);
    return para44(d) === para44(c);
  });
}

/** Status do pagamento de boleto → nosso. */
export function classificarStatusBoletoInter(s: string | undefined | null): 'PAGO' | 'ERRO' | 'APROVACAO' | 'AGENDADO' | null {
  const v = (s ?? '').toUpperCase();
  if (['REALIZADO', 'PAGO', 'EFETIVADO', 'DEBITADO'].includes(v)) return 'PAGO';
  if (['CANCELADO', 'REPROVADO', 'EXPIRADO', 'FALHA', 'ERRO', 'RECUSADO', 'NAO_REALIZADO'].includes(v)) return 'ERRO';
  if (v.includes('APROVACAO')) return 'APROVACAO';
  if (v.includes('AGENDADO') || v === 'SCHEDULED') return 'AGENDADO';
  return null;
}

/** Pix copia-e-cola (o QR da conta de luz/água). Mesmos erros do Pix por chave. */
export async function incluirPagamentoPixCopiaColaInter(
  cred: InterCredenciais,
  p: { valor: number; pixCopiaECola: string; descricao?: string; idempotencia: string },
): Promise<InterPixIncluirResposta> {
  let token: string;
  try {
    token = await getAccessToken(cred, 'pagamento-pix.write');
  } catch (e) {
    throw new InterPixRecusado(e instanceof Error ? e.message : String(e), 401, null);
  }
  const body = JSON.stringify({
    valor: p.valor.toFixed(2),
    ...(p.descricao ? { descricao: descricaoPixInter(p.descricao) } : {}),
    destinatario: { tipo: 'PIX_COPIA_E_COLA', pixCopiaECola: p.pixCopiaECola.trim() },
  });
  const { status, data } = await requestJson<InterPixIncluirResposta>({
    method: 'POST',
    path: '/banking/v2/pix',
    body,
    authorization: `Bearer ${token}`,
    headers: { 'x-id-idempotente': p.idempotencia },
    timeoutMs: 45_000,
    cred,
  });
  if (status >= 400 && status < 500 && status !== 408 && status !== 409) {
    throw new InterPixRecusado(`Inter recusou o Pix (${status}): ${JSON.stringify(data).slice(0, 500)}`, status, data);
  }
  if (status < 200 || status >= 300) {
    throw new Error(`Inter Pix resposta ${status}: ${JSON.stringify(data).slice(0, 500)}`);
  }
  return data;
}

export interface InterPixConsulta {
  transacaoPix?: {
    status?: string;
    valor?: number | string;
    endToEnd?: string;
    codigoSolicitacao?: string;
    dataHoraMovimento?: string;
    dataHoraSolicitacao?: string;
    chave?: string;
    recebedor?: { nome?: string; cpfCnpj?: string; [k: string]: unknown };
    erros?: Array<{ codigoErro?: string; descricaoErro?: string; [k: string]: unknown }>;
  };
  historico?: unknown[];
  [k: string]: unknown;
}

/** Situação de um Pix enviado (pagamento-pix.read). */
export async function consultarPagamentoPixInter(cred: InterCredenciais, codigoSolicitacao: string): Promise<InterPixConsulta> {
  const token = await getAccessToken(cred, 'pagamento-pix.read');
  const { status, data } = await requestJson<InterPixConsulta>({
    method: 'GET',
    path: `/banking/v2/pix/${encodeURIComponent(codigoSolicitacao)}`,
    authorization: `Bearer ${token}`,
    timeoutMs: 30_000,
    cred,
  });
  if (status !== 200) throw new Error(`Inter consulta Pix erro (${status}): ${JSON.stringify(data).slice(0, 500)}`);
  return data;
}

/** Status do Inter → nosso: PAGO (dinheiro saiu), ERRO (não saiu) ou null (ainda pendente). */
export function classificarStatusPixInter(s: string | undefined | null): 'PAGO' | 'ERRO' | null {
  const v = (s ?? '').toUpperCase();
  if (['PAGO', 'PIX_PAGO', 'ENVIADO', 'PIX_ENVIADO', 'DEBITADO'].includes(v)) return 'PAGO';
  if (
    ['REPROVADO', 'EXPIRADO', 'CANCELADO', 'FALHA', 'CANCELADO_SEM_SALDO', 'NAO_DEBITADO', 'AGENDAMENTO_CANCELADO'].includes(v)
  )
    return 'ERRO';
  return null;
}

/**
 * A API de extrato do Inter NÃO devolve um id de transação estável (ao
 * contrário do CNAB, que tem). Gera um id determinístico por conteúdo +
 * posição de ocorrência (o array vem ordenado por data) — garante idempotência
 * ao re-buscar o mesmo período, e evita colidir 2 transações reais que por
 * coincidência têm mesma data/tipo/valor/descrição no mesmo dia.
 */
export function idTransacaoDeterministico(transacoes: InterTransacao[]): string[] {
  const ocorrencias = new Map<string, number>();
  return transacoes.map((t) => {
    const chave = `${t.dataEntrada}|${t.tipoOperacao}|${t.valor}|${t.descricao}`;
    const n = ocorrencias.get(chave) ?? 0;
    ocorrencias.set(chave, n + 1);
    const hash = crypto.createHash('sha1').update(chave).digest('hex').slice(0, 16);
    return `api:${hash}:${n}`;
  });
}

export type { InterTransacao };

/** Chamada autenticada à API Pix do Inter (cobrança/devolução), pro
 *  configurador de Pix por casa (10/11/2026). Exige integração com os escopos
 *  cob.write/cob.read/pix.write no Internet Banking. */
export async function chamarPixInter(
  cred: InterCredenciais,
  method: 'GET' | 'PUT',
  path: string,
  escopo: string,
  json?: unknown,
): Promise<{ status: number; data: any }> {
  const tk = await getAccessToken(cred, escopo);
  return requestJson<any>({
    method,
    path,
    cred,
    authorization: `Bearer ${tk}`,
    body: json !== undefined ? JSON.stringify(json) : undefined,
    timeoutMs: 20_000,
  });
}
