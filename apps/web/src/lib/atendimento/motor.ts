// Orquestracao do atendimento da Nina.
//
// Divisao com o webhook:
//  - registrarEntrada() roda ANTES do 200 (rapido, ~2 queries): guard de
//    fornecedor, upsert da conversa, insert da mensagem com dedupe. Garante
//    que nada se perde mesmo se o resto falhar.
//  - processarEntrada() roda DEPOIS do 200 (via after()): transcricao de
//    audio, debounce de mensagens picadas, IA, ferramentas, envio.

import { db, schema } from '@concilia/db';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { gerarResposta, NINA_SILENCIO, type MsgHistorico } from './ia';
import { enviarTexto, enviarAudio, marcarLidaComDigitando, baixarMidia } from './zap';
import { gerarAudioNina } from './voz';
import { transcreverAudio } from './transcrever';
import { avisarEquipe } from './avisos';
import { hojeBr, dateToBrYmd } from '@/lib/datas';
import {
  soCortesia,
  soAvisoDeChegada,
  estadoDaCasaDito,
  tirarFrasesJaDitas,
  quantoJaFoiDito,
  clienteDizQueJaTemReserva,
  clientePedeReservaNova,
} from './repeticao';
import { responsavelAchadosPerdidos, telefoneResponsavel } from './achados-perdidos';
import {
  consultarDisponibilidade,
  criarReservaWhatsApp,
  remarcarReservaWhatsApp,
  cancelarReservaWhatsApp,
  localizarReservaWhatsApp,
  corrigirTelefoneReservaWhatsApp,
  consultarEstornoWhatsApp,
  entrarListaEsperaWhatsApp,
  consultarFilaEsperaWhatsApp,
  consultarMesa,
} from './reservar';
import { consultarCardapio, FILIAL_TABUARA } from './cardapio';
import { medirOcupacaoHoje } from './ocupacao';
import { consultarPedidoDelivery } from './pedido-delivery';
import { consultarSupervisor } from './supervisor';
import { maiorJuncaoDeDuasMesas } from './grupo-mesa';
import { consultarMareTexto } from './mare';
import { consultarTempoTexto } from './clima';
import { consultarCotacoesFornecedor, cadastrarFornecedorProspect } from './fornecedor';
import { listarOpcoesOrcamento, gerarOrcamentoEvento, gerarOrcamentoEspaco } from './orcamento';
import { gerarOrcamentoTabuara } from './orcamento-tabuara';
import { criarValePresente } from '@/lib/vale-presente';
import { casasComAtendente, casasCitadas, acharCasa, linkPassagem, passagemRecebida, casasCobertas, acharCasaCoberta, type OutraCasa, type PassagemRecebida, type CasaCoberta } from './outras-casas';

const DEBOUNCE_MS = 6_000;
const HISTORICO_MAX = 30;

// RITMO HUMANO (pedido do Elison 16/08): resposta instantânea entrega robô.
// A conta é o TEMPO TOTAL desde que a mensagem chegou — o que o modelo já
// gastou pensando conta a favor, então resposta lenta não é punida duas vezes.
// Uma pessoa lê, pensa e digita: piso de 8s + ~45ms por caractere, teto de 20s
// (o webhook tem maxDuration 60).
const RITMO_PISO_MS = 8_000;
const RITMO_POR_CARACTERE_MS = 45;
const RITMO_TETO_MS = 20_000;
// O "escrevendo..." da Meta expira sozinho em ~25s: se ainda falta espera,
// renova antes de dormir pra bolinha não sumir no meio.
const DIGITANDO_VALIDADE_MS = 20_000;

export interface EntradaWebhook {
  phoneNumberId: string;
  filialId: string;
  telefone: string; // digitos com DDI (value.messages[].from)
  nomeCliente: string | null;
  waMessageId: string;
  tipo: string; // texto | audio | imagem | video | documento | outro
  corpo: string | null; // texto da mensagem (null p/ midia)
  mediaId: string | null;
}

export interface EntradaRegistrada {
  conversaId: string;
  mensagemId: string;
  deveResponder: boolean;
}

/** True se o telefone bate com algum fornecedor cadastrado (sufixo de 8
 *  digitos em fone principal/secundario, qualquer filial). */
async function ehFornecedor(telefone: string): Promise<boolean> {
  const suf = telefone.replace(/\D/g, '').slice(-8);
  if (suf.length < 8) return false;
  // Cadastro morto não vira guard: o telefone (21) 99329-1132 estava em TRÊS
  // fornecedores — um deles nomeado "*Excluído *Aldri Max" — e transformou um
  // cliente de verdade em "fornecedor" (caso Paulão Santana, 17/08).
  const rows = await db
    .select({ id: schema.fornecedor.id })
    .from(schema.fornecedor)
    .where(
      sql`coalesce(${schema.fornecedor.nome}, '') NOT ILIKE '%exclu%'
          AND (right(regexp_replace(coalesce(${schema.fornecedor.fonePrincipal}, ''), '\\D', '', 'g'), 8) = ${suf}
               OR right(regexp_replace(coalesce(${schema.fornecedor.foneSecundario}, ''), '\\D', '', 'g'), 8) = ${suf})`,
    )
    .limit(1);
  return rows.length > 0;
}

