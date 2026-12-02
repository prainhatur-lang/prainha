// Capítulos do manual da Nina (dono, 02/12/2026: "não tem como montar uma
// skill e toda vez ela consultar, em vez de ficar mandando todas as
// informações toda vez?"). O manual inteiro ia em TODA chamada; aqui as partes
// grandes e de assunto próprio viram capítulos: o sistema abre os que a
// conversa pede (pelo assunto das mensagens e dos recados) e a Nina abre os
// outros com a ferramenta consultar_manual. O texto dos capítulos é o MESMO do
// manual — nada foi reescrito; só deixa de ir quando o assunto não apareceu.
//
// Ligado pela env ATENDIMENTO_CAPITULOS ("1" = todas as casas; ids de filial
// separados por vírgula = só elas). Sem ela, o manual sai inteiro,
// igual ao de antes.
import type OpenAI from 'openai';

export type CapituloManual = 'eventos' | 'fornecedor_emprego' | 'reserva';
export const CAPITULOS: CapituloManual[] = ['eventos', 'fornecedor_emprego', 'reserva'];

// Marcas invisíveis que o manual leva nas fronteiras de cada capítulo.
const ABRE = '\u0001';
const NOME_FIM = '\u0002';
const FECHA = '\u0003';
export const capIni = (c: CapituloManual) => `${ABRE}${c}${NOME_FIM}`;
export const CAP_FIM = FECHA;
const RE_CAP = /\u0001([a-z_]+)\u0002([\s\S]*?)\u0003/g;

const AVISO_FECHADO: Record<CapituloManual, string> = {
  eventos:
    'ESPAÇOS PARA EVENTOS E FLUXO DE EVENTOS — CAPÍTULO FECHADO nesta conversa. Cobre: festa, casamento, aniversário, confraternização, chá, formatura ou reunião em espaço fechado; orçamento de evento; aluguel de espaço (Terraço, Tablado, Gramado, salão); a lista de espaços com capacidade e preço; presente, voucher e vale-presente; agência ou empresa pagando antes. Se QUALQUER um desses assuntos aparecer, chame consultar_manual com capitulo="eventos" ANTES de responder sobre ele — é PROIBIDO responder de cabeça, citar preço de espaço ou transferir sem abrir o capítulo.',
  fornecedor_emprego:
    'VENDEDOR OFERECENDO PRODUTO/SERVIÇO E PESSOA QUERENDO TRABALHAR NA CASA — CAPÍTULO FECHADO nesta conversa. Cobre: quem quer vender ou apresentar produto/serviço pra casa, representante, proposta comercial; quem procura emprego, vaga, quer deixar currículo ou diz que foi indicado. Se aparecer, chame consultar_manual com capitulo="fornecedor_emprego" ANTES de responder — é PROIBIDO despachar, transferir ou responder de cabeça sem abrir o capítulo.',
  reserva:
    'RESERVA DE MESA — CAPÍTULO FECHADO nesta conversa. Cobre: reservar mesa, disponibilidade, áreas e taxa, lounge, grupo grande, reserva pra hoje, fila da recepção, conferir/mudar/remarcar/cancelar reserva, estorno, telefone ou nome da reserva, segurar mesa, e achados e perdidos. Se a pessoa falar em reservar, em mesa, em ir à casa num dia ou horário, em quantas pessoas vêm, ou em qualquer item acima, chame consultar_manual com capitulo="reserva" ANTES de responder — é PROIBIDO responder de cabeça ou transferir sem abrir o capítulo.',
};

/** Manual marcado → manual que vai pro modelo. `abertos` nulo = tudo (igual a antes). */
export function aplicarCapitulos(marcado: string, abertos?: ReadonlySet<CapituloManual> | null): string {
  if (!abertos) return marcado.replace(/\u0001[a-z_]+\u0002|\u0003/g, '');
  return marcado.replace(RE_CAP, (_m, nome: CapituloManual, corpo: string) =>
    abertos.has(nome) ? corpo : `${AVISO_FECHADO[nome] ?? ''}\n\n`,
  );
}

