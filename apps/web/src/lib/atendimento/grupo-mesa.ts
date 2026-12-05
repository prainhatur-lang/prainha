// Conferência feita em CÓDIGO sobre o histórico da conversa da Nina: o cliente
// pediu MESA pra um grupo grande e ninguém falou de evento?
//
// Caso Dany Raich (Prainha Bar, 05/12/2026, casa vazia): "estou em um grupo 20
// pessoas em média" → "hoje à tarde" → "15h". Era só uma mesa pra hoje. A Nina
// respondeu "a melhor opção é o Terraço ou o Gramado" (espaços de EVENTO),
// ofereceu "garantir a mesa no Terraço pra 20" (o Terraço não recebe mesa),
// e quando a cliente disse "queria gramado, mesmo que sejam 2 mesas" virou
// "pro evento no gramado, podemos registrar o interesse — qual data vocês têm
// em mente, mesmo que só o mês?". A cliente repetiu "hoje à tarde", pediu
// atendimento humano e a equipe recebeu o motivo "reserva de evento no gramado".
//
// A regra de grupo que passa de duas mesas já estava no prompt (a equipe monta);
// o tamanho do grupo puxou o fluxo de eventos por cima dela. O recado daqui vai
// como ÚLTIMA system message, onde a posição vence a regra do meio do prompt.
//
// Funções puras (sem banco, sem rede) pra poderem ser testadas sozinhas.

import type { MsgConversa } from './horario-combinado';

interface AreaDeMesa {
  ativo?: boolean;
  somenteEventos?: boolean;
  taxaReserva?: unknown;
  mesas?: { lugares: number }[];
}

/** Quantas pessoas cabem juntando as DUAS maiores mesas de uma área gratuita
 *  (o máximo que a Nina monta sozinha). Casa que não junta mesa: a maior mesa.
 *  null = sem cadastro de mesas. */
export function maiorJuncaoDeDuasMesas(
  cfg: { areas?: AreaDeMesa[]; juntarMesas?: boolean } | null | undefined,
): number | null {
  let maior = 0;
  for (const area of cfg?.areas ?? []) {
    if (!area.ativo || area.somenteEventos || area.taxaReserva) continue;
    const lugares = (area.mesas ?? [])
      .map((m) => Number(m.lugares) || 0)
      .sort((a, b) => b - a);
    if (lugares.length === 0) continue;
    const cabe = cfg?.juntarMesas === false ? lugares[0] : lugares[0] + (lugares[1] ?? 0);
    if (cabe > maior) maior = cabe;
  }
  return maior > 0 ? maior : null;
}