/** Persiste a mensagem recebida. Retorna null se for reentrega (dedupe). */
export async function registrarEntrada(e: EntradaWebhook): Promise<EntradaRegistrada | null> {
  const fornecedor = await ehFornecedor(e.telefone);

  const [conversa] = await db
    .insert(schema.atendimentoConversa)
    .values({
      filialId: e.filialId,
      telefone: e.telefone,
      nomeCliente: e.nomeCliente,
      status: fornecedor ? 'fornecedor' : 'bot',
      ultimaMsgClienteEm: sql`now()`,
      ultimaMsgEm: sql`now()`,
      naoLidas: 1,
    })
    .onConflictDoUpdate({
      target: [schema.atendimentoConversa.filialId, schema.atendimentoConversa.telefone],
      set: {
        nomeCliente: sql`COALESCE(NULLIF(excluded.nome_cliente, ''), ${schema.atendimentoConversa.nomeCliente})`,
        // encerrada reabre pro bot; humano/fornecedor ficam como estao
        status: sql`CASE WHEN ${schema.atendimentoConversa.status} = 'encerrada' THEN 'bot' ELSE ${schema.atendimentoConversa.status} END`,
        ultimaMsgClienteEm: sql`now()`,
        ultimaMsgEm: sql`now()`,
        naoLidas: sql`${schema.atendimentoConversa.naoLidas} + 1`,
        atualizadoEm: sql`now()`,
      },
    })
    .returning({ id: schema.atendimentoConversa.id, status: schema.atendimentoConversa.status });

  const inserted = await db
    .insert(schema.atendimentoMensagem)
    .values({
      conversaId: conversa.id,
      waMessageId: e.waMessageId,
      direcao: 'entrada',
      autor: 'cliente',
      tipo: e.tipo,
      corpo: e.corpo,
      mediaId: e.mediaId,
    })
    .onConflictDoNothing({ target: schema.atendimentoMensagem.waMessageId })
    .returning({ id: schema.atendimentoMensagem.id });

  if (inserted.length === 0) return null; // reentrega da Meta

  return {
    conversaId: conversa.id,
    mensagemId: inserted[0].id,
    // Fornecedor tambem recebe resposta (modo proprio: explica cotacao/pedido)
    deveResponder: conversa.status === 'bot' || conversa.status === 'fornecedor',
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// Fechos-muleta que o modelo insiste em colar no fim ("se precisar estou
// aqui!") — a regra do prompt segura ~80%; a tesoura garante os 100%.
// "Posso ajudar em mais algo?" também sai (04/10) — ver os dois últimos padrões.
const FECHOS_REPETITIVOS = [
  /\s*\b(se (você )?(precisar|quiser)|qualquer (coisa|dúvida)|caso (precise|queira))[^.!?\n]*[.!?…]*\s*$/i,
  /\s*\b(estou|estarei|fico) (aqui|à disposição|por aqui|a postos|sempre por aqui)[^.!?\n]*[.!?…]*\s*$/i,
  /\s*\bé só (chamar|avisar|me chamar|falar|mandar mensagem)[^.!?\n]*[.!?…]*\s*$/i,
  /\s*\bconte comigo[^.!?\n]*[.!?…]*\s*$/i,
  // "Mais alguma coisa em que eu possa ajudar?" / "Posso ajudar com mais alguma
  // coisa?" colado no fim de TODA resposta (pedido do Elison 04/10: entrega
  // que é IA e corta a conversa). Sai a frase final inteira.
  /(^|(?<=[.!?…\n]))\s*[^.!?…\n]*\b(mais alguma (coisa|d[úu]vida)|algo mais|mais algo|em que mais|no que mais)\b[^.!?…\n]*\b(ajud|auxili)[^.!?…\n]*[.!?…]*\s*$/i,
  /(^|(?<=[.!?…\n]))\s*[^.!?…\n]*\b(ajud|auxili)[^.!?…\n]*\b(mais alguma (coisa|d[úu]vida)|algo mais|mais algo|em mais nada)\b[^.!?…\n]*[.!?…]*\s*$/i,
];

// EMOJI (regra do Elison desde 08/08: emoji repetido entrega robô e "expulsa
// o cliente"). O prompt manda "padrão NENHUM, máx 1 por conversa" e mesmo
// assim saíram 4 numa conversa só (16/08) — então vira tesoura igual à do
// fecho-muleta: o texto sai limpo, a regra não depende do modelo lembrar.
const EMOJI_RE =
  /(\p{Extended_Pictographic}(️|‍\p{Extended_Pictographic})*|[☀-➿])/gu;

function contarEmojis(texto: string): number {
  return (texto.match(EMOJI_RE) ?? []).length;
}

/** Deixa no máximo `permitidos` emojis no texto (os primeiros); tira o resto
 *  junto com o espaço que sobra. */
function podarEmojis(texto: string, permitidos: number): string {
  let vistos = 0;
  const out = texto.replace(EMOJI_RE, (m) => (++vistos <= permitidos ? m : ''));
  return out.replace(/[ \t]{2,}/g, ' ').replace(/ +([.,!?…])/g, '$1').trim();
}

// MARKDOWN NÃO EXISTE NO WHATSAPP: o modelo insiste em **negrito** e em
// [texto](url), e o fornecedor lê isso cru (caso José Da Paixão, 17/08 —
// "**Cotação Nº 8:**" e "[Link para responder](https://...)"). O prompt manda
// não usar; a tesoura garante. Vira o markup do WhatsApp: *negrito*, _itálico_
// e link solto (que é o que o app transforma em clicável).
function limparMarkdown(texto: string): string {
  return texto
    .replace(/!\[[^\]]*\]\(([^)\s]+)[^)]*\)/g, '$1') // imagem -> url
    .replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, (_m, rotulo, url) => {
      // "[url](url)" ou rótulo que já é URL vira SÓ a url (caso Jackson,
      // 01/09: o link da cotação saiu duplicado com colchetes crus);
      // "[Link para responder](url)" vira só a url; rótulo informativo
      // vira "rótulo: url".
      const r = String(rotulo).trim();
      if (/^https?:\/\//i.test(r) || /^(link|clique|aqui|acesse|responder)/i.test(r)) return String(url);
      // Rótulo que é o próprio endereço sem o "https://" (20/11/2026: saía
      // "prainhabar.com/pt/cardapio: https://prainhabar.com/pt/cardapio").
      if (/^(www\.)?[\w-]+(\.[\w-]+)+(\/\S*)?$/i.test(r)) return String(url);
      return `${r}: ${url}`;
    })
    .replace(/\*\*\*([^*\n]+)\*\*\*/g, '*$1*')
    .replace(/\*\*([^*\n]+)\*\*/g, '*$1*')
    .replace(/(^|\s)__([^_\n]+)__(?=\s|$|[.,!?])/g, '$1*$2*')
    .replace(/(^|\n)\s{0,3}#{1,6}\s+/g, '$1') // "## Título" -> "Título"
    .replace(/(^|\n)\s{0,3}[*+]\s+/g, '$1- ') // bullet md -> traço simples
    .replace(/`{1,3}([^`\n]+)`{1,3}/g, '$1')
    .trim();
}

/** Segura a resposta até completar o tempo de "gente digitando", mantendo o
 *  "escrevendo..." vivo. Recebe quando a mensagem do cliente chegou. */
async function ritmoHumano(
  phoneNumberId: string,
  waMessageId: string,
  desde: number,
  texto: string,
  digitandoDesde: number,
): Promise<void> {
  const alvo = Math.min(RITMO_PISO_MS + texto.length * RITMO_POR_CARACTERE_MS, RITMO_TETO_MS);
  const falta = alvo - (Date.now() - desde);
  if (falta <= 0) return;
  if (Date.now() - digitandoDesde > DIGITANDO_VALIDADE_MS - falta) {
    void marcarLidaComDigitando(phoneNumberId, waMessageId);
  }
  await sleep(falta);
}

// Muletas inconfundíveis em QUALQUER posição da mensagem (não só no fim):
// "Se precisar de mais alguma coisa, estou aqui. Aproveitem o aniversário!"
// abria a mensagem com a muleta e a tesoura de fim não pegava (caso Gleice,
// 24/08). O padrão "se precisar/quiser..." sozinho NÃO entra aqui — "se
// quiser garantir uma mesa, posso reservar" é conteúdo legítimo.
const MULETAS_EM_QUALQUER_LUGAR = [
  /\b(estou|estarei|fico) (aqui|à disposição|por aqui|a postos|sempre por aqui)\b/i,
  /\bé só (chamar|avisar|me chamar|falar|mandar mensagem)\b/i,
  /\bconte comigo\b/i,
];

function limparFechoRepetitivo(texto: string): string {
  let out = texto.trim();
  for (let i = 0; i < 3; i++) {
    const antes = out;
    for (const p of FECHOS_REPETITIVOS) out = out.replace(p, '').trim();
    if (out === antes) break;
  }
  // Frase-muleta no MEIO/começo: derruba a frase inteira, preserva o resto.
  const frases = out.split(/(?<=[.!?…])\s+/);
  if (frases.length > 1) {
    const limpas = frases.filter((f) => !MULETAS_EM_QUALQUER_LUGAR.some((p) => p.test(f)));
    if (limpas.length > 0 && limpas.length < frases.length) out = limpas.join(' ').trim();
  }
  // A tesoura cortava o fecho e deixava o começo da frase pendurado:
  // "Se tiver alguma dúvida ou precisar de mais informações," (caso Paulão,
  // 17/08). Sobrou vírgula/conjunção no fim = a frase inteira vai junto.
  if (/[,;:]$|\b(e|ou|que|para|pra|de|com|se)$/i.test(out)) {
    const semOrfa = out.replace(/(^|[.!?…]\s+)[^.!?…]*$/, '$1').trim();
    if (semOrfa.length >= 10) out = semOrfa;
  }
  // Mensagem que É só o fecho: melhor mandar como veio do que mandar nada.
  return out.length >= 10 ? out : texto.trim();
}

/** Compara textos ignorando caixa, espaços, emojis e pontuação — pra pegar
 *  a Nina repetindo a MESMA mensagem que já mandou nesta conversa. */
function normalizarPraComparar(texto: string): string {
  return texto
    .toLowerCase()
    .replace(EMOJI_RE, '')
    .replace(/[.,!?…;:*_-]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Ao DEVOLVER a conversa pra Nina com pergunta do cliente sem resposta
 *  (última mensagem é 'entrada'), ela responde o pendente na hora — sem
 *  esperar o cliente escrever de novo. Chamada pelo PATCH do painel. */
export async function responderPendenteAposDevolucao(
  conversaId: string,
  /** forcar: a equipe acabou de ENSINAR a resposta — a Nina responde a última
   *  pergunta do cliente mesmo que depois dela já tenha saído a promessa de
   *  retorno. Sem isso, segue igual: só responde se a última for do cliente. */
  opcoes?: { forcar?: boolean },
): Promise<void> {
  console.log('[nina] retomada iniciada', conversaId);
  try {
    const [conversa] = await db
      .select()
      .from(schema.atendimentoConversa)
      .where(eq(schema.atendimentoConversa.id, conversaId))
      .limit(1);
    if (!conversa || conversa.status !== 'bot') return;

    let [ultima] = await db
      .select()
      .from(schema.atendimentoMensagem)
      .where(eq(schema.atendimentoMensagem.conversaId, conversaId))
      .orderBy(desc(schema.atendimentoMensagem.criadoEm))
      .limit(1);
    // Reação/figurinha por último (a Claudia mandou 👍 esperando o retorno):
    // quem pede resposta é a fala anterior dela — sem isso a retomada morria
    // no debounce e ninguém respondia.
    const soReacao = !!ultima && ultima.direcao === 'entrada' && (ultima.tipo === 'reacao' || ultima.tipo === 'figurinha');
    if (ultima && (soReacao || (opcoes?.forcar && ultima.direcao !== 'entrada'))) {
      const idPergunta = await ultimaEntradaQuePedeResposta(conversaId);
      if (idPergunta) {
        [ultima] = await db
          .select()
          .from(schema.atendimentoMensagem)
          .where(eq(schema.atendimentoMensagem.id, idPergunta))
          .limit(1);
      }
    }
    if (!ultima || ultima.direcao !== 'entrada') {
      console.log('[nina] retomada: nada pendente', conversaId);
      return;
    }

    const [numero] = await db
      .select()
      .from(schema.whatsappNumero)
      .where(
        and(
          eq(schema.whatsappNumero.filialId, conversa.filialId),
          eq(schema.whatsappNumero.atendenteAtivo, true),
        ),
      )
      .limit(1);
    if (!numero) return;

    console.log('[nina] retomada: processando', conversaId);
    await processarEntrada({
      retomada: true,
      registro: { conversaId, mensagemId: ultima.id, deveResponder: true },
      entrada: {
        phoneNumberId: numero.phoneNumberId,
        filialId: conversa.filialId,
        telefone: conversa.telefone,
        nomeCliente: conversa.nomeCliente,
        waMessageId: ultima.waMessageId ?? '',
        tipo: ultima.tipo,
        corpo: ultima.corpo,
        // corpo já traz a transcrição quando foi áudio — não re-baixa mídia
        mediaId: null,
      },
    });
  } catch (e) {
    // best-effort — devolver nunca pode falhar por causa disso
    console.error('[nina] retomada falhou:', e instanceof Error ? e.message : e);
  }
}

/** Id da última mensagem do cliente que PEDE resposta. Reação e figurinha
 *  ficam no transcript mas não disparam processarEntrada — se contassem aqui,
 *  um texto seguido de figurinha ficava sem resposta de ninguém. */
async function ultimaEntradaQuePedeResposta(conversaId: string): Promise<string | null> {
  const [ultima] = await db
    .select({ id: schema.atendimentoMensagem.id })
    .from(schema.atendimentoMensagem)
    .where(
      and(
        eq(schema.atendimentoMensagem.conversaId, conversaId),
        eq(schema.atendimentoMensagem.direcao, 'entrada'),
        sql`${schema.atendimentoMensagem.tipo} not in ('reacao', 'figurinha')`,
      ),
    )
    .orderBy(desc(schema.atendimentoMensagem.criadoEm))
    .limit(1);
  return ultima?.id ?? null;
}

/** Roda depois do 200: transcricao, debounce, IA, envio. Nunca lanca. */
export async function processarEntrada(params: {
  registro: EntradaRegistrada;
  entrada: EntradaWebhook;
  /** true quando a equipe DEVOLVEU a conversa com pergunta pendente — a Nina
   *  precisa RESOLVER agora (ferramentas), proibida de re-prometer retorno. */
  retomada?: boolean;
}): Promise<void> {
  const { registro, entrada } = params;
  try {
    // "lida" + digitando enquanto pensa (cosmetico, best-effort)
    const chegouEm = Date.now();
    void marcarLidaComDigitando(entrada.phoneNumberId, entrada.waMessageId);
    const digitandoDesde = Date.now();

    // Transcricao de audio em paralelo com o debounce
    const tarefas: Promise<unknown>[] = [sleep(DEBOUNCE_MS)];
    if (entrada.tipo === 'audio' && entrada.mediaId) {
      tarefas.push(
        (async () => {
          const midia = await baixarMidia(entrada.mediaId!);
          const texto = midia ? await transcreverAudio(midia.buffer, midia.mime) : null;
          if (texto) {
            await db
              .update(schema.atendimentoMensagem)
              .set({ corpo: texto })
              .where(eq(schema.atendimentoMensagem.id, registro.mensagemId));
          }
        })(),
      );
    }
    await Promise.all(tarefas);

    // Debounce: se chegou mensagem mais nova nessa conversa, quem responde e ela
    const ultimaId = await ultimaEntradaQuePedeResposta(registro.conversaId);
    if (!ultimaId || ultimaId !== registro.mensagemId) return;

    // Anti-duplicação: se há resposta da Nina recente (< 5s), cancel (outra
    // processarEntrada já respondeu — pode ser retomada simultânea).
    const [respostaSaida] = await db
      .select({ criadoEm: schema.atendimentoMensagem.criadoEm })
      .from(schema.atendimentoMensagem)
      .where(
        and(
          eq(schema.atendimentoMensagem.conversaId, registro.conversaId),
          eq(schema.atendimentoMensagem.direcao, 'saida'),
          sql`${schema.atendimentoMensagem.criadoEm} > now() - interval '5 seconds'`,
        ),
      )
      .orderBy(desc(schema.atendimentoMensagem.criadoEm))
      .limit(1);
    if (respostaSaida) {
      console.log(
        '[nina] cancel processamento duplicado (resposta já existe)',
        registro.conversaId,
      );
      return;
    }

    // Estado atual (pode ter mudado durante o debounce — equipe assumiu etc.)
    const [conversa] = await db
      .select()
      .from(schema.atendimentoConversa)
      .where(eq(schema.atendimentoConversa.id, registro.conversaId))
      .limit(1);
    if (!conversa || (conversa.status !== 'bot' && conversa.status !== 'fornecedor')) return;
    const modo: 'cliente' | 'fornecedor' = conversa.status === 'fornecedor' ? 'fornecedor' : 'cliente';

    const [config] = await db
      .select()
      .from(schema.atendimentoConfig)
      .where(eq(schema.atendimentoConfig.filialId, entrada.filialId))
      .limit(1);
    if (!config?.ativo) return;

    const [fil] = await db
      .select({ nome: schema.filial.nome, reservaConfig: schema.filial.reservaConfig })
      .from(schema.filial)
      .where(eq(schema.filial.id, entrada.filialId))
      .limit(1);
    const filialNome = fil?.nome ?? 'Prainha Bar';
    // Até quantas pessoas a Nina monta sozinha (duas maiores mesas de uma área
    // gratuita) — acima disso, grupo que só quer mesa vai pra equipe sem virar
    // conversa de evento (./grupo-mesa).
    const maxDuasMesas = maiorJuncaoDeDuasMesas(fil?.reservaConfig);

    // OCUPAÇÃO AO VIVO NO PROMPT (16/08): o corte dinâmico existia, mas só
    // dentro das ferramentas — e a Nina negou reserva de hoje pra um cliente
    // com a casa a 27% porque respondeu a regra escrita sem consultar nada.
    // Agora o estado real da casa entra em TODA resposta ao cliente, e ela
    // não precisa lembrar de chamar ferramenta pra saber que tem mesa vazia.
    let ocupacaoAgora: string | null = null;
    // A medição inteira (não só o texto): o aviso de chegada, mais abaixo,
    // precisa saber se a casa segue como a Nina já disse.
    let ocupacaoMedida: Awaited<ReturnType<typeof medirOcupacaoHoje>> = null;
    if (modo === 'cliente') {
      try {
        const oc = await medirOcupacaoHoje(entrada.filialId, fil?.reservaConfig);
        ocupacaoAgora = oc?.resumo ?? null;
        ocupacaoMedida = oc;
      } catch (e) {
        console.error('[nina] ocupacao ao vivo falhou:', e instanceof Error ? e.message : e);
      }
    }

    // VISÃO (pedido do Elison 02/09: "importante nina ler as imagens"): se o
    // cliente mandou IMAGEM nesta leva (últimos 10 min), baixa da Meta e anexa
    // na chamada do modelo — a Nina passa a VER comprovante, print, foto.
    // Best-effort: falha no download vira o placeholder de sempre.
    let imagem: { base64: string; mime: string } | null = null;
    // Imagem que chegou ANTES da última resposta da Nina já foi vista e
    // respondida: segue anexada (o cliente pode perguntar mais sobre ela), mas
    // com o recado de não explicar de novo — em 09/10 um "Otimoooo" e um
    // "Ótimo.." fizeram ela repetir o peixe e o AquaArena inteiros.
    let imagemJaRespondida = false;
    try {
      const [imgMsg] = await db
        .select({ mediaId: schema.atendimentoMensagem.mediaId, criadoEm: schema.atendimentoMensagem.criadoEm })
        .from(schema.atendimentoMensagem)
        .where(
          and(
            eq(schema.atendimentoMensagem.conversaId, registro.conversaId),
            eq(schema.atendimentoMensagem.direcao, 'entrada'),
            eq(schema.atendimentoMensagem.tipo, 'imagem'),
            sql`${schema.atendimentoMensagem.criadoEm} > now() - interval '10 minutes'`,
          ),
        )
        .orderBy(desc(schema.atendimentoMensagem.criadoEm))
        .limit(1);
      if (imgMsg?.mediaId) {
        const midia = await baixarMidia(imgMsg.mediaId);
        // 4MB de imagem = ~5,3MB em base64; acima disso não anexa (limite da API)
        if (midia && /^image\//.test(midia.mime) && midia.buffer.length <= 4 * 1024 * 1024) {
          imagem = { base64: midia.buffer.toString('base64'), mime: midia.mime };
          const [respostaDepois] = await db
            .select({ id: schema.atendimentoMensagem.id })
            .from(schema.atendimentoMensagem)
            .where(
              and(
                eq(schema.atendimentoMensagem.conversaId, registro.conversaId),
                eq(schema.atendimentoMensagem.direcao, 'saida'),
                eq(schema.atendimentoMensagem.autor, 'bot'),
                sql`${schema.atendimentoMensagem.criadoEm} > ${imgMsg.criadoEm.toISOString()}::timestamptz`,
              ),
            )
            .limit(1);
          imagemJaRespondida = !!respostaDepois;
        }
      }
    } catch (e) {
      console.error('[nina] falha ao baixar imagem pra visão:', e instanceof Error ? e.message : e);
    }

    const historicoRows = await db
      .select({
        direcao: schema.atendimentoMensagem.direcao,
        autor: schema.atendimentoMensagem.autor,
        tipo: schema.atendimentoMensagem.tipo,
        corpo: schema.atendimentoMensagem.corpo,
        criadoEm: schema.atendimentoMensagem.criadoEm,
      })
      .from(schema.atendimentoMensagem)
      .where(eq(schema.atendimentoMensagem.conversaId, registro.conversaId))
      .orderBy(desc(schema.atendimentoMensagem.criadoEm))
      .limit(HISTORICO_MAX);
    const historico: MsgHistorico[] = historicoRows.reverse();

    // NINA PERDIDA / REPETINDO (dono 20/11/2026: "repete frases, não está
    // sabendo o que está acontecendo"). Relendo as conversas do dia: o cliente
    // respondia só "Certo" / "Joia" / "Obrigado" e ela devolvia de novo a
    // resposta anterior inteira ("A casa está com mesa livre agora, então é só
    // chegar…", "Hoje não precisa reservar — a casa abre às 9h…"). A regra
    // contra isso já está no prompt e o modelo não obedece, porque o motor
    // reinjeta o ESTADO DA CASA em toda resposta e ele se sente obrigado a
    // falar dele. Então: a LEVA atual (o que o cliente mandou depois da última
    // fala nossa) só de cortesia + nenhuma pergunta nossa pendente = a resposta
    // sai SEM o estado da casa. Quem pergunta, pede ou responde uma pergunta
    // segue recebendo o estado ao vivo como antes (caso 16/08).
    const ultimaSaidaIdx = historico.map((m) => m.direcao).lastIndexOf('saida');
    const ultimaSaida = ultimaSaidaIdx >= 0 ? historico[ultimaSaidaIdx] : null;
    const leva = historico.slice(ultimaSaidaIdx + 1).filter((m) => m.direcao === 'entrada');
    const levaCorpos = leva.map((m) => (m.corpo ?? '').trim()).filter(Boolean);
    const levaTemMidia = leva.some(
      (m) => ['imagem', 'video', 'documento'].includes(m.tipo) || !(m.corpo ?? '').trim(),
    );
    const levaSoCortesia =
      modo === 'cliente' && leva.length > 0 && !levaTemMidia && levaCorpos.length > 0 && soCortesia(levaCorpos);
    const ultimaSaidaDeOutroDia =
      !!ultimaSaida?.criadoEm && dateToBrYmd(ultimaSaida.criadoEm) !== hojeBr();
    const cortesiaSemPergunta =
      levaSoCortesia && (!ultimaSaida || !(ultimaSaida.corpo ?? '').includes('?') || ultimaSaidaDeOutroDia);
    if (cortesiaSemPergunta && ocupacaoAgora) {
      console.log('[nina] leva só de cortesia — respondo sem o estado da casa', registro.conversaId);
      ocupacaoAgora = null;
    }

    // AVISO DE CHEGADA (dono 20/11/2026, relendo 30 conversas inteiras: "observe
    // como ela vem repetindo algumas coisas sem nexo"). "Ok / Estamos a caminho"
    // e "15 min / Obg / Bom dia" não são só cortesia, então o estado da casa
    // seguia entrando e ela devolvia a mesma frase dita 1 minuto antes ("A casa
    // está com mesas livres agora, então é só chegar e procurar a recepção…").
    // Mesmo remédio da cortesia — que zerou a paráfrase: 13 levas depois do
    // conserto de hoje, nenhuma repetida —, só que bem mais estreito. Vale só
    // quando TUDO isto é verdade:
    //   - a leva é SÓ aviso de que está vindo (sem pergunta, sem pedido);
    //   - a nossa última fala não tem pergunta esperando resposta;
    //   - a Nina JÁ falou do movimento pra esse cliente na última hora;
    //   - e a casa CONTINUA como ela disse: disse "mesa livre" e segue com
    //     espaço, ou disse "movimentada" e segue movimentada sem fila.
    // Casa fechada, ainda não aberta, fechando em menos de 1 h, fila na
    // recepção ou movimento que MUDOU = novidade: o estado entra como antes e
    // ela avisa. Primeira mensagem do dia e pedido junto do aviso ("segura a
    // mesa") também seguem iguais.
    const saidasDaUltimaHora = historico
      .filter((m) => m.direcao === 'saida' && !!m.criadoEm && Date.now() - m.criadoEm.getTime() < 60 * 60_000)
      .map((m) => m.corpo ?? '');
    const ditoDaCasa = estadoDaCasaDito(saidasDaUltimaHora);
    // Os avisos que valem mais que o movimento saem no texto do resumo
    // (lib/atendimento/ocupacao.ts): casa fechada, por abrir, perto de fechar, fila.
    const casaComoJaDito =
      !!ocupacaoMedida &&
      !ocupacaoMedida.antesDeAbrir &&
      !(ocupacaoMedida.esperaRecepcao ?? 0) &&
      !/FECHADA|AINDA NÃO ABRIU|FECHA às|FILA NA RECEPÇÃO|fila na recepção/.test(ocupacaoMedida.resumo) &&
      (ocupacaoMedida.casaTranquila ? ditoDaCasa === 'livre' : ditoDaCasa === 'cheia');
    const avisoDeChegadaJaRespondido =
      modo === 'cliente' &&
      !levaSoCortesia &&
      leva.length > 0 &&
      !levaTemMidia &&
      levaCorpos.length > 0 &&
      !!ultimaSaida &&
      !(ultimaSaida.corpo ?? '').includes('?') &&
      soAvisoDeChegada(levaCorpos) &&
      casaComoJaDito;
    if (avisoDeChegadaJaRespondido && ocupacaoAgora) {
      console.log('[nina] leva só de aviso de chegada — respondo sem repetir o estado da casa', registro.conversaId);
      ocupacaoAgora = null;
    }

    // RESERVAS QUE ESTE TELEFONE JÁ TEM (dono 20/11/2026). A Nina não sabia que
    // o cliente já tinha reserva: quem avisava do atraso ou pedia pra mudar o
    // horário era tratado como pedido novo, ou ouvia que a reserva "não foi
    // registrada" (Philipp, reserva das 11:00 feita pelo site). Agora as
    // reservas ativas do número entram no contexto. Best-effort: falhou, segue
    // como antes.
    let reservasDoTelefone: string | null = null;
    if (modo === 'cliente') {
      try {
        const suf = entrada.telefone.replace(/\D/g, '').slice(-8);
        if (suf.length === 8) {
          const rs = await db
            .select({
              data: sql<string>`${schema.reserva.data}::text`,
              hora: schema.reserva.hora,
              pessoas: schema.reserva.pessoas,
              area: schema.reserva.area,
              mesa: schema.reserva.mesa,
              status: schema.reserva.status,
              clienteNome: schema.reserva.clienteNome,
            })
            .from(schema.reserva)
            .where(
              and(
                eq(schema.reserva.filialId, entrada.filialId),
                sql`${schema.reserva.data} >= ${hojeBr()}::date`,
                sql`${schema.reserva.status} not in ('cancelada', 'no_show')`,
                sql`right(regexp_replace(${schema.reserva.clienteTelefone}, '\\D', '', 'g'), 8) = ${suf}`,
              ),
            )
            .orderBy(schema.reserva.data, schema.reserva.hora)
            .limit(5);
          if (rs.length > 0) {
            const hojeYmd = hojeBr();
            reservasDoTelefone = rs
              .map((r) => {
                const [, mm, dd] = String(r.data).split('-');
                const quando = r.data === hojeYmd ? `HOJE (${dd}/${mm})` : `${dd}/${mm}`;
                return `- ${quando} às ${r.hora ?? '?'}, ${r.pessoas ?? '?'} pessoa(s)${r.area ? `, ${r.area}` : ''}${r.mesa ? `, mesa ${r.mesa}` : ''}, em nome de ${r.clienteNome ?? '?'} (situação: ${r.status})`;
              })
              .join('\n');
          }
        }
      } catch (e) {
        console.error('[nina] reservas do telefone falhou:', e instanceof Error ? e.message : e);
      }
    }

    const numerosEquipe = config.numerosEquipe ?? [];

    // PASSAGEM ENTRE CASAS (14/10/2026): as outras casas com atendente própria
    // (pra passar o assunto de lá) e, se esta pessoa chegou pelo link de uma
    // delas, o fim da conversa de lá. Best-effort: falhou, segue como antes.
    let outrasCasas: OutraCasa[] = [];
    let passagem: PassagemRecebida | null = null;
    if (modo === 'cliente') {
      try {
        [outrasCasas, passagem] = await Promise.all([
          casasComAtendente(entrada.filialId),
          passagemRecebida({ filialId: entrada.filialId, phoneNumberId: entrada.phoneNumberId, telefone: entrada.telefone }),
        ]);
      } catch (e) {
        console.error('[nina] passagem entre casas falhou:', e instanceof Error ? e.message : e);
      }
    }
    // Casa do grupo sem número próprio (Prainha Mar, 14/10/2026): o site dela
    // manda o WhatsApp pro número do Prainha Bar — a Nina atende com a base de
    // conhecimento de lá. Best-effort: falhou, segue como antes.
    let cobertas: CasaCoberta[] = [];
    if (modo === 'cliente' && /prainha bar/i.test(filialNome)) {
      try {
        cobertas = await casasCobertas(entrada.filialId, outrasCasas);
      } catch (e) {
        console.error('[nina] casas cobertas falhou:', e instanceof Error ? e.message : e);
      }
    }
    // Instagram de cada casa (dono 03/11/2026): pra quem pede foto/vídeo do
    // ambiente. Vem da ligação em /marketing (pista do @). Best-effort: falhou, segue sem.
    let instagrams: { filialNome: string; usuario: string }[] = [];
    if (modo === 'cliente') {
      try {
        const casas = [
          { filialId: entrada.filialId, filialNome },
          ...outrasCasas.map((c) => ({ filialId: c.filialId, filialNome: c.filialNome })),
          ...cobertas.map((c) => ({ filialId: c.filialId, filialNome: c.filialNome })),
        ];
        // O @ fica aberto na `pista` (o valor cifrado é o mesmo @).
        const linhas = await db
          .select({ filialId: schema.filialCredencial.filialId, pista: schema.filialCredencial.pista })
          .from(schema.filialCredencial)
          .where(
            and(
              inArray(schema.filialCredencial.filialId, [...new Set(casas.map((c) => c.filialId))]),
              eq(schema.filialCredencial.provedor, 'instagram'),
              eq(schema.filialCredencial.chave, 'usuario'),
            ),
          );
        const porFilial = new Map(linhas.map((l) => [l.filialId, (l.pista ?? '').trim().replace(/^@/, '')]));
        instagrams = casas
          .map((c) => ({ filialNome: c.filialNome, usuario: porFilial.get(c.filialId) ?? '' }))
          .filter((c) => /^[a-z0-9._]{2,30}$/i.test(c.usuario))
          .filter((c, i, arr) => c.usuario && arr.findIndex((x) => x.filialNome === c.filialNome) === i);
      } catch (e) {
        console.error('[nina] instagram das casas falhou:', e instanceof Error ? e.message : e);
      }
    }
    let passouPara: { casa: OutraCasa; link: string } | null = null;
    // Pix da taxa do Lounge criado pela Nina (31/10/2026): sai numa mensagem
    // SÓ com o código, depois da resposta — o cliente copia e cola inteiro.
    let pixLounge: string | null = null;

    let audioEnviado = false;
    const executores = {
      enviarAudioVoz: async (textoFala: string) => {
        const fala = (textoFala ?? '').trim();
        if (!fala) return 'Texto vazio — não enviei áudio. Responda por texto.';
        const buf = await gerarAudioNina(fala);
        if (!buf) return 'Não consegui gerar o áudio agora — responda por texto normal.';
        const env = await enviarAudio(entrada.phoneNumberId, entrada.telefone, buf);
        await db.insert(schema.atendimentoMensagem).values({
          conversaId: registro.conversaId,
          waMessageId: env.waMessageId,
          direcao: 'saida',
          autor: 'bot',
          tipo: 'audio',
          corpo: fala,
          statusEnvio: env.erro ? 'erro' : 'enviada',
          erro: env.erro ?? null,
        });
        if (env.erro) return `Falha ao enviar o áudio (${env.erro}) — responda por texto normal.`;
        audioEnviado = true;
        return 'ÁUDIO ENVIADO com a sua voz. Pode encerrar sem texto, ou complementar com UMA frase curta se fizer falta.';
      },
      registrarLead: async (dados: import('./ia').DadosLeadEvento) => {
        await db.insert(schema.eventoLead).values({
          filialId: entrada.filialId,
          conversaId: registro.conversaId,
          nome: dados.nome ?? conversa.nomeCliente,
          telefone: entrada.telefone,
          tipoEvento: dados.tipoEvento || null,
          dataEvento: dados.dataEvento,
          hora: dados.hora,
          pessoas: dados.pessoas,
          espaco: dados.espaco,
          observacoes: dados.observacoes,
        });
        void avisarEquipe(numerosEquipe, {
          motivo: `Novo lead de evento: ${dados.tipoEvento || 'evento'}`,
          nomeCliente: dados.nome ?? conversa.nomeCliente ?? 'sem nome',
          telefone: entrada.telefone,
          filial: filialNome,
        });
        return 'Lead registrado. Confirme ao cliente que a equipe vai entrar em contato pra fechar os detalhes.';
      },
      consultarDisponibilidade: (data: string) => consultarDisponibilidade(entrada.filialId, data, entrada.telefone),
      criarReserva: async (dados: import('./ia').DadosReservaMesa) => {
        const r = await criarReservaWhatsApp({
          filialId: entrada.filialId,
          filialNome,
          telefone: entrada.telefone,
          data: dados.data,
          hora: dados.hora,
          pessoas: dados.pessoas,
          area: dados.area,
          cpf: dados.cpf,
          nome: dados.nome,
          nomePerfil: conversa.nomeCliente,
          observacao: dados.observacao,
          pertoPassarela: dados.pertoPassarela,
        });
        // Lounge: o código do Pix não passa pelo modelo (ele encurta/quebra).
        const mPix = /\nPIX_LOUNGE: (\S+)\s*$/.exec(r);
        if (!mPix) return r;
        pixLounge = mPix[1];
        const [a, m, d] = String(dados.data ?? '').split('-');
        void avisarEquipe(numerosEquipe, {
          motivo: `Lounge reservado pela Nina — ${d}/${m}/${a} ${dados.hora}, ${dados.pessoas} pessoas. Pix da taxa enviado (aguardando pagamento)`,
          nomeCliente: dados.nome || conversa.nomeCliente || '-',
          telefone: entrada.telefone,
          filial: filialNome,
        }).catch(() => {});
        return r.slice(0, mPix.index);
      },
      consultarCardapio: (termo: string, casa?: string) => {
        // casa = outra casa que este número atende (Prainha Mar); não achou ou
        // sem casa = cardápio daqui, como sempre foi.
        const alvo = casa ? acharCasaCoberta(cobertas, casa) : null;
        return consultarCardapio(alvo?.filialId ?? entrada.filialId, termo);
      },
      listarOpcoesOrcamento: () => listarOpcoesOrcamento(entrada.filialId),
      gerarOrcamento: (dados: import('./ia').DadosOrcamentoEvento) =>
        gerarOrcamentoEvento({
          filialId: entrada.filialId,
          filialNome,
          telefone: entrada.telefone,
          // Nome vem SÓ do que o cliente escreveu (decisão do Elison 16/08):
          // o nome do perfil do WhatsApp é apelido ("Lucas Iphone", "duda",
          // "✨") e esse nome vai impresso no documento do orçamento. Faltou?
          // A Nina PERGUNTA — a ferramenta devolve a instrução de perguntar,
          // e o prompt proíbe desistir pra lead por causa disso.
          nomeCliente: dados.nomeCliente,
          espaco: dados.espaco,
          data: dados.data,
          hora: dados.hora,
          pessoas: dados.pessoas,
          entradas: dados.entradas,
          principais: dados.principais,
          massa: dados.massa,
          sobremesa: dados.sobremesa,
          bebidas: dados.bebidas,
          observacoes: dados.observacoes,
        }),
      // Terraço fechado + consumo por comanda (20/10/2026, caso Gabriella):
      // preço e entrada do cadastro de espaços desta casa.
      gerarOrcamentoEspaco: async (dados: import('./ia').DadosOrcamentoEspaco) => {
        const r = await gerarOrcamentoEspaco({
          filialId: entrada.filialId,
          filialNome,
          telefone: entrada.telefone,
          espacos: config.espacosEvento ?? [],
          nomeCliente: dados.nomeCliente,
          espaco: dados.espaco,
          data: dados.data,
          hora: dados.hora,
          pessoas: dados.pessoas,
          tipoEvento: dados.tipoEvento,
          observacoes: dados.observacoes,
        });
        // Lead de aluguel avisa a equipe (dono, 20/10/2026): a Nina segue
        // vendendo, mas um humano fica sabendo e acompanha o pagamento.
        if (/\/orcamento\//.test(r)) {
          const [a, m, d] = String(dados.data ?? '').split('-');
          void avisarEquipe(numerosEquipe, {
            motivo: `Aluguel do ${dados.espaco || 'Terraço'}: orçamento enviado — ${d}/${m}/${a}${dados.hora ? ` ${dados.hora}` : ''}, ${dados.pessoas} pessoas${dados.tipoEvento ? `, ${dados.tipoEvento}` : ''}`,
            nomeCliente: dados.nomeCliente || conversa.nomeCliente || '-',
            telefone: entrada.telefone,
            filial: filialNome,
          }).catch(() => {});
        }
        return r;
      },
      // Orçamento de evento da Tabuará (regra do dono 03/11/2026): espaço com
      // taxa de R$ 35 por lugar vazio + pacote por pessoa. Avisa a equipe.
      gerarOrcamentoTabuara: async (dados: import('./ia').DadosOrcamentoTabuara) => {
        const r = await gerarOrcamentoTabuara({
          filialId: entrada.filialId,
          filialNome,
          telefone: entrada.telefone,
          nomeCliente: dados.nomeCliente,
          espaco: dados.espaco,
          pacote: dados.pacote,
          data: dados.data,
          hora: dados.hora,
          pessoas: dados.pessoas,
          entradas: dados.entradas,
          principais: dados.principais,
          sobremesa: dados.sobremesa,
          tipoEvento: dados.tipoEvento,
          observacoes: dados.observacoes,
        });
        if (/\/orcamento\//.test(r)) {
          const [a, m, d] = String(dados.data ?? '').split('-');
          void avisarEquipe(numerosEquipe, {
            motivo: `Evento na Tabuará: orçamento enviado — ${d}/${m}/${a}${dados.hora ? ` ${dados.hora}` : ''}, ${dados.pessoas} pessoas, ${dados.espaco}, ${dados.pacote}${dados.tipoEvento ? `, ${dados.tipoEvento}` : ''}`,
            nomeCliente: dados.nomeCliente || conversa.nomeCliente || '-',
            telefone: entrada.telefone,
            filial: filialNome,
          }).catch(() => {});
        }
        return r;
      },
      // Vale-presente pré-pago (24/10/2026, caso Thai na Tabuará): menu do
      // cardápio + 10%, Pix e voucher QUITADO. Avisa a equipe (cartão/mesa).
      montarValePresente: async (dados: import('./ia').DadosValePresente) => {
        const r = await criarValePresente({
          filialId: entrada.filialId,
          filialNome,
          telefone: entrada.telefone,
          compradorNome: dados.nomeComprador || conversa.nomeCliente || 'Cliente',
          presenteados: dados.presenteados ?? undefined,
          mensagem: dados.mensagemCartao ?? undefined,
          observacao: dados.observacoes ?? undefined,
          data: dados.data ?? undefined,
          pessoas: dados.pessoas,
          itens: dados.itens,
          presenteadoTelefone: dados.whatsappPresenteado ?? undefined,
          presenteadoEmail: dados.emailPresenteado ?? undefined,
        });
        if (/\/presente\//.test(r)) {
          const total = /TOTAL (R\$\s?[\d.,]+)/.exec(r)?.[1] ?? '';
          void avisarEquipe(numerosEquipe, {
            motivo: `Vale-presente criado (aguardando Pix) — ${dados.pessoas} pessoas${dados.data ? `, ${dados.data.split('-').reverse().join('/')}` : ''}${total ? `, ${total}` : ''}${dados.presenteados ? `, para ${dados.presenteados}` : ''}${dados.mensagemCartao || dados.observacoes ? ' — tem CARTÃO pra imprimir' : ''}`,
            nomeCliente: dados.nomeComprador || conversa.nomeCliente || '-',
            telefone: entrada.telefone,
            filial: filialNome,
          }).catch(() => {});
        }
        return r;
      },
      consultarMesa: (numero: string) => consultarMesa(entrada.filialId, numero),
      // Pedido de delivery AO VIVO na loja (14/10/2026, caso Cíntya): procura
      // nesta casa e nas outras do grupo — o cliente do iFood acha o WhatsApp
      // pelo Instagram e nem sempre cai no número da casa do pedido.
      consultarPedidoDelivery: (dados: { numero: string | null; nome: string | null }) =>
        consultarPedidoDelivery({
          casas: [
            { filialId: entrada.filialId, filialNome },
            ...cobertas.map((c) => ({ filialId: c.filialId, filialNome: c.filialNome })),
            ...outrasCasas.map((c) => ({ filialId: c.filialId, filialNome: c.filialNome })),
          ],
          numero: dados.numero,
          nome: dados.nome,
          nomePerfil: conversa.nomeCliente,
          telefoneConversa: entrada.telefone,
        }),
      consultarMare: async (data: string) => consultarMareTexto(data),
      consultarTempo: async (data: string) => consultarTempoTexto(data),
      consultarCotacoesFornecedor: () => consultarCotacoesFornecedor(entrada.telefone),
      remarcarReserva: (dados: import('./ia').DadosRemarcarReserva) =>
        remarcarReservaWhatsApp({
          filialId: entrada.filialId,
          filialNome,
          telefone: entrada.telefone,
          dataAtual: dados.dataAtual,
          novaData: dados.novaData,
          novaHora: dados.novaHora,
          novasPessoas: dados.novasPessoas,
          novaArea: dados.novaArea,
          telefoneReserva: dados.telefoneReserva,
          cpfReserva: dados.cpfReserva,
          pertoPassarela: dados.pertoPassarela,
        }),
      cancelarReserva: (dados: { data: string | null; telefoneReserva: string | null; cpfReserva: string | null }) =>
        cancelarReservaWhatsApp({ filialId: entrada.filialId, telefone: entrada.telefone, ...dados }),
      localizarReserva: (dados: import('./ia').DadosLocalizarReserva) =>
        localizarReservaWhatsApp({ filialId: entrada.filialId, telefoneConversa: entrada.telefone, ...dados }),
      corrigirTelefoneReserva: (dados: { data: string | null; telefoneReserva: string | null; cpfReserva: string | null }) =>
        corrigirTelefoneReservaWhatsApp({ filialId: entrada.filialId, filialNome, telefone: entrada.telefone, ...dados }),
      consultarEstorno: () => consultarEstornoWhatsApp(entrada.filialId, entrada.telefone),
      // Fila de espera na recepção só existe no Prainha Bar (ocupacao.ts / painel /lista-espera).
      consultarFilaEspera:
        entrada.filialId === '7c5c66ce-cceb-4e89-9c6d-d0785255c4f9'
          ? (dados: { nome: string | null }) =>
              consultarFilaEsperaWhatsApp({ filialId: entrada.filialId, telefone: entrada.telefone, nome: dados.nome })
          : undefined,
      entrarListaEspera: (dados: { nome: string; pessoas: number; area: string | null }) =>
        entrarListaEsperaWhatsApp({ filialId: entrada.filialId, telefone: entrada.telefone, ...dados }),
      cadastrarFornecedor: async (dados: {
        empresa: string; produtos: string; vendedor: string | null; cnpj: string | null;
        email: string | null; cidade: string | null; telefoneContato: string | null;
      }) => {
        const r = await cadastrarFornecedorProspect({
          filialId: entrada.filialId,
          telefoneConversa: entrada.telefone,
          ...dados,
        });
        if (r.startsWith('FORNECEDOR CADASTRADO')) {
          void avisarEquipe(numerosEquipe, {
            motivo: `Novo fornecedor prospect: ${dados.empresa} (${dados.produtos})`,
            nomeCliente: dados.vendedor ?? conversa.nomeCliente ?? 'vendedor',
            telefone: entrada.telefone,
            filial: filialNome,
          });
        }
        return r;
      },
      passarParaOutraCasa: async (casa: string, resumo: string) => {
        const destino = acharCasa(outrasCasas, casa);
        if (!destino) {
          return `Não achei a casa "${casa}". As casas com atendente própria são: ${outrasCasas.map((c) => c.filialNome).join(', ') || 'nenhuma'}. Chame de novo com um desses nomes, ou responda com o que você sabe.`;
        }
        const link = linkPassagem(destino, filialNome, resumo);
        passouPara = { casa: destino, link };
        console.log('[nina] passagem', filialNome, '→', destino.filialNome, registro.conversaId);
        return `LINK PRONTO pra falar com ${destino.atendente}, do ${destino.filialNome}: ${link}\nNa resposta: diga com carinho que o ${destino.filialNome} tem atendimento próprio com ${destino.atendente}, cole o link EXATAMENTE como está (sem markdown, sem encurtar) e diga que é só tocar e mandar a mensagem que já vai escrita — ${destino.atendente} recebe o resumo e continua dali. NÃO transfira pra equipe por isso. Se a conversa tem assunto do ${filialNome} ainda aberto, siga com ele normalmente.`;
      },
      registrarAchadoPerdido: responsavelAchadosPerdidos(entrada.filialId)
        ? async (dados: { objeto: string; quando: string | null; onde: string | null; detalhes: string | null }) => {
            const resp = responsavelAchadosPerdidos(entrada.filialId)!;
            const descricao = [
              dados.objeto || 'objeto não informado',
              dados.detalhes,
              dados.onde ? `onde: ${dados.onde}` : null,
              dados.quando ? `quando: ${dados.quando}` : null,
            ]
              .filter(Boolean)
              .join(' · ');
            await db
              .update(schema.atendimentoConversa)
              .set({
                status: 'humano',
                motivoTransferencia: `Achados e perdidos (${resp.nome}): ${descricao}`.slice(0, 500),
                atualizadoEm: sql`now()`,
              })
              .where(eq(schema.atendimentoConversa.id, registro.conversaId));
            const telResp = await telefoneResponsavel(resp.funcionarioId);
            const destinos = [...new Set([...(telResp ? [telResp] : []), ...numerosEquipe])];
            void avisarEquipe(destinos, {
              motivo: `Achados e perdidos — ${resp.nome}: ${descricao}`,
              nomeCliente: conversa.nomeCliente ?? 'sem nome',
              telefone: entrada.telefone,
              filial: filialNome,
            });
            console.log('[nina] achados e perdidos', filialNome, registro.conversaId, telResp ? 'com telefone' : 'SEM telefone do responsável');
            const dig = telResp ? telResp.replace(/^55/, '') : '';
            const telFmt = dig.length === 11 ? `(${dig.slice(0, 2)}) ${dig.slice(2, 7)}-${dig.slice(7)}` : dig.length === 10 ? `(${dig.slice(0, 2)}) ${dig.slice(2, 6)}-${dig.slice(6)}` : '';
            const contato = telFmt
              ? ` Passe também o contato direto dele, EXATAMENTE assim: "WhatsApp do ${resp.nome}: ${telFmt}" — o cliente pode chamar ali se preferir.`
              : '';
            return `REGISTRADO e ${resp.nome}, que cuida dos achados e perdidos do ${filialNome}, foi avisado. Na resposta: diga com carinho que o ${resp.nome} já recebeu o recado, vai conferir se o objeto ficou aqui e responde por esta mesma conversa.${contato} Não garanta que foi encontrado e não transfira de novo.`;
          }
        : undefined,
      transferir: async (motivo: string, resumo: string) => {
        await db
          .update(schema.atendimentoConversa)
          .set({
            status: 'humano',
            motivoTransferencia: `${motivo}${resumo ? ` — ${resumo}` : ''}`.slice(0, 500),
            atualizadoEm: sql`now()`,
          })
          .where(eq(schema.atendimentoConversa.id, registro.conversaId));
        // Parecer do supervisor (quando houve) vai junto no WhatsApp do aviso,
        // pra quem recebe já saber por que a Nina não resolveu sozinha.
        const sup = /Supervisor: (.+)$/.exec(resumo ?? '')?.[1]?.trim();
        void avisarEquipe(numerosEquipe, {
          motivo: sup ? `Transferência: ${motivo} | Supervisor: ${sup}` : `Transferência: ${motivo}`,
          nomeCliente: conversa.nomeCliente ?? 'sem nome',
          telefone: entrada.telefone,
          filial: filialNome,
        });
        return 'Transferido. Avise o cliente, em uma frase gentil, que alguém da equipe já vai falar com ele por aqui mesmo.';
      },
      // Supervisor (dono 03/11/2026): antes de chamar a equipe, a dúvida vai
      // pro supervisor, que lê a base, a conversa e a ficha do cliente.
      consultarSupervisor: (dados: { motivo: string; resumo: string; systemNina: string; historico: MsgHistorico[] }) =>
        consultarSupervisor({
          filialId: entrada.filialId,
          filialNome,
          telefone: entrada.telefone,
          nomeAtendente: config.nomeAtendente,
          systemNina: dados.systemNina,
          historico: dados.historico,
          motivo: dados.motivo,
          resumo: dados.resumo,
        }),
    };

    let texto: string | null = null;
    let transferiu = false;
    let leadRegistrado = false;
    let usouFerramenta = false;
    let usouFerramentaComEfeito = false;
    let reservaCriada = false;
    let reservaLocalizada = false;
    try {
      let resposta;
      try {
        resposta = await gerarResposta({
          nomeAtendente: config.nomeAtendente,
          filialId: entrada.filialId,
          filialNome,
          persona: config.persona,
          conhecimento: config.conhecimento ?? [],
          espacos: config.espacosEvento ?? [],
          historico,
          executores,
          modo,
          ocupacaoAgora,
          maxDuasMesas,
          levaSoCortesia: cortesiaSemPergunta,
          levaSoAvisoDeChegada: avisoDeChegadaJaRespondido,
          reservasDoTelefone,
          nomePerfil: conversa.nomeCliente,
          retomada: params.retomada === true,
          perguntaPendente: params.retomada === true ? entrada.corpo : null,
          // Número dedicado (ex.: Tabuará próprio) se apresenta só como a
          // filial dele; o número histórico do Prainha Bar atende as duas.
          duasCasas: /prainha bar/i.test(filialNome),
          imagem,
          imagemJaRespondida,
          outrasCasas,
          casasCobertas: cobertas,
          passagem,
          instagrams,
        });
      } catch (e1) {
        console.error('[nina] geracao tentativa 1 falhou:', e1 instanceof Error ? e1.message : e1);
        // Pausa antes do retry: erro transitório do provedor (overload/rate
        // limit) repetido na mesma hora falha igual e o cliente ouve fallback.
        await sleep(3000);
        try {
        resposta = await gerarResposta({
          nomeAtendente: config.nomeAtendente,
          filialId: entrada.filialId,
          filialNome,
          persona: config.persona,
          conhecimento: config.conhecimento ?? [],
          espacos: config.espacosEvento ?? [],
          historico,
          executores,
          modo,
          ocupacaoAgora,
          maxDuasMesas,
          levaSoCortesia: cortesiaSemPergunta,
          levaSoAvisoDeChegada: avisoDeChegadaJaRespondido,
          reservasDoTelefone,
          nomePerfil: conversa.nomeCliente,
          retomada: params.retomada === true,
          perguntaPendente: params.retomada === true ? entrada.corpo : null,
          // Número dedicado (ex.: Tabuará próprio) se apresenta só como a
          // filial dele; o número histórico do Prainha Bar atende as duas.
          duasCasas: /prainha bar/i.test(filialNome),
          imagem,
          imagemJaRespondida,
          outrasCasas,
          casasCobertas: cobertas,
          passagem,
          instagrams,
        });
        } catch (e2) {
          // FAILOVER DE MOTOR (domingo 06/09: 8 falhas em rajada no pico —
          // limite do provedor): a 3ª tentativa roda no OUTRO provedor.
          const primario = process.env.ATENDIMENTO_MODELO || 'gpt-4o';
          const alternativo = primario.startsWith('claude') ? 'gpt-4o' : 'claude-sonnet-5';
          console.error('[nina] tentativa 2 falhou, failover pra', alternativo, ':', e2 instanceof Error ? e2.message : e2);
          resposta = await gerarResposta({
            nomeAtendente: config.nomeAtendente,
            filialId: entrada.filialId,
            filialNome,
            persona: config.persona,
            conhecimento: config.conhecimento ?? [],
            espacos: config.espacosEvento ?? [],
            historico,
            executores,
            modo,
            ocupacaoAgora,
            maxDuasMesas,
            levaSoCortesia: cortesiaSemPergunta,
            levaSoAvisoDeChegada: avisoDeChegadaJaRespondido,
            reservasDoTelefone,
            nomePerfil: conversa.nomeCliente,
            retomada: params.retomada === true,
            perguntaPendente: params.retomada === true ? entrada.corpo : null,
            duasCasas: /prainha bar/i.test(filialNome),
            imagem,
            imagemJaRespondida,
            forcarModelo: alternativo,
            outrasCasas,
            casasCobertas: cobertas,
            passagem,
            instagrams,
          });
        }
      }
      texto = resposta.texto;
      transferiu = resposta.transferiu;
      leadRegistrado = resposta.leadRegistrado;
      usouFerramenta = resposta.usouFerramenta === true;
      usouFerramentaComEfeito = resposta.usouFerramentaComEfeito === true;
      reservaCriada = resposta.reservaCriada === true;
      reservaLocalizada = resposta.reservaLocalizada === true;
      // "VOU VERIFICAR" SEM VERIFICAR (dono, 14/11/2026, caso Laís): a Nina
      // prometeu "vou verificar a disponibilidade do Terraço" duas vezes sem
      // chamar ferramenta; a rede de promessa (abaixo) jogava pra humano e a
      // cliente parava ali, mesmo depois de "Devolver pra Nina". Antes de
      // desistir, UMA segunda geração com o rascunho recusado: consultar agora
      // e levar até o fechamento (orçamento/reserva). Só quando a promessa é
      // dela mesma (sem citar equipe/colega) e nada foi feito nesta rodada. Se
      // a segunda falhar ou prometer de novo, a rede de baixo age como sempre.
      if (
        modo === 'cliente' &&
        texto &&
        !transferiu &&
        !leadRegistrado &&
        !usouFerramentaComEfeito &&
        !reservaCriada &&
        /\bvou (verificar|confirmar|checar|consultar|conferir|ver)\b|j[aá] (te )?retorno/i.test(texto) &&
        !/\b(colega|equipe|time|algu[eé]m|pessoal|gerente|respons[aá]vel)\b/i.test(texto) &&
        // "Vou confirmar a reserva pra 4 pessoas, ok?" é pedir o sim — segue como está.
        !/\bvou (confirmar|fazer|marcar|criar|garantir) (a |sua |a sua )?reserva\b[^.!?\n]*\?/i.test(texto)
      ) {
        try {
          const refeita = await gerarResposta({
            nomeAtendente: config.nomeAtendente,
            filialId: entrada.filialId,
            filialNome,
            persona: config.persona,
            conhecimento: config.conhecimento ?? [],
            espacos: config.espacosEvento ?? [],
            historico,
            executores,
            modo,
            ocupacaoAgora,
            maxDuasMesas,
            levaSoCortesia: cortesiaSemPergunta,
            levaSoAvisoDeChegada: avisoDeChegadaJaRespondido,
            reservasDoTelefone,
            nomePerfil: conversa.nomeCliente,
            retomada: params.retomada === true,
            perguntaPendente: params.retomada === true ? entrada.corpo : null,
            duasCasas: /prainha bar/i.test(filialNome),
            imagem,
            imagemJaRespondida,
            outrasCasas,
            casasCobertas: cobertas,
            passagem,
            instagrams,
            rascunhoRecusado: texto,
          });
          if (refeita.texto?.trim() || refeita.transferiu) {
            console.log('[nina] rascunho "vou verificar" refeito', registro.conversaId);
            texto = refeita.texto;
            transferiu = refeita.transferiu;
            leadRegistrado = refeita.leadRegistrado;
            usouFerramenta = usouFerramenta || refeita.usouFerramenta === true;
            usouFerramentaComEfeito = refeita.usouFerramentaComEfeito === true;
            reservaCriada = refeita.reservaCriada === true;
            reservaLocalizada = reservaLocalizada || refeita.reservaLocalizada === true;
          }
        } catch (e) {
          console.error('[nina] refazer rascunho falhou:', e instanceof Error ? e.message : e);
        }
      }
      // RESPOSTA AUTOMÁTICA DE OUTRO NEGÓCIO (09/10/2026): convite nosso caiu
      // em número com saudação automática ("O Gprado Contabilidade agradece o
      // seu contato") e a Nina se apresentou e ofereceu reserva pro robô — 5
      // conversas numa tarde. Ela agora devolve o marcador e nada é enviado.
      // Só vale no começo da conversa (antes de qualquer resposta dela) e sem
      // ferramenta; fora disso o marcador é descartado e segue o fluxo normal.
      if (texto && texto.includes(NINA_SILENCIO)) {
        const jaFalou = historico.some((m) => m.direcao === 'saida');
        if (modo === 'cliente' && !jaFalou && !usouFerramenta && !transferiu && !leadRegistrado && !audioEnviado) {
          console.log('[nina] resposta automática de outro negócio — fico calada', registro.conversaId);
          return;
        }
        texto = texto.split(NINA_SILENCIO).join('').trim() || null;
      }
      // Sem texto E sem áudio enviado = fallback; áudio sozinho é resposta válida.
      if (!texto && !audioEnviado) {
        // "Só um minutinho" pela SEGUNDA vez = Nina travada de verdade: o
        // anti-papagaio suprimia a repetição e o cliente ficava no VÁCUO
        // (Marcos Paulo esperou 40min falando sozinho, 28/08). Agora trava
        // repetida transfere pra equipe com aviso.
        const ultimaSaida = [...historico].reverse().find((m) => m.direcao === 'saida');
        if (!transferiu && ultimaSaida?.corpo?.includes('Só um minutinho')) {
          await executores
            .transferir('Nina sem resposta (2ª falha seguida)', 'A Nina não conseguiu gerar resposta duas vezes seguidas — assumir e responder o cliente.')
            .catch(() => {});
          transferiu = true;
        }
        texto = transferiu
          ? 'Prontinho! Já chamei alguém da equipe pra falar contigo por aqui mesmo, tá? 😊'
          : 'Oi! Só um minutinho que já te respondo 😊';
      }
    } catch (e) {
      // IA fora do ar (2 tentativas): transfere pra equipe e avisa o cliente
      await executores.transferir('Falha técnica da Nina', 'A IA não conseguiu responder — assumir manualmente.');
      texto = 'Oi! Vou pedir pra alguém da equipe te responder já já, tá bom? 😊';
      transferiu = true;
      console.error('nina: falha ao gerar resposta', e);
    }

    // PROMESSA SOBRE ASSUNTO DE OUTRA CASA (dono, 18/10/2026): cliente da
    // Tabuará escreveu no número do Bar "fiz reserva no Tabuará… tá correto?",
    // a Nina respondeu "vou verificar" e a rede abaixo jogou pra equipe do Bar
    // — 15 h no vácuo. Quem resolve é a atendente de lá (Otávio): em vez de
    // transferir aqui, faz a passagem com o link pro número da outra casa.
    const prometeuRetorno = (t: string) =>
      /\bvou (verificar|confirmar|perguntar|checar|falar com|ver com)\b|j[aá] (te )?retorno|retorno (em breve|j[aá] j[aá])|\b(chamei|vou chamar|j[aá] chamo|pedi pra?)\s+(um colega|uma colega|algu[eé]m)\b/i.test(t) ||
      /\bassim que\b[^.!?\n]{0,60}\b(colega|equipe|time|algu[eé]m|pessoal|gerente)\b[^.!?\n]{0,40}\b(confirm|respond|retorn|verific|me pass|me diss)/i.test(t);
    if (!transferiu && !leadRegistrado && !passouPara && texto && modo === 'cliente' && outrasCasas.length && prometeuRetorno(texto)) {
      const falasCliente = [...historico.filter((m) => m.direcao === 'entrada').slice(-4).map((m) => m.corpo ?? ''), entrada.corpo ?? ''].join(' ');
      const norm = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
      const fala = norm(falasCliente);
      // Nome inteiro da casa ("tabuara", "prainha mar") ou da atendente ("otavio"), palavra inteira; só vale se casar UMA.
      const citadas = outrasCasas.filter(
        (c) =>
          [c.filialNome, c.atendente].some((n) => n && new RegExp(`\\b${norm(n).replace(/[^a-z0-9 ]/g, '')}\\b`).test(fala)) ||
          // Apelido também vale ("o do shopping" = Prainha Mar, 27/10/2026).
          casasCitadas([c], falasCliente).length > 0,
      );
      const destino = citadas.length === 1 ? citadas[0] : null;
      if (destino) {
        const resumo = (entrada.corpo ?? '').trim() || `Quero falar sobre o ${destino.filialNome}.`;
        await executores.passarParaOutraCasa(destino.filialNome, resumo);
        const oQue = /reserv/.test(fala) ? 'ver a sua reserva e resolver direto' : 'resolver direto com você';
        texto = `Isso é com ${destino.atendente}, que atende o ${destino.filialNome} — consegue ${oQue}. É só tocar no link abaixo e mandar a mensagem que já vai escrita:`;
        console.log('[nina] promessa virou passagem', filialNome, '→', destino.filialNome, registro.conversaId);
      }
    }

    // "Vou confirmar a reserva para 4 pessoas e 1 criança, ok?" é ela pedindo
    // o sim do cliente pra criar — não promessa da equipe. Caso Ismael
    // (18/10/2026): a rede jogou pra humano, a Nina calou e o "Pode reservar!"
    // ficou sem resposta e sem reserva. Essa frase (pergunta, sem citar equipe)
    // sai do texto só pra checagem da promessa; o resto continua valendo.
    const textoPromessa = (texto ?? '').replace(/[^.!?\n]*\bvou (confirmar|fazer|marcar|criar|garantir) (a |sua |a sua )?reserva\b[^.!?\n]*\?/gi, (frase) =>
      /\b(colega|equipe|time|algu[eé]m|pessoal|gerente|respons[aá]vel)\b/i.test(frase) ? frase : '',
    );
    // REDE DE SEGURANÇA: prometeu retorno sem transferir = transfere à força.
    // O prompt já proíbe, mas o modelo escorrega (12/08: cliente celíaca ouviu
    // "vou verificar com a equipe e já retorno" e ninguém foi avisado — ficou
    // 2 dias no vácuo). Lead registrado não conta: a equipe já é avisada.
    if (
      !transferiu &&
      !leadRegistrado &&
      // Passou pra outra casa: "o Otávio continua com você" não é promessa da equipe daqui.
      !passouPara &&
      texto &&
      // "Vou verificar isso pra você. Pode me passar o telefone?" é ela mesma
      // pedindo o dado pra consultar (18/10/2026) — não promessa da equipe.
      // Só vale sem citar equipe/colega/gerente/alguém.
      !(
        /\b(me passar|me (informar|dizer|mandar|enviar)|qual (é |o |a )|poderia (me )?(passar|informar))\b[^?]*\?/i.test(texto) &&
        !/\b(colega|equipe|time|algu[eé]m|pessoal|gerente|respons[aá]vel)\b/i.test(texto)
      ) &&
      // "Vou verificar a disponibilidade de hoje pra você. Quantas pessoas vêm
      // e em qual horário?" (14/11/2026, 06:35): mesma coisa — ela pedindo o
      // dado da reserva pra consultar. A rede jogou pra humano, a cliente
      // respondeu 6-7 pessoas às 11h e ficou no vácuo. A exceção de cima não
      // conhecia "quantas pessoas" nem "(em) qual/que horário/dia".
      !(
        /(\bquant[ao]s (pessoas|adultos|crian[cç]as|lugares|s[aã]o|v[eê]m|ser[aã]o|v[aã]o)|\b(qual|que) (hor[aá]rio|hora|dia|data)|\bque horas)\b[^?]*\?/i.test(texto) &&
        !/\b(colega|equipe|time|algu[eé]m|pessoal|gerente|respons[aá]vel)\b/i.test(texto)
      ) &&
      // Inclui a promessa de "colega": "já chamei um colega, ele te responde"
      // saiu SEM transferir e a cliente esperou 2h no vácuo (hospedagem, 26/08).
      (/\bvou (verificar|confirmar|perguntar|checar|falar com|ver com)\b|j[aá] (te )?retorno|retorno (em breve|j[aá] j[aá])|\b(chamei|vou chamar|j[aá] chamo|pedi pra?)\s+(um colega|uma colega|algu[eé]m)\b/i.test(
        textoPromessa,
      ) ||
        // "Assim que meu colega confirmar eu te aviso por aqui" (Claudia,
        // 09/10/2026): a conversa foi devolvida pra Nina sem a resposta estar
        // na base, ela prometeu de novo e ficou em 'bot' — ninguém avisado.
        /\bassim que\b[^.!?\n]{0,60}\b(colega|equipe|time|algu[eé]m|pessoal|gerente)\b[^.!?\n]{0,40}\b(confirm|respond|retorn|verific|me pass|me diss)/i.test(
          texto,
        ))
    ) {
      await executores
        .transferir(
          'Nina prometeu retorno',
          'A Nina disse ao cliente que ia confirmar algo com a equipe — assumir e dar o retorno.',
        )
        .catch(() => {});
      transferiu = true;
      // Rastro (20/11/2026): a rede transferia sem deixar linha no log e o
      // motivo some quando a equipe encerra a conversa — não dava pra saber
      // depois por que a Nina tinha calado.
      console.log('[nina] rede de promessa transferiu (prometeu retorno)', registro.conversaId, JSON.stringify(texto.slice(0, 240)));
    }

    // OFERTA NÃO É PROMESSA (caso Fernando Santos, 20/11/2026): "Se tiver
    // certeza que fez a reserva, posso passar para a equipe verificar." — a
    // rede de baixo leu "passar para a equipe" como promessa (a exceção dela só
    // conhecia a oferta terminada em "?"), jogou a conversa pra humano e o
    // "Tenho certeza" / "O telefone que está errado" do cliente ficou sem
    // resposta; ele refez a reserva no site sozinho e prendeu 3 mesas num
    // feriado. Frase em que ela OFERECE sob condição ("se tiver certeza…,
    // posso passar…", "se preferir, posso transferir…") sem se comprometer
    // ("vou…", "já passei…") sai só da checagem de baixo: a bola está com o
    // cliente e a Nina segue na conversa pra responder o que ele disser.
    // Fica de fora de propósito, transferindo como sempre: a promessa de
    // verdade, a oferta sem condição ("Posso passar as informações para a
    // equipe organizar tudo") e a que fala de registrar interesse, orçamento
    // ou evento — ali a equipe TEM que ser chamada cedo (grupo grande, Terraço,
    // jantar corporativo). Nas falas reais de 45 dias: das 104 que a rede
    // pegava, 11 passam a ficar com a Nina (9 delas esta mesma frase de
    // reserva não encontrada) e as outras 93 seguem iguais.
    const textoSemOferta = textoPromessa.replace(
      /[^.!?\n]*\b(posso|podemos|consigo)\b[^.!?\n]{0,30}\b(passar|encaminhar|transferir)\b[^.!?\n]*/gi,
      (frase) => {
        const seComprometeu = /\bvou\b|\bj[aá] (passei|encaminhei|transferi|chamei|avisei|acionei)\b/i.test(frase);
        const sobCondicao =
          /\b(se|caso)\b[^.!?\n]{0,90}\b(posso|podemos|consigo)\b/i.test(frase) ||
          /\b(posso|podemos|consigo)\b[^.!?\n]{0,90}\b(se|caso) (voc[eê] )?(tiver|tenha|quiser|queira|preferir|prefira|acredit|achar|desejar|precisar)/i.test(frase);
        const deEvento = /\b(registr|anot|or[cç]ament|interesse|evento|organiz|proposta|cota[cç])/i.test(frase);
        return !seComprometeu && sobCondicao && !deEvento ? '' : frase;
      },
    );

    // PROMESSA DE PASSAR PRA EQUIPE SEM PASSAR (caso Tais, 11/10/2026): "vou
    // transferir para eles", "a equipe vai entrar em contato com você
    // rapidinho", "registrei seu pedido" — nenhuma dessas a rede de cima
    // pegava. A conversa ficou em 'bot', ninguém foi avisado e a cliente de 13
    // pessoas ficou sem mesa. Link de orçamento na mesma resposta não conta:
    // ali a equipe já é avisada pelo próprio orçamento.
    if (
      !transferiu &&
      !leadRegistrado &&
      !passouPara &&
      texto &&
      !/\/orcamento\//.test(texto) &&
      // Pergunta ("posso passar seu contato pra equipe?") é pedir licença, não promessa.
      /\bvou (te )?(transferir|passar|encaminhar)\b|\b(passar|encaminhar|transferir)\b[^.!?\n]{0,25}\b(para|pra|à|a) (a |nossa )?(equipe|time|gerente|respons[aá]vel|eles)\b|\b(a |nossa )?(equipe|time|gerente|respons[aá]vel|algu[eé]m)\b[^.!?\n]{0,40}\b(vai|v[aã]o|ir[aá]|ir[aã]o|j[aá] vai|deve)\b[^.!?\n]{0,20}\b(entrar em contato|te (chamar|responder|retornar|ligar)|falar com (voc[eê]|vc)|retornar)|\bregistrei (o |seu |o seu )?(pedido|interesse|solicita[cç][aã]o)\b/i.test(
        textoSemOferta.replace(/[^.!?\n]*\b(posso|quer que|prefere|gostaria|deseja)\b[^.!?\n]*\?/gi, ''),
      )
    ) {
      await executores
        .transferir(
          'Nina prometeu passar pra equipe',
          'A Nina disse ao cliente que a equipe ia entrar em contato — assumir e responder.',
        )
        .catch(() => {});
      transferiu = true;
      console.log('[nina] rede de promessa transferiu (prometeu passar pra equipe)', registro.conversaId, JSON.stringify(texto.slice(0, 240)));
    }

    // RESERVA DE BOCA (caso Tais, 11/10/2026): "Já registrei sua reserva para
    // 13 pessoas na Areia" sem criar_reserva ter rodado — a cliente chega e
    // não tem mesa. Se a resposta afirma reserva feita, a ferramenta não criou
    // nesta resposta e não existe reserva dela (de hoje em diante) nesta casa,
    // a conversa vai pra equipe e o texto deixa de mentir.
    if (
      texto &&
      !reservaCriada &&
      // localizar_reserva ACHOU uma reserva existente nesta resposta (outro
      // telefone/CPF/nome ou outra casa): falar dela não é reserva de boca —
      // a checagem abaixo só enxerga o telefone da conversa (Maria Rafaela,
      // 09/11/2026: reserva do site em outro número).
      !reservaLocalizada &&
      modo === 'cliente' &&
      /\b(j[aá] )?(registrei|reservei|garanti|anotei|confirmei|agendei|marquei)\b[^.!?\n]{0,40}\breserva\b|\breserva\b[^.!?\n]{0,40}\b(est[aá]|foi|ficou|j[aá] est[aá])\s+(confirmada|registrada|garantida|feita|criada|agendada|anotada)\b/i.test(
        texto,
      ) &&
      // "Conferi e não encontrei reserva no seu nome" não é afirmar reserva.
      !/\b(n[aã]o|nenhuma)\b[^.!?\n]{0,30}\breserva\b/i.test(texto)
    ) {
      const suf = entrada.telefone.replace(/\D/g, '').slice(-8);
      const [existe] = suf
        ? await db
            .select({ id: schema.reserva.id })
            .from(schema.reserva)
            .where(
              and(
                eq(schema.reserva.filialId, entrada.filialId),
                sql`${schema.reserva.data} >= ${hojeBr()}::date`,
                sql`${schema.reserva.status} not in ('cancelada', 'no_show')`,
                sql`right(regexp_replace(${schema.reserva.clienteTelefone}, '\\D', '', 'g'), 8) = ${suf}`,
              ),
            )
            .limit(1)
            .catch(() => [])
        : [];
      // RESERVA QUE O CLIENTE JÁ TINHA (dono 20/11/2026, caso Philipp): ele
      // avisou que ia atrasar pra reserva das 11:00 (feita pelo site, em outro
      // telefone), a Nina respondeu "sua reserva está confirmada" e esta rede
      // leu como reserva de boca: transferiu com "Nina disse que reservou sem
      // criar" e mandou "ainda não consegui deixar sua reserva registrada" pra
      // quem não tinha pedido reserva nenhuma. Quando quem fala em reserva é o
      // cliente (já tem, vai atrasar, quer mudar), ele não pediu uma nova e a
      // Nina não disse que CRIOU nada, o caminho é achar a reserva: pede o
      // nome/telefone usado. Só uma vez — se a pergunta já saiu, segue a
      // transferência de sempre.
      const PEDE_NOME_DA_RESERVA =
        'Não localizei sua reserva por este número de WhatsApp. Me passa o nome completo (ou o telefone) que foi usado na reserva pra eu conferir aqui?';
      const falasRecentes = historico
        .filter((m) => m.direcao === 'entrada')
        .slice(-3)
        .map((m) => m.corpo ?? '');
      const reservaEraDoCliente =
        !existe &&
        !transferiu &&
        clienteDizQueJaTemReserva([...falasRecentes, entrada.corpo ?? '']) &&
        !clientePedeReservaNova([...falasRecentes, entrada.corpo ?? '']) &&
        !/\b(registrei|reservei|agendei|marquei|anotei|garanti)\b/i.test(texto) &&
        !historico
          .filter((m) => m.direcao === 'saida')
          .slice(-5)
          .some((m) => normalizarPraComparar(m.corpo ?? '') === normalizarPraComparar(PEDE_NOME_DA_RESERVA));
      if (reservaEraDoCliente) {
        console.log('[nina] reserva era do cliente (não é de boca) — peço o nome', filialNome, registro.conversaId, texto.slice(0, 200));
        texto = PEDE_NOME_DA_RESERVA;
      } else if (!existe) {
        console.log('[nina] reserva de boca segurada', filialNome, registro.conversaId, texto.slice(0, 200));
        if (!transferiu) {
          await executores
            .transferir(
              'Nina disse que reservou sem criar',
              'A Nina falou ao cliente que a reserva estava feita, mas nenhuma reserva foi criada — conferir e criar/responder.',
            )
            .catch(() => {});
          transferiu = true;
        }
        texto =
          'Ainda não consegui deixar sua reserva registrada por aqui, então já passei pra nossa equipe — eles confirmam com você nesta mesma conversa em instantes.';
      }
    }

    // AGÊNCIA PAGANDO ANTES NA TABUARÁ (dono, 20/10/2026 — caso Flytour/Neydja):
    // a Tabuará aceita pagamento antecipado de agência/empresa e quem fecha é a
    // equipe. A Nina dizia "não trabalhamos com pré-pagamento", mandava pro
    // site e montava menu de evento pra um casal. Cliente falou em pré-pagar,
    // agência, premiação ou voucher e ela não transferiu → transfere e responde
    // a regra da casa.
    if (
      texto &&
      !transferiu &&
      modo === 'cliente' &&
      entrada.filialId === FILIAL_TABUARA &&
      /\bpr[eé][- ]?pag|\bpagar (antes|adiantado|antecipad)|\bpagamento (antecipad|adiantad)|\bantecipar (o )?pagamento|\bag[eê]ncia\b|\bincentivo\b|\bpremia|\bvoucher/i.test(
        [...historico.filter((m) => m.direcao === 'entrada').slice(-8).map((m) => m.corpo ?? ''), entrada.corpo ?? ''].join(' '),
      )
    ) {
      await executores
        .transferir(
          'Agência/pré-pagamento na Tabuará',
          'Cliente de agência/empresa quer reservar e pagar antes — a Tabuará aceita pagamento antecipado. Fechar valor, data e enviar o pagamento.',
        )
        .catch(() => {});
      transferiu = true;
      texto =
        'Sim, a Tabuará aceita pagamento antecipado de agência e empresa. Já passei seu pedido pra nossa equipe, que fecha o valor e a reserva e envia o pagamento com você aqui nesta mesma conversa.';
    }

    // LOUNGE SEM LINK (dono, 18/10/2026): a Nina não cria reserva de Lounge
    // (taxa paga no site) — então TODA resposta sobre Lounge leva o link. Caso
    // Ismael: perguntou se dava pra trocar a Areia pelo Lounge e ouviu "veja
    // com a equipe na chegada", sem valor e sem link.
    if (
      texto &&
      !transferiu &&
      modo === 'cliente' &&
      /prainha bar/i.test(filialNome) &&
      /lounge/i.test(texto) &&
      /lounge/i.test([...historico.filter((m) => m.direcao === 'entrada').slice(-2).map((m) => m.corpo ?? ''), entrada.corpo ?? ''].join(' ')) &&
      !/reservas\.prainhabar\.com/i.test(texto) &&
      // Lounge já pago (remarcar/estorno) não é reserva nova.
      !/\b(pag[oa]|remarq|alterad|ajustad|estorno|reembols)/i.test(texto) &&
      // Lounge fechado aqui com Pix (31/10/2026): não manda pro site.
      !pixLounge
    ) {
      texto = `${texto.trimEnd()}\n\nO Lounge tem taxa e é reservado pelo site, com o pagamento na hora: https://reservas.prainhabar.com`;
    }

    if (texto) {
      texto = limparMarkdown(limparFechoRepetitivo(texto));
      // Cota de emoji da CONVERSA (1 no total): se ela já usou antes, esta
      // mensagem sai sem nenhum.
      const jaUsados = historico
        .filter((m) => m.direcao === 'saida')
        .reduce((s, m) => s + contarEmojis(m.corpo ?? ''), 0);
      texto = podarEmojis(texto, Math.max(0, 1 - jaUsados));
      // Passagem pedida e o link não saiu inteiro (o modelo encurtou, mudou o
      // texto do ?text= ou esqueceu): tira o pedaço errado e cola o link certo.
      const passagemFeita = passouPara as { casa: OutraCasa; link: string } | null;
      if (passagemFeita && !texto.includes(passagemFeita.link)) {
        const numeroDestino = passagemFeita.casa.numero;
        texto = texto
          .replace(new RegExp(`(https?://)?(api\\.)?wa\\.me/${numeroDestino}\\S*`, 'g'), '')
          .trim();
        texto = `${texto}\n\n${passagemFeita.link}`;
      }
      // REPETIÇÃO (dono 20/11/2026: "Nina repete frases"). Duas redes novas
      // ANTES da do texto idêntico, que segue igual logo abaixo:
      // 1) o cliente só agradeceu/cumprimentou, não havia pergunta nossa no ar
      //    e a resposta é quase toda o que já foi dito nas últimas falas
      //    (Vitoria: "Certo" → de novo "a casa está com mesa livre agora, é só
      //    chegar") → não sai, como no texto idêntico;
      // 2) frase que já saiu IGUAL numa fala recente e que o cliente não
      //    perguntou de novo (João Pedro: "Amanhã é feriado de Consciência
      //    Negra e a expectativa é de casa cheia" abrindo 3 respostas; Alex:
      //    "O parque inflável está fechado até o verão" abrindo 4) → sai a
      //    resposta sem essa frase.
      // Não mexe em resposta que fez algo (reserva, transferência, ferramenta
      // com efeito) nem em pergunta ou link.
      const saidasAnteriores = historico.filter((m) => m.direcao === 'saida').map((m) => m.corpo ?? '');
      if (!transferiu && !reservaCriada && !usouFerramentaComEfeito && !passagemFeita) {
        if (
          cortesiaSemPergunta &&
          !usouFerramenta &&
          !texto.includes('?') &&
          quantoJaFoiDito(texto, saidasAnteriores.slice(-3)) >= 0.7
        ) {
          console.log('[nina] cortesia respondida com o que já foi dito — não reenvio', registro.conversaId, texto.slice(0, 160));
          texto = null;
        } else {
          const corte = tirarFrasesJaDitas(texto, saidasAnteriores.slice(-6), levaCorpos);
          if (corte.cortadas.length > 0) {
            console.log('[nina] frase repetida tirada da resposta', registro.conversaId, corte.cortadas);
            texto = corte.texto;
          }
        }
      }
    }
    if (texto) {
      // ANTI-PAPAGAIO (caso Gleice 24/08): mensagem IGUAL a uma saída recente
      // não sai de novo — silêncio é melhor que eco de robô (a cliente mandou
      // figurinha e ouviu o mesmo "aproveitem o aniversário" pela 2ª vez).
      const eco = normalizarPraComparar(texto);
      const repetida = historico
        .filter((m) => m.direcao === 'saida')
        .slice(-5)
        .some((m) => normalizarPraComparar(m.corpo ?? '') === eco);
      // 20/11/2026: cumprimento em DIA NOVO não é eco. Sem o estado da casa, a
      // resposta ao "Bom dia" tende a sair igual à de ontem ("Bom dia! Como
      // posso ajudar?") e o cliente ficaria sem resposta. Só vale quando a
      // leva é só cortesia e a nossa última fala é de outro dia; no mesmo dia
      // a rede segue igual.
      const cumprimentoDeDiaNovo = cortesiaSemPergunta && ultimaSaidaDeOutroDia;
      if (repetida && !transferiu && !cumprimentoDeDiaNovo) {
        console.log('[nina] resposta idêntica a saída recente — não reenvio', registro.conversaId);
        texto = null;
      }
    }
    if (texto) {
      await ritmoHumano(
        entrada.phoneNumberId,
        entrada.waMessageId,
        chegouEm,
        texto,
        digitandoDesde,
      );
      // RESPOSTA ATRASADA (09/10/2026: 15 respostas em dobro num dia): o
      // cliente mandou outra mensagem enquanto esta era escrita — "Olá" e, 12 s
      // depois, a pergunta de verdade → duas apresentações seguidas. Quem
      // responde é a mensagem mais nova, que já lê o histórico inteiro. Só
      // descarta quando NADA foi feito nesta rodada (sem ferramenta, sem
      // transferência, sem lead, sem áudio): se uma reserva foi criada, o
      // cliente precisa ouvir a confirmação mesmo atrasada.
      // 20/10/2026 (Neydja, 3 respostas seguidas): ferramenta só de consulta
      // (cardápio, menu, disponibilidade) não segura mais a resposta velha.
      if (!usouFerramentaComEfeito && !transferiu && !leadRegistrado && !audioEnviado && params.retomada !== true) {
        const maisNova = await ultimaEntradaQuePedeResposta(registro.conversaId);
        if (maisNova && maisNova !== registro.mensagemId) {
          console.log('[nina] chegou mensagem mais nova durante a resposta — descarto esta', registro.conversaId);
          return;
        }
      }
      const envio = await enviarTexto(entrada.phoneNumberId, entrada.telefone, texto);
      await db.insert(schema.atendimentoMensagem).values({
        conversaId: registro.conversaId,
        waMessageId: envio.waMessageId,
        direcao: 'saida',
        autor: 'bot',
        tipo: 'texto',
        corpo: texto,
        statusEnvio: envio.erro ? 'erro' : 'enviada',
        erro: envio.erro ?? null,
      });
      // Janela de 24h fechada: a Meta recusa texto livre ("Re-engagement
      // message") e a resposta fica no painel PARECENDO enviada — cliente da
      // Fernanda/FAR quase perdeu proposta de R$ 19,5k assim (01/09). Avisa
      // a equipe na hora pra contatar por outro canal.
      if (envio.erro && /re-?engagement/i.test(envio.erro)) {
        void avisarEquipe(numerosEquipe, {
          motivo: 'Mensagem NÃO entregue (janela de 24h fechada)',
          nomeCliente: conversa.nomeCliente ?? 'sem nome',
          telefone: entrada.telefone,
          filial: filialNome,
        });
      }
    }
    // Pix do Lounge: mensagem só com o código, pra copiar e colar inteiro.
    // Sai mesmo se a resposta do modelo foi descartada (a reserva existe).
    const pixParaEnviar = pixLounge as string | null;
    if (pixParaEnviar) {
      const envioPix = await enviarTexto(entrada.phoneNumberId, entrada.telefone, pixParaEnviar);
      await db.insert(schema.atendimentoMensagem).values({
        conversaId: registro.conversaId,
        waMessageId: envioPix.waMessageId,
        direcao: 'saida',
        autor: 'bot',
        tipo: 'texto',
        corpo: pixParaEnviar,
        statusEnvio: envioPix.erro ? 'erro' : 'enviada',
        erro: envioPix.erro ?? null,
      });
    }
    await db
      .update(schema.atendimentoConversa)
      .set({ ultimaMsgEm: sql`now()`, atualizadoEm: sql`now()` })
      .where(eq(schema.atendimentoConversa.id, registro.conversaId));
  } catch (e) {
    console.error('nina: processarEntrada falhou', e);
  }
}