/** Texto de um capítulo, tirado do manual marcado (o que consultar_manual devolve). */
export function textoDoCapitulo(marcado: string, nome: string): string | null {
  for (const m of marcado.matchAll(RE_CAP)) if (m[1] === nome) return m[2].trim();
  return null;
}

const semAcento = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

// Na dúvida, ABRE: a lista é larga de propósito. Capítulo fechado só economiza
// quando a conversa não deu NENHUM sinal do assunto.
const SINAIS: Record<CapituloManual, RegExp> = {
  eventos:
    /event|casament|casar|aniversar|niver|confratern|festa|formatura|\bcha\b|revelacao|batiz|noivad|bodas|orcament|terraco|vidro|tablado|gramado|varandinha|salao|buffet|bufe|catering|coquetel|decorac|exclusiv|fechar (a|o) |fechad[oa] pra|alug|locac|comemora|celebr|voucher|presente|vale|premiac|incentivo|agencia|operadora|excurs|corporativ|empresa|debutante|15 anos|reuniao|workshop|palestra|ensaio|cerimonia|recepcao de|pacote|por pessoa|\b[3-9]\d\s*(pessoas|convidados|pax)|\b\d{3,}\s*(pessoas|convidados|pax)|convidad|sebrae|embratur|lead/,
  fornecedor_emprego:
    /vend|fornec|represent|distribuid|catalogo|tabela de preco|proposta|parceri|curricul|vaga|emprego|trabalh|contrat|freela|garcom|garconete|cozinheir|atendente de|auxiliar|bartender|barman|indica|servico|cnpj|empresa|produto|apresentar|comercial|oportunidade|entrevista|estagio|\brh\b/,
  reserva:
    /reserv|mesa|lounge|deck|areia|passarela|dispon|lotad|chei[oa]|vaga|lugar|fila|espera|cancel|desist|remarc|desmarc|adiar|antecipar|mudar|trocar|alterar|estorn|reembols|devolu|taxa|pix|pagu|pagamento|cobr|cpf|pessoas|adult|crianca|esqueci|perdi|achou|achad|deixei|chegar|chegando|a caminho|atras|toleranc|segurar|guardar|confirm|hoje|amanha|sabado|domingo|segunda|terca|quarta|quinta|sexta|feriado|fim de semana|final de semana|semana que vem|\bdia \d|\d{1,2}\/\d{1,2}|\b\d{1,2}\s*(h|hrs|horas)\b|\d{1,2}:\d{2}|\b\d{10,11}\b|ir ai|vou ai|quero ir|podemos ir|aniversar|comemora|almoc|jantar|janta/,
};

/**
 * Capítulos que a conversa pede. `textos` = tudo o que foi dito (cliente,
 * Nina, equipe) + os recados de sistema que o motor montou pra esta chamada.
 */
export function capitulosDaConversa(textos: (string | null | undefined)[], forcarTodos = false): Set<CapituloManual> {
  if (forcarTodos) return new Set(CAPITULOS);
  const t = semAcento(textos.filter(Boolean).join('\n'));
  return new Set(CAPITULOS.filter((c) => SINAIS[c].test(t)));
}

/** Ferramentas que só fazem sentido com o capítulo aberto (saem junto com ele). */
export const FERRAMENTAS_DO_CAPITULO: Partial<Record<CapituloManual, string[]>> = {
  eventos: [
    'registrar_lead_evento',
    'listar_opcoes_orcamento_evento',
    'gerar_orcamento_evento',
    'gerar_orcamento_espaco',
    'gerar_orcamento_tabuara',
    'montar_vale_presente',
  ],
  fornecedor_emprego: ['cadastrar_fornecedor'],
};

export function ferramentaManual(fechados: CapituloManual[]): OpenAI.Chat.Completions.ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'consultar_manual',
      description:
        'Abre um capítulo FECHADO das suas regras e devolve o texto completo dele. Chame ANTES de responder sobre o assunto do capítulo. Depois de abrir, siga as regras de lá e use as ferramentas do assunto (elas aparecem na sequência).',
      parameters: {
        type: 'object',
        properties: { capitulo: { type: 'string', enum: fechados, description: 'capítulo a abrir' } },
        required: ['capitulo'],
      },
    },
  };
}