function normalizar(texto: string): string {
  return texto
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

// Palavra do CLIENTE que faz a conversa ser de evento de verdade — aí vale o
// fluxo de eventos, e este recado não entra.
const EVENTO =
  /\bevento|\bfesta|\baniversar|\bniver\b|\bcasament|\bcasar\b|\bconfratern|\bformatura|\bcha (?:de|revelacao)\b|\bbatiz|\bnoivad|\bbodas\b|\bdebutante|\b15 anos\b|\borcament|\balug|\blocac|\bexclusiv|\bprivativ|\bfechar (?:a|o) |\bfechad[oa] (?:pra|para)\b|\bdecorac|\bcerimonia|\bbuffet|\bbufe\b|\bcoquetel|\bcorporativ|\bworkshop|\bpalestra|\bconvidad|\bcomemora|\bcelebr|\bagencia|\bexcurs/;

// "20 pessoas", "grupo de 20", "grupo 20", "somos 20", "mesa pra 20", "20 pax"
const PESSOAS = [
  /\b(\d{1,3})\s*(?:pessoas?|pax|adultos|amigos|lugares)\b/g,
  /\bgrupo\s+(?:de\s+|com\s+)?(\d{1,3})\b/g,
  /\b(?:somos|seremos|estamos|vamos)\s+(?:em\s+|uns\s+|umas\s+)?(\d{1,3})\b(?!\s*(?:h\b|hs\b|horas?\b|:|\/))/g,
  /\bmesas?\s+(?:pra|para|de)\s+(?:umas?\s+|uns\s+)?(\d{1,3})\b(?!\s*(?:h\b|hs\b|horas?\b|:|\/))/g,
];

function pessoasNaMensagem(corpo: string): number | null {
  const s = normalizar(corpo);
  let achado: number | null = null;
  for (const re of PESSOAS) {
    for (const m of s.matchAll(re)) {
      const n = Number(m[1]);
      if (n >= 2 && n <= 300 && (achado === null || n > achado)) achado = n;
    }
  }
  return achado;
}

/**
 * O cliente falou de um grupo que NÃO cabe em duas mesas (`limite`) e em
 * nenhuma mensagem dele há palavra de evento? Devolve o tamanho do grupo (o
 * último que ele disse). null = não é o caso (grupo cabe, é evento, ou é
 * grande demais pra ser mesa — acima de 60 segue o fluxo de eventos).
 */
export function grupoDeMesaSemEvento(historico: MsgConversa[], limite: number | null | undefined): number | null {
  if (!limite || limite <= 0) return null;
  let pessoas: number | null = null;
  for (const msg of historico.slice(-30)) {
    if (msg.direcao !== 'entrada') continue;
    const corpo = (msg.corpo ?? '').trim();
    if (!corpo) continue;
    if (EVENTO.test(normalizar(corpo))) return null;
    const n = pessoasNaMensagem(corpo);
    if (n !== null) pessoas = n;
  }
  if (pessoas === null || pessoas <= limite || pessoas > 60) return null;
  return pessoas;
}

/** Recado que entra como ÚLTIMA system message enquanto a conversa é de mesa
 *  pra grupo grande sem evento. */
export function recadoGrupoDeMesa(pessoas: number, limite: number): string {
  return `ATENÇÃO — ISTO É RESERVA DE MESA, NÃO É EVENTO: o cliente falou de um grupo de ${pessoas} pessoas e em nenhum momento falou de festa, evento, aluguel de espaço ou orçamento. Ele quer MESA pra sentar e consumir do cardápio.
- É PROIBIDO nesta conversa: oferecer o Terraço ou o Gramado como "melhor opção pra grupo"; dizer "garantir a mesa no Terraço" (o Terraço NÃO recebe reserva de mesa, só evento fechado); falar em "evento", "orçamento" ou "registrar o interesse"; registrar lead de evento; perguntar "qual data vocês têm em mente, mesmo que só o mês". Se você já disse algo assim, corrija com naturalidade em meia frase ("me confundi, é mesa mesmo") e siga.
- Se ele citar "gramado", "areia", "perto do rio", "embaixo das árvores" pedindo mesa, isso é ONDE QUER SENTAR — anote como preferência de lugar. Não vira evento e você não promete o lugar exato.
- "Mesmo que sejam 2 mesas", "pode ser mesas separadas" = ele ACEITA o grupo dividido. Anote isso também: facilita muito pra equipe.
- ${pessoas} pessoas passam do que você monta sozinha (juntando duas mesas: até ${limite}). Quem monta mesa desse tamanho é a equipe. Diga isso em UMA frase, com carinho e sem desanimar o cliente — não prometa que cabe nem que não cabe.
- NÃO pergunte de novo o que ele já respondeu. Faltando o DIA ou o HORÁRIO, pergunte só isso, uma pergunta. O nome do perfil do WhatsApp serve pra equipe; não segure a conversa por causa do nome.
- Com dia e horário na mão, chame transferir_para_humano NESTA MESMA resposta. O motivo tem que começar com "RESERVA DE MESA (não é evento)" e levar: ${pessoas} pessoas, dia, horário, onde prefere sentar e se aceita mesas separadas. Se for pra HOJE, escreva "PRA HOJE" no motivo e diga ao cliente que a equipe já responde por aqui.
- Só passa a ser evento se o CLIENTE pedir espaço fechado só pro grupo, menu fechado, decoração ou orçamento.`;
}