/**
 * Conversa que a Nina jogou pra equipe por promessa ("vou passar pra equipe") e
 * o cliente diz em seguida que o assunto é de OUTRA casa — caso Diego
 * (27/10/2026): sugestão de cardápio de happy hour no número do Bar, a equipe
 * perguntou "Em qual restaurante?" e ele respondeu "O do shopping" (Prainha
 * Mar). Quem resolve é a atendente de lá: a Nina manda o link da passagem.
 * Só com motivo de promessa da Nina (transferência de verdade fica com a
 * equipe), uma casa só citada na mensagem e uma vez por conversa. Nunca lança.
 */
export async function passagemNaConversaDaEquipe(entrada: EntradaWebhook, conversaId: string): Promise<void> {
  try {
    if (entrada.tipo !== 'texto' || !entrada.corpo) return;
    const [conversa] = await db
      .select({ status: schema.atendimentoConversa.status, motivo: schema.atendimentoConversa.motivoTransferencia })
      .from(schema.atendimentoConversa)
      .where(eq(schema.atendimentoConversa.id, conversaId))
      .limit(1);
    if (!conversa || conversa.status !== 'humano' || !/^Nina prometeu/i.test(conversa.motivo ?? '')) return;
    const outrasCasas = await casasComAtendente(entrada.filialId);
    const citadas = casasCitadas(outrasCasas, entrada.corpo);
    if (citadas.length !== 1) return;
    const destino = citadas[0];

    const msgs = await db
      .select({ direcao: schema.atendimentoMensagem.direcao, tipo: schema.atendimentoMensagem.tipo, corpo: schema.atendimentoMensagem.corpo })
      .from(schema.atendimentoMensagem)
      .where(eq(schema.atendimentoMensagem.conversaId, conversaId))
      .orderBy(desc(schema.atendimentoMensagem.criadoEm))
      .limit(20);
    // Já mandou o link dessa casa nesta conversa: não repete.
    if (msgs.some((m) => m.direcao === 'saida' && (m.corpo ?? '').includes(`wa.me/${destino.numero}`))) return;

    const [fil] = await db
      .select({ nome: schema.filial.nome })
      .from(schema.filial)
      .where(eq(schema.filial.id, entrada.filialId))
      .limit(1);
    const filialNome = fil?.nome ?? 'Prainha Bar';
    const pedido = msgs
      .filter((m) => m.direcao === 'entrada' && m.tipo === 'texto' && m.corpo && m.corpo !== entrada.corpo)
      .slice(0, 3)
      .reverse()
      .map((m) => (m.corpo ?? '').trim())
      .filter((t) => t && !/^(oi+|ol[aá]|bom dia|boa (tarde|noite)|tudo bem)[!.,?\s]*$/i.test(t))
      .join(' ');
    const resumo = `${pedido ? `${pedido} ` : ''}(É sobre o ${destino.filialNome}.)`;
    const link = linkPassagem(destino, filialNome, resumo);
    const texto = `Ah, é sobre o ${destino.filialNome}! Quem atende lá é ${destino.atendente}, que resolve direto com você. É só tocar no link abaixo e mandar a mensagem que já vai escrita:\n\n${link}`;

    const envio = await enviarTexto(entrada.phoneNumberId, entrada.telefone, texto);
    await db.insert(schema.atendimentoMensagem).values({
      conversaId,
      waMessageId: envio.waMessageId,
      direcao: 'saida',
      autor: 'bot',
      tipo: 'texto',
      corpo: texto,
      statusEnvio: envio.erro ? 'erro' : 'enviada',
      erro: envio.erro ?? null,
    });
    await db
      .update(schema.atendimentoConversa)
      .set({
        motivoTransferencia: `${conversa.motivo} · passado pra ${destino.atendente} (${destino.filialNome})`.slice(0, 500),
        ultimaMsgEm: sql`now()`,
        atualizadoEm: sql`now()`,
      })
      .where(eq(schema.atendimentoConversa.id, conversaId));
    console.log('[nina] passagem na conversa da equipe', filialNome, '→', destino.filialNome, conversaId);
  } catch (e) {
    console.error('nina: passagemNaConversaDaEquipe falhou', e);
  }
}

/** Atualiza status de entrega (value.statuses do webhook). */
export async function registrarStatusEnvio(
  waMessageId: string,
  status: string,
  erro: string | null,
): Promise<void> {
  const mapa: Record<string, string> = { sent: 'enviada', delivered: 'entregue', read: 'lida', failed: 'erro' };
  const statusEnvio = mapa[status];
  if (!statusEnvio) return;
  await db
    .update(schema.atendimentoMensagem)
    .set({ statusEnvio, ...(erro ? { erro } : {}) })
    .where(eq(schema.atendimentoMensagem.waMessageId, waMessageId));
}
