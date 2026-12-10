// Reserva de mesa criada PELA NINA na conversa do WhatsApp.
//
// Espelha as regras do fluxo público (api/reservar/[token]/confirmar/route.ts):
// data/hora futuras, exceção de calendário, janela de atendimento, área ativa
// sem somenteEventos, horaLimite, alocação da MENOR mesa livre que cabe o
// grupo, teto percentualReserva. Se mudar regra lá, mudar aqui também.
//
// Diferenças deliberadas:
//  - Área com taxaReserva (Lounge, paga por Pix) NÃO é criada por aqui — a
//    Nina explica a taxa e manda o link do site (pagamento não rola no chat).
//    → desde 31/10/2026 a CRIAÇÃO aceita o Lounge: a Nina fecha a reserva e o
//    Pix da taxa ('cobrado') sai numa mensagem separada (motor). O site
//    continua valendo como alternativa.
//  - Telefone é o do próprio WhatsApp da conversa (semOtp por natureza).
//  - canal: 'whatsapp'.

import { db, schema } from '@concilia/db';
import type { AreaReserva, ReservaConfig } from '@concilia/db/schema';
import { and, eq, gte, ne, sql, type SQL } from 'drizzle-orm';
import { nomeDaCasa } from './outras-casas';
import { randomBytes } from 'node:crypto';
import { hojeBr, horaAgoraBr } from '@/lib/datas';
import { hashCpf, spcConfigurado } from '@/lib/spc';
import { identificarPorCpf } from '@/lib/identificar-cpf';
import { registrarAlteracoesReserva } from '@/lib/reservas/alteracoes';
import { medirOcupacaoHoje } from './ocupacao';
import { mesasVizinhasProGrupo, MAX_MESAS_JUNTADAS } from './grupo-mesa';
import { estornarReservaSePago } from '@/lib/reservas/estorno';
import { cobrarTaxaReserva, loungesVaziosAgora } from '@/lib/reservas/cobrar-taxa';
import { valorTaxaLounge, HORA_ULTIMA_HORA_LOUNGE } from '@/lib/reservas/taxa-lounge';
import { ehFeriadoOuProlongado } from '@/lib/reservas/feriados';
import { queryPayment } from '@/lib/pagamento-online';
import { mesasOcupadas, ocupadasParaTeto } from '@/lib/reservas/mesa-disponivel';
import { textoMesas, serializeJuntadas } from '@/lib/reservas/mesas-juntadas';
import { plantaDoEspaco, saoVizinhas } from '@/lib/reservas/vizinhas';
import { foraDaJanelaAtendimento, horaMaximaDoDia } from '@/lib/reservas/atendimento';
import { horaForaDoFuncionamento } from '@/lib/reservas/funcionamento';
import { ligacaoDaReserva } from '@/lib/cliente-unico';
import { membroPorTelefone } from '@/lib/fidelidade/membro';
import {
  enviarConfirmacaoReserva,
  enviarAvisoTolerancia,
  enviarLembreteReserva,
  lembreteReservaConfigurado,
} from '@/lib/whatsapp-otp';

/** Recusa de reserva de HOJE nunca sai com cara de "não temos lugar": quando
 *  a casa está com espaço, o texto vira convite (pedido do Elison 16/08 —
 *  cliente ouviu "não conseguimos mais aceitar reservas" com a casa a 49%). */
function convite(oc: { casaTranquila: boolean } | null): string {
  return oc?.casaTranquila
    ? 'A CASA ESTÁ TRANQUILA AGORA, com mesa sobrando: diga isso ao cliente e convide-o a vir sem preocupação ("pode vir tranquila, está calmo e tem mesa pra vocês") — a recepção acomoda na chegada. É PROIBIDO dar a entender que a casa está cheia ou que ele corre risco de não ter lugar.'
    : 'Oriente o cliente: é só vir direto — na recepção ele escolhe uma mesa disponível na chegada. Reservar não é obrigatório, e o pôr do sol é por ordem de chegada.';
}

function ehFimDeSemana(ymd: string): boolean {
  const [y, m, d] = ymd.split('-').map(Number);
  const dia = new Date(y, m - 1, d).getDay();
  return dia === 0 || dia === 6;
}

// DIAS DE CASA CHEIA (Elison, 01/09: 'carnaval, semana santa, feriadão,
// verão — tudo isso a casa lota'). Feriados nacionais + São João (Sergipe!)
// com as datas móveis de 2026/2027 fixadas; renovar a lista em 2028.
const FERIADOS: Record<string, string> = {
  '01-01': 'Ano Novo', '04-21': 'Tiradentes', '05-01': 'Dia do Trabalho',
  '06-23': 'véspera de São João', '06-24': 'São João', '09-07': 'Independência',
  '10-12': 'N. Sra. Aparecida', '11-02': 'Finados', '11-15': 'Proclamação da República',
  '11-20': 'Consciência Negra', '12-24': 'véspera de Natal', '12-25': 'Natal', '12-31': 'Réveillon',
  // móveis
  '2026-02-16': 'Carnaval', '2026-02-17': 'Carnaval', '2026-04-03': 'Sexta-feira Santa',
  '2026-06-04': 'Corpus Christi',
  '2027-02-08': 'Carnaval', '2027-02-09': 'Carnaval', '2027-03-26': 'Sexta-feira Santa',
  '2027-05-27': 'Corpus Christi',
};

/** Rótulo do dia de alta procura esperada, ou null. Considera o feriado, a
 *  véspera de feriado e o verão (dez-fev). */
function diaDeAltaProcura(ymd: string): string | null {
  const md = ymd.slice(5);
  if (FERIADOS[ymd]) return FERIADOS[ymd];
  if (FERIADOS[md]) return FERIADOS[md];
  const [y, m, d] = ymd.split('-').map(Number);
  const amanha = new Date(y, m - 1, d + 1);
  const amanhaYmd = `${amanha.getFullYear()}-${String(amanha.getMonth() + 1).padStart(2, '0')}-${String(amanha.getDate()).padStart(2, '0')}`;
  const fAmanha = FERIADOS[amanhaYmd] ?? FERIADOS[amanhaYmd.slice(5)];
  if (fAmanha) {
    // Diz o dia da semana dos dois: "véspera de Nossa Senhora Aparecida" solto
    // foi lido como se o feriado fosse o próprio dia (Livia, 10/10).
    const DIAS = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
    const hojeDia = DIAS[new Date(y, m - 1, d).getDay()];
    return `${hojeDia} ${dataBr(ymd).slice(0, 5)}, véspera de ${fAmanha} (o feriado é ${DIAS[amanha.getDay()]}, ${dataBr(amanhaYmd).slice(0, 5)}) — ao falar com o cliente diga o dia da semana e a data do feriado, não só "véspera"`;
  }
  if (m === 12 || m === 1 || m === 2) return 'alta temporada de verão';
  return null;
}

function dataBr(ymd: string): string {
  return ymd.split('-').reverse().join('/');
}

const DIAS_DA_SEMANA = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];

function diaDaSemana(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  return DIAS_DA_SEMANA[new Date(y, m - 1, d).getDay()];
}

/** Feriado que cai de segunda a sexta: continua sendo dia de semana (no nome
 *  do dia e no valor da taxa), só a janela de reserva é a de feriado. */
function feriadoEmDiaDeSemana(ymd: string): boolean {
  return !!(FERIADOS[ymd] ?? FERIADOS[ymd.slice(5)]) && !ehFimDeSemana(ymd);
}

// Nomes que NÃO são nome de gente — o modelo já mandou "[Nome do cliente]" e
// "Cliente" como se fossem (14/08/2026: a reserva da Beatriz foi pro painel
// sem nome nenhum, recepção sem saber quem era). Placeholder vira vazio e o
// nome cai pro cadastro do CPF ou pro perfil do WhatsApp.
const NOMES_PLACEHOLDER = new Set([
  'cliente', 'cliente whatsapp', 'o cliente', 'nome', 'nome do cliente', 'nome cliente',
  'seu nome', 'sem nome', 'não informado', 'nao informado', 'n/a', 'na', 'nd', '-', '--',
  'x', 'xx', 'xxx', 'fulano', 'fulano de tal', 'teste', 'test',
]);

/** Nome utilizável, ou '' se veio vazio/placeholder. */
function nomeReal(valor: string | null | undefined): string {
  const s = (valor ?? '').trim().replace(/\s+/g, ' ');
  if (!s) return '';
  if (/^[[<{(]/.test(s)) return ''; // "[Nome do cliente]", "<nome>", "(nome)"
  if (NOMES_PLACEHOLDER.has(s.toLowerCase())) return '';
  if (s.replace(/[^\p{L}]/gu, '').length < 2) return '';
  return s.slice(0, 200);
}

/** Validação padrão de CPF (dígitos verificadores). */
function cpfValido(cpf: string): boolean {
  const d = cpf.replace(/\D/g, '');
  if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
  for (const t of [9, 10]) {
    let s = 0;
    for (let i = 0; i < t; i++) s += parseInt(d[i], 10) * (t + 1 - i);
    if (((s * 10) % 11) % 10 !== parseInt(d[t], 10)) return false;
  }
  return true;
}

/** Resumo de vagas por área numa data — texto pro modelo falar com o cliente. */
export async function consultarDisponibilidade(filialId: string, data: string, telefone?: string): Promise<string> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return 'Data inválida — use o formato YYYY-MM-DD.';
  if (data < hojeBr()) return 'Essa data já passou — peça uma data futura ao cliente.';

  const [filial] = await db
    .select({ reservaConfig: schema.filial.reservaConfig })
    .from(schema.filial)
    .where(eq(schema.filial.id, filialId))
    .limit(1);
  const cfg = filial?.reservaConfig;
  if (!cfg?.areas?.length) return 'Reservas indisponíveis no momento — transfira pra equipe.';

  if (cfg.excecoes?.some((e) => e.data === data && e.fechado)) {
    return `Sem vagas pra ${dataBr(data)} (data fechada pra reservas). Sugira outro dia.`;
  }
  const janela = await foraDaJanelaAtendimento(cfg, data);
  // Corte do dia passou mas a casa tem Lounge (área com taxa): a Nina ainda
  // pode vender o Lounge a quem quer chegar mais tarde (dono, 31/10/2026).
  const temLounge = cfg.areas.some((a) => a.ativo && !a.somenteEventos && a.taxaReserva);
  if (janela.bloqueado && !temLounge) return `Não dá pra reservar pra ${dataBr(data)}: ${janela.motivo}`;
  const soLounge = janela.bloqueado;

  const linhas: string[] = [];
  // Cliente VIP com prioridade: vê as mesas acima do teto de cada área
  const membro = telefone ? await membroPorTelefone(filialId, telefone).catch(() => null) : null;
  const prioridade = !!membro?.prioridadeReserva;
  if (membro) {
    linhas.push(
      `CLIENTE É CLIENTE VIP DA CASA (${membro.nivel})${prioridade ? ' — tem PRIORIDADE: as vagas abaixo já incluem as mesas reservadas pra membro' : ''}. Pode agradecer por ser Cliente VIP.`,
    );
  }
  // Consulta pra HOJE inclui a ocupação ao vivo e o corte dinâmico do dia
  if (data === hojeBr()) {
    const oc = await medirOcupacaoHoje(filialId, cfg);
    if (oc) linhas.push(`OCUPAÇÃO AGORA: ${oc.resumo}`);
  }
  if (soLounge) {
    linhas.push(
      `RESERVA GRATUITA FECHADA pra ${dataBr(data)}: ${janela.motivo} As áreas comuns são por ordem de chegada. ` +
        `MAS o Lounge (com taxa e garçom exclusivo) ainda pode ser reservado AQUI: se o cliente quer chegar mais tarde e topa a taxa, ofereça o Lounge com o valor desse dia e, se ele aceitar, use criar_reserva com a área do Lounge — o sistema gera o Pix na hora.`,
    );
  }
  // Feriado pela MESMA fonte da cobrança (lib/reservas/feriados) — o valor
  // que a Nina fala tem que ser o que o Pix cobra.
  const feriadoDia = await ehFeriadoOuProlongado(data).catch(() => false);
  // Até que hora ESSE dia aceita reserva (sáb/dom/feriado e alta estação fecham
  // mais cedo). Calculado antes das áreas: a linha de cada área comum precisa
  // mostrar o corte do dia, não o horaLimite dela (caso Jefferson, abaixo).
  const maxDoDia = await horaMaximaDoDia(cfg, data);
  const corteCurtoDoDia =
    data !== hojeBr() && cfg.atendimento && maxDoDia && maxDoDia !== cfg.atendimento.fim ? maxDoDia : null;
  for (const area of cfg.areas) {
    if (!area.ativo || area.somenteEventos) continue;
    if (soLounge && !area.taxaReserva) continue;
    const mesas = (area.mesas ?? []) as Array<{ numero: string | number; lugares: number }>;
    let livres = '';
    if (mesas.length > 0) {
      const ocupadas = await mesasOcupadas({
        filialId,
        data,
        area: area.nome,
        mesasValidas: mesas.map((m) => String(m.numero)),
      });
      const limite =
        typeof area.percentualReserva === 'number' && !prioridade
          ? Math.floor((mesas.length * area.percentualReserva) / 100)
          : mesas.length;
      // Pendente sem confirmação pesa pelo comparecimento histórico (dono 08/11).
      const contaTeto = await ocupadasParaTeto({ filialId, data, area: area.nome, ocupadas });
      const disponiveis = Math.min(mesas.length - ocupadas.size, Math.max(0, limite - contaTeto));
      const maiorMesa = Math.max(...mesas.map((m) => m.lugares));
      const lug = mesas.map((m) => m.lugares).sort((a, b) => a - b);
      const duasMaiores = lug.slice(-2).reduce((s, x) => s + x, 0);
      livres = disponiveis === 0
        ? 'LOTADA'
        : `${disponiveis} mesa(s) disponível(is); maior mesa: ${maiorMesa} pessoas; juntando 2 mesas atende grupo de até ${duasMaiores}; grupo maior: criar_reserva junta 3 ou mais mesas vizinhas livres (até ${MAX_MESAS_JUNTADAS})`;
    } else {
      livres = 'disponível';
    }
    // O valor DESSA data sai pronto (mesma conta do site, lib/reservas/
    // taxa-lounge). Regra do dono 31/10/2026: sáb, dom E FERIADO pagam sabDom
    // (antes feriado em dia de semana pagava dia útil — caso Rafa, 05/10), e
    // ÚLTIMA HORA: hoje, depois das 15h, lounge vazio (sem reserva no dia e
    // sem conta aberta) baixa R$ 100 pra tentar fechar.
    let taxa = '';
    if (area.taxaReserva) {
      const t = area.taxaReserva;
      const cheio = valorTaxaLounge(t, data, feriadoDia);
      const vazios = await loungesVaziosAgora(filialId, area.nome, data).catch(() => new Set<string>());
      const promo = valorTaxaLounge(t, data, feriadoDia, vazios.size > 0);
      const valorDia = promo < cheio
        ? `R$ ${promo} — PROMOÇÃO DE ÚLTIMA HORA (já passou das ${HORA_ULTIMA_HORA_LOUNGE.slice(0, 2)}h e ${vazios.size === 1 ? 'a mesa' : 'as mesas'} ${[...vazios].join(', ')} ${vazios.size === 1 ? 'está vazia' : 'estão vazias'}; o normal é R$ ${cheio}). Pode usar pra fechar: "hoje o Lounge está saindo por R$ ${promo}"`
        : `R$ ${cheio}`;
      taxa =
        ` — TEM TAXA (R$ ${t.diasUteis} dia útil / R$ ${t.sabDom} sáb, dom e feriado; no PRÓPRIO dia, depois das 15h, lounge que ainda está vazio sai com R$ 100 de desconto): dá pra fechar AQUI com criar_reserva (o sistema gera o Pix e manda na conversa; vale também depois do corte do dia, pra quem quer chegar mais tarde) ou o cliente faz pelo site reservas.prainhabar.com` +
        `. VALOR NESSA DATA (${diaDaSemana(data)}${feriadoDia ? ', feriado' : ''}): ${valorDia} — é o que o site cobra; informe ESSE valor, não o outro`;
    }
    // Caso Jefferson (20/11/2026): a consulta de SÁBADO dizia "(reserva só até
    // 18:00)" na Areia e no Deck e a Nina escreveu "Reservas até 18h" — a
    // criação recusa depois das 11:30. Em dia FUTURO com corte curto, a área
    // comum mostra o corte do dia. Hoje segue igual (o corte dinâmico vem na
    // linha OCUPAÇÃO AGORA), dia útil segue igual e área com taxa também (o
    // Lounge não tem esse corte).
    const corteNaArea =
      corteCurtoDoDia && !area.taxaReserva && (!area.horaLimite || corteCurtoDoDia < area.horaLimite)
        ? corteCurtoDoDia
        : null;
    const limiteHora = corteNaArea
      ? ` (reserva NESSE DIA só até ${corteNaArea})`
      : area.horaLimite
        ? ` (reserva só até ${area.horaLimite})`
        : '';
    linhas.push(`- ${area.nome}: ${livres}${limiteHora}${taxa}`);
  }
  // A janela do dia muda em sáb/dom/feriado (fecha mais cedo) — o modelo
  // precisa saber ANTES de sugerir horário, senão oferece tarde de sábado que
  // a criação vai recusar.
  let jan = '';
  if (cfg.atendimento && maxDoDia) {
    jan = `Horários aceitos NESSE DIA: ${cfg.atendimento.inicio} às ${maxDoDia}. `;
    if (maxDoDia !== cfg.atendimento.fim) {
      jan += `(sábado, domingo e feriado a reserva vai só até ${maxDoDia} — depois disso é por ordem de chegada, convide a pessoa a vir direto${temLounge ? '; quem quer garantir lugar mais tarde e topa a taxa pode reservar o Lounge, que não tem esse corte' : ''}). `;
    }
  }

  // PROCURA DO DIA FUTURO (caso Ednaira 01/09): a Nina prometeu "domingo de
  // feriadão vai estar calmo" usando a ocupação DE HOJE. Pra data futura, a
  // única verdade é a agenda de reservas daquele dia — e a Nina fala do
  // movimento SÓ com base nela, sem bola de cristal.
  let procura = '';
  if (data !== hojeBr()) {
    const [ag] = (await db.execute(sql`
      SELECT count(*)::int AS reservas, coalesce(sum(pessoas), 0)::int AS pessoas
      FROM reserva
      WHERE filial_id = ${filialId} AND data = ${data}::date AND status IN ('pendente','confirmada')
    `)) as unknown as Array<{ reservas: number; pessoas: number }>;
    const totalMesas = cfg.areas.filter((a) => a.ativo && !a.somenteEventos).reduce((s, a) => s + (a.mesas?.length ?? 0), 0);
    const especial = diaDeAltaProcura(data);
    const alta = especial !== null || (totalMesas > 0 && ag.reservas >= totalMesas * 0.3);
    const motivo = [
      especial ? `é ${especial} (a casa costuma LOTAR)` : null,
      ehFimDeSemana(data) && !especial ? 'é fim de semana' : null,
      `${ag.reservas} reserva(s) já na agenda (${ag.pessoas} pessoas)`,
    ].filter(Boolean).join('; ');
    procura = alta
      ? `PROCURA DESSE DIA: ALTA — ${motivo}. É PROIBIDO dizer que o dia "vai estar tranquilo" ou garantir mesa na chegada à tarde: seja honesta — a expectativa é de casa cheia, a recomendação é RESERVAR dentro da janela da manhã enquanto há vaga, e quem for chegar à tarde deve vir CEDO porque é ordem de chegada e pode ter espera. `
      : `PROCURA DESSE DIA até agora: ${motivo}. Mesmo assim, NUNCA prometa que o dia "vai estar tranquilo" — movimento futuro ninguém garante; ofereça a reserva da manhã como garantia e explique que a tarde é ordem de chegada. `;
  }
  return `Disponibilidade pra ${dataBr(data)} (${diaDaSemana(data)}${feriadoEmDiaDeSemana(data) ? ' — é feriado, mas continua sendo ' + diaDaSemana(data) + ': não chame de sábado nem de domingo' : ''}):\n${linhas.join('\n')}\n${procura}${jan}Reserva comum é gratuita hoje.`;
}

/** Onde fica uma mesa (área + lugares) — pra "mesa X fica em qual parte?". */
export async function consultarMesa(filialId: string, numeroMesa: string): Promise<string> {
  const num = (numeroMesa ?? '').replace(/\D/g, '');
  if (!num) return 'Número de mesa inválido — pergunte o número ao cliente.';
  const [filial] = await db
    .select({ reservaConfig: schema.filial.reservaConfig })
    .from(schema.filial)
    .where(eq(schema.filial.id, filialId))
    .limit(1);
  const areas = filial?.reservaConfig?.areas ?? [];
  for (const a of areas) {
    const mesas = (a.mesas ?? []) as Array<{ numero: string | number; lugares: number }>;
    const m = mesas.find((x) => String(x.numero) === num);
    if (m) {
      return `Mesa ${num}: fica na área ${a.nome}, com ${m.lugares} lugares.${a.somenteEventos ? ' (área reservada só pra eventos)' : ''}`;
    }
  }
  return `Mesa ${num} não está no mapa de reservas. Áreas e faixas: ${areas
    .filter((a) => (a.mesas ?? []).length > 0)
    .map((a) => `${a.nome} (${(a.mesas ?? [])[0]?.numero}–${(a.mesas ?? []).slice(-1)[0]?.numero})`)
    .join(', ')}. Confirme o número com o cliente ou transfira.`;
}

/** Reservas ativas (pendente/confirmada, de hoje em diante) do MESMO telefone
 *  da conversa — a mesma garantia do botão "cancelar" do lembrete: só quem tem
 *  o zap da reserva mexe nela. Usada por cancelar e remarcar. */
/** Identificador da reserva: o telefone da conversa (padrão) OU um telefone
 *  / CPF que o cliente informou ("foi pelo contato 79 99858-5306", "no CPF
 *  da minha esposa"). Caso Ingrid (13/09/2026): a reserva paga estava no
 *  número do marido e a Nina só procurava pelo número da conversa. */
export interface IdentReserva {
  telefone?: string | null;
  cpf?: string | null;
}

function identNormalizado(ident: IdentReserva): { cpf: string } | { suf: string } | null {
  const cpf = (ident.cpf ?? '').replace(/\D/g, '');
  if (cpf.length === 11) return { cpf };
  const suf = (ident.telefone ?? '').replace(/\D/g, '').slice(-8);
  if (suf.length === 8) return { suf };
  return null;
}

async function reservasAtivas(filialId: string, ident: IdentReserva) {
  const chave = identNormalizado(ident);
  if (!chave) return null;
  const filtroIdent =
    'cpf' in chave
      ? sql`regexp_replace(coalesce(${schema.reserva.clienteCpf}, ''), '\\D', '', 'g') = ${chave.cpf}`
      : sql`right(regexp_replace(${schema.reserva.clienteTelefone}, '\\D', '', 'g'), 8) = ${chave.suf}`;
  return db
    .select({
      id: schema.reserva.id,
      data: schema.reserva.data,
      hora: schema.reserva.hora,
      area: schema.reserva.area,
      mesa: schema.reserva.mesa,
      mesaJuntada: schema.reserva.mesaJuntada,
      pessoas: schema.reserva.pessoas,
      status: schema.reserva.status,
      nome: schema.reserva.clienteNome,
      telefone: schema.reserva.clienteTelefone,
      cancelToken: schema.reserva.cancelToken,
      pagamentoStatus: schema.reserva.pagamentoStatus,
      pagamentoId: schema.reserva.pagamentoId,
      pagamentoValor: schema.reserva.pagamentoValor,
      filialId: schema.reserva.filialId,
    })
    .from(schema.reserva)
    .where(
      and(
        eq(schema.reserva.filialId, filialId),
        filtroIdent,
        sql`${schema.reserva.status} IN ('pendente', 'confirmada')`,
        sql`${schema.reserva.data} >= current_date`,
      ),
    )
    .orderBy(schema.reserva.data, schema.reserva.hora)
    .limit(5);
}

type ReservasAtivas = NonNullable<Awaited<ReturnType<typeof reservasAtivas>>>;

/** O que a Nina faz quando remarcar/cancelar não acha reserva NO TELEFONE DA
 *  CONVERSA. Antes a ferramenta só dizia "se o cliente garantir que tem,
 *  transfira pra equipe" e ela oferecia a equipe sem procurar pelo nome — caso
 *  Fernando Santos (20/11/2026): a reserva estava no nome dele, feita pelo site
 *  com um dígito do celular errado. A equipe continua sendo o último passo. */
const DICA_RESERVA_OUTRO_TELEFONE =
  ' Ela pode estar em OUTRO telefone — no site é comum digitar o celular errado. ANTES de falar em equipe: peça o NOME COMPLETO ou o CPF de quem fez a reserva e chame localizar_reserva (ela acha pelo nome). Se o cliente garantir que tem e nem assim aparecer, transfira pra equipe.';

/** Segunda tentativa quando o telefone/CPF que o MODELO passou não achou nada.
 *
 *  Caso Rafa (05/10/2026): a reserva tinha sido criada 30 s antes NESTE mesmo
 *  telefone, o cliente pediu pra trocar o horário e a Nina mandou na ferramenta
 *  um identificador que não batia — a resposta foi "nenhuma reserva ativa…
 *  transfira pra equipe" e ela passou pra equipe uma reserva que estava ali
 *  (duas vezes; na terceira, sem identificador, remarcou na hora).
 *
 *  - `trocadas`: o MESMO número informado, lido no outro papel (CPF no campo
 *    do telefone e vice-versa) — continua sendo o dado que foi informado,
 *    então quem chama segue com elas.
 *  - `daConversa`: nada bateu, mas o telefone da conversa tem reserva ativa.
 *    Quem chama NÃO mexe nela sozinho (o cliente pode estar falando da reserva
 *    de outra pessoa): mostra pra Nina e ela chama de novo sem identificador. */
async function reservasPlanoB(
  filialId: string,
  p: { telefoneConversa: string; telefoneReserva?: string | null; cpfReserva?: string | null },
): Promise<{ trocadas: ReservasAtivas | null; daConversa: ReservasAtivas | null }> {
  const tel = (p.telefoneReserva ?? '').replace(/\D/g, '');
  const cpf = (p.cpfReserva ?? '').replace(/\D/g, '');
  const tentativas: IdentReserva[] = [];
  if (tel.length >= 8) tentativas.push({ telefone: tel }); // CPF válido tinha passado na frente do telefone
  if (tel.length === 11) tentativas.push({ cpf: tel }); // CPF no campo do telefone
  if (cpf.length >= 10) tentativas.push({ telefone: cpf }); // telefone no campo do CPF
  for (const ident of tentativas) {
    const achou = await reservasAtivas(filialId, ident);
    if (achou && achou.length > 0) return { trocadas: achou, daConversa: null };
  }
  const daConversa = await reservasAtivas(filialId, { telefone: p.telefoneConversa });
  return { trocadas: null, daConversa: daConversa && daConversa.length > 0 ? daConversa : null };
}

function avisoReservaDaConversa(ativas: ReservasAtivas, comoSeguir: string): string {
  const linhas = ativas.map(
    (r) =>
      `- ${dataBr(String(r.data))} às ${String(r.hora).slice(0, 5)}, ${r.area}, ${r.pessoas} pessoa(s), em nome de ${(r.nome ?? 'cliente').split(' ')[0]}${rotuloPago(r)}`,
  );
  return `Com o telefone/CPF que você passou NÃO achei reserva — mas o telefone DESTA conversa tem reserva ativa:\n${linhas.join('\n')}\nSe é dessa que o cliente está falando (ele reservou por aqui, ou não citou outro número), ${comoSeguir} SEM telefone_reserva e SEM cpf_reserva — esses campos são só pra reserva feita por OUTRA pessoa/número. NÃO transfira e NÃO diga que a reserva não existe. Só se ele falava da reserva de outra pessoa: confira com ele o número (DDD + 9 dígitos) ou o CPF de quem reservou.`;
}

function rotuloPago(r: { pagamentoStatus: string | null; pagamentoValor: string | null }): string {
  return r.pagamentoStatus === 'pago' ? ` — LOUNGE PAGO (R$ ${Number(r.pagamentoValor ?? 0).toFixed(2)}, sem tolerância de horário, a mesa é do cliente o dia todo)` : '';
}

/** Última tentativa antes do "não achei": a reserva pode estar em OUTRA casa
 *  do grupo. Caso 15/10/2026: o número do Prainha Bar também atende o Tabuará
 *  ("duas casas"), a cliente mandou o CPF de uma reserva de aniversário no
 *  Tabuará e a Nina, que só procurava na casa da conversa, respondeu duas vezes
 *  "não encontrei, me passe o telefone ou o CPF". Procura pelos mesmos
 *  identificadores (informados, trocados de papel e o telefone da conversa).
 *  Só informa: remarcar/cancelar continuam presos à casa da conversa. */
async function avisoReservaOutraCasa(
  filialId: string,
  p: { telefoneConversa: string; telefoneReserva?: string | null; cpfReserva?: string | null },
): Promise<string | null> {
  const tel = (p.telefoneReserva ?? '').replace(/\D/g, '');
  const cpf = (p.cpfReserva ?? '').replace(/\D/g, '');
  const chaves: Array<{ cpf: string } | { suf: string }> = [];
  if (cpf.length === 11) chaves.push({ cpf });
  if (tel.length === 11) chaves.push({ cpf: tel });
  if (tel.length >= 8) chaves.push({ suf: tel.slice(-8) });
  if (cpf.length >= 10) chaves.push({ suf: cpf.slice(-8) });
  const conversa = p.telefoneConversa.replace(/\D/g, '');
  if (conversa.length >= 8) chaves.push({ suf: conversa.slice(-8) });
  if (chaves.length === 0) return null;

  const [atual] = await db
    .select({ organizacaoId: schema.filial.organizacaoId })
    .from(schema.filial)
    .where(eq(schema.filial.id, filialId))
    .limit(1);
  if (!atual) return null;

  for (const chave of chaves) {
    const filtroIdent =
      'cpf' in chave
        ? sql`regexp_replace(coalesce(${schema.reserva.clienteCpf}, ''), '\\D', '', 'g') = ${chave.cpf}`
        : sql`right(regexp_replace(${schema.reserva.clienteTelefone}, '\\D', '', 'g'), 8) = ${chave.suf}`;
    const achadas = await db
      .select({
        casa: schema.filial.nome,
        data: schema.reserva.data,
        hora: schema.reserva.hora,
        area: schema.reserva.area,
        pessoas: schema.reserva.pessoas,
        nome: schema.reserva.clienteNome,
        pagamentoStatus: schema.reserva.pagamentoStatus,
        pagamentoValor: schema.reserva.pagamentoValor,
      })
      .from(schema.reserva)
      .innerJoin(schema.filial, eq(schema.filial.id, schema.reserva.filialId))
      .where(
        and(
          eq(schema.filial.organizacaoId, atual.organizacaoId),
          ne(schema.reserva.filialId, filialId),
          filtroIdent,
          sql`${schema.reserva.status} IN ('pendente', 'confirmada')`,
          sql`${schema.reserva.data} >= current_date`,
        ),
      )
      .orderBy(schema.reserva.data, schema.reserva.hora)
      .limit(5);
    if (achadas.length === 0) continue;
    const linhas = achadas.map(
      (r) =>
        `- ${nomeDaCasa(r.casa)}: ${dataBr(String(r.data))} às ${String(r.hora).slice(0, 5)}, ${r.area}, ${r.pessoas} pessoa(s), em nome de ${(r.nome ?? 'cliente').split(' ')[0]}${rotuloPago(r)}`,
    );
    return `Nesta casa NÃO há reserva com esse telefone/CPF — mas ACHEI em OUTRA casa do grupo:\n${linhas.join('\n')}\nNÃO diga que a reserva não existe e NÃO peça o telefone/CPF de novo. Confirme com o cliente em UMA frase (casa + primeiro nome + dia + hora) e responda a dúvida dele sobre essa reserva usando o que você sabe daquela casa. Mudar ou cancelar reserva de outra casa você NÃO faz por aqui: se ele pedir, passe pra casa certa (passagem) ou transfira pra equipe com o resumo.`;
  }
  return null;
}

/** Busca por NOME quando o telefone/CPF não acha (caso Maria Rafaela,
 *  09/11/2026): a reserva foi feita pelo SITE com outro telefone, a cliente só
 *  sabia o nome de quem reservou ("João Paula Guimarães Souza" × "Joao Paulo
 *  Guimaraes Souza" no cadastro) e a Nina desistiu e transferiu. Compara sem
 *  acento e aceita variação pequena (Paula/Paulo pelo prefixo); exige 2+
 *  partes do nome batendo (ou 1, se o cliente só deu uma) pra não entregar
 *  reserva de outra pessoa. */
function partesDoNome(nome: string): string[] {
  const semAcento = nome
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
  return semAcento.split(/[^a-z]+/).filter((t) => t.length >= 3 && t !== 'dos' && t !== 'das');
}

function parteBate(a: string, b: string): boolean {
  if (a === b) return true;
  // Variação de grafia/terminação: Paula≈Paulo, Guimaraes≈Guimarais.
  return a.length >= 4 && b.length >= 4 && a.slice(0, 4) === b.slice(0, 4) && Math.abs(a.length - b.length) <= 2;
}

async function reservasPorNome(filialId: string, nome: string): Promise<ReservasAtivas | null> {
  const procuradas = partesDoNome(nome);
  if (procuradas.length === 0) return null;
  const candidatas = await db
    .select({
      id: schema.reserva.id,
      data: schema.reserva.data,
      hora: schema.reserva.hora,
      area: schema.reserva.area,
      mesa: schema.reserva.mesa,
      mesaJuntada: schema.reserva.mesaJuntada,
      pessoas: schema.reserva.pessoas,
      status: schema.reserva.status,
      nome: schema.reserva.clienteNome,
      telefone: schema.reserva.clienteTelefone,
      cancelToken: schema.reserva.cancelToken,
      pagamentoStatus: schema.reserva.pagamentoStatus,
      pagamentoId: schema.reserva.pagamentoId,
      pagamentoValor: schema.reserva.pagamentoValor,
      filialId: schema.reserva.filialId,
    })
    .from(schema.reserva)
    .where(
      and(
        eq(schema.reserva.filialId, filialId),
        sql`${schema.reserva.status} IN ('pendente', 'confirmada')`,
        sql`${schema.reserva.data} >= current_date`,
      ),
    )
    .orderBy(schema.reserva.data, schema.reserva.hora)
    .limit(300);
  const minimo = Math.min(2, procuradas.length);
  const pontuadas = candidatas
    .map((r) => {
      const partes = partesDoNome(r.nome ?? '');
      const acertos = procuradas.filter((p) => partes.some((t) => parteBate(p, t))).length;
      return { r, acertos };
    })
    .filter((x) => x.acertos >= minimo)
    .sort((a, b) => b.acertos - a.acertos);
  if (pontuadas.length === 0) return null;
  const melhor = pontuadas[0].acertos;
  return pontuadas.filter((x) => x.acertos === melhor).slice(0, 5).map((x) => x.r);
}

/** Localiza reserva ativa por OUTRO telefone, por CPF ou pelo NOME de quem
 *  reservou (a reserva foi feita por outra pessoa/número). Devolve dados
 *  suficientes pra Nina CONFIRMAR com o cliente antes de mexer — sem expor
 *  telefone/CPF completo. */
export async function localizarReservaWhatsApp(p: {
  filialId: string;
  telefoneConversa: string;
  telefone?: string | null;
  cpf?: string | null;
  nome?: string | null;
}): Promise<string> {
  const ident: IdentReserva = p.cpf || p.telefone ? { telefone: p.telefone, cpf: p.cpf } : { telefone: p.telefoneConversa };
  const identValido = !!identNormalizado(ident);
  let ativas = identValido ? await reservasAtivas(p.filialId, ident) : null;
  let daConversa: ReservasAtivas | null = null;
  if ((p.cpf || p.telefone) && (!ativas || ativas.length === 0)) {
    const b = await reservasPlanoB(p.filialId, { telefoneConversa: p.telefoneConversa, telefoneReserva: p.telefone, cpfReserva: p.cpf });
    if (b.trocadas) ativas = b.trocadas;
    else daConversa = b.daConversa;
  }
  // Nada pelo telefone/CPF e o cliente deu um NOME → procura pelo nome.
  let achadaPorNome = false;
  if ((!ativas || ativas.length === 0) && (p.nome ?? '').trim()) {
    const porNome = await reservasPorNome(p.filialId, p.nome!.trim());
    if (porNome && porNome.length > 0) {
      ativas = porNome;
      achadaPorNome = true;
    }
  }
  if ((!ativas || ativas.length === 0) && daConversa) {
    return avisoReservaDaConversa(daConversa, 'siga com ela: pra alterar ou cancelar chame remarcar_reserva / cancelar_reserva');
  }
  if (!identValido && !ativas) return 'Identificador inválido: preciso de um telefone com DDD, um CPF de 11 dígitos ou o nome de quem reservou. Peça de novo ao cliente.';
  if (!ativas || ativas.length === 0) {
    const outra = await avisoReservaOutraCasa(p.filialId, { telefoneConversa: p.telefoneConversa, telefoneReserva: p.telefone, cpfReserva: p.cpf });
    if (outra) return outra;
    return `Nenhuma reserva ativa (de hoje em diante) nesse telefone/CPF${(p.nome ?? '').trim() ? '/nome' : ''}. Confira o número com o cliente (DDD + 9 dígitos) ou peça o CPF ou o NOME COMPLETO de quem fez a reserva. Se ele garantir que existe e nada aparecer, transfira pra equipe.`;
  }
  const linhas = ativas.map((r) => {
    const mesas = r.mesaJuntada ? `mesas ${textoMesas(r.mesa, r.mesaJuntada, ' + ')}` : r.mesa ? `mesa ${r.mesa}` : 'mesa a definir';
    const primeiro = (r.nome ?? 'cliente').split(' ')[0];
    return `- ${dataBr(String(r.data))} às ${String(r.hora).slice(0, 5)}, ${r.area} (${mesas}), ${r.pessoas} pessoa(s), em nome de ${primeiro}${rotuloPago(r)}`;
  });
  const comoUsar = achadaPorNome
    ? `telefone_reserva=${ativas[0].telefone}`
    : p.cpf
      ? `cpf_reserva=${p.cpf}`
      : `telefone_reserva=${p.telefone ?? p.telefoneConversa}`;
  const aviso = achadaPorNome
    ? ' Achei pelo NOME, então confirme com cuidado que é a pessoa certa — e NUNCA repita o telefone da reserva pro cliente.'
    : '';
  return `ENCONTREI ${ativas.length} reserva(s):\n${linhas.join('\n')}\nCONFIRME com o cliente em UMA frase (primeiro nome + dia + hora) antes de qualquer mudança.${aviso} Depois, pra alterar ou cancelar, chame remarcar_reserva / cancelar_reserva passando ${comoUsar} (e a data se houver mais de uma).`;
}

/** Cancela reserva ativa (pendente/confirmada, de hoje em diante) do MESMO
 *  telefone da conversa — ou de outro telefone/CPF informado (telefoneReserva
 *  / cpfReserva, depois de localizar_reserva). data desambigua se houver várias.
 *  ATENÇÃO: pra MUDAR horário/dia/pessoas use remarcarReservaWhatsApp — cancelar
 *  e criar de novo já deixou cliente sem mesa no meio do caminho (15/08). */
export async function cancelarReservaWhatsApp(p: {
  filialId: string;
  telefone: string;
  data?: string | null;
  telefoneReserva?: string | null;
  cpfReserva?: string | null;
}): Promise<string> {
  const ident: IdentReserva = p.cpfReserva || p.telefoneReserva ? { telefone: p.telefoneReserva, cpf: p.cpfReserva } : { telefone: p.telefone };
  let ativas = await reservasAtivas(p.filialId, ident);
  if ((p.cpfReserva || p.telefoneReserva) && (!ativas || ativas.length === 0)) {
    const b = await reservasPlanoB(p.filialId, { telefoneConversa: p.telefone, telefoneReserva: p.telefoneReserva, cpfReserva: p.cpfReserva });
    if (b.trocadas) ativas = b.trocadas;
    else if (b.daConversa) return avisoReservaDaConversa(b.daConversa, 'chame cancelar_reserva DE NOVO AGORA');
  }
  if (ativas === null) return 'Telefone/CPF inválido — confira com o cliente ou transfira pra equipe.';

  if (ativas.length === 0) {
    const outra = await avisoReservaOutraCasa(p.filialId, { telefoneConversa: p.telefone, telefoneReserva: p.telefoneReserva, cpfReserva: p.cpfReserva });
    if (outra) return outra;
    const evento = await avisoEventoPago(p.filialId, p.telefone).catch(() => null);
    if (evento) return evento;
    if (!p.cpfReserva && !p.telefoneReserva) return `Nenhuma reserva ativa encontrada neste telefone (pode já ter sido cancelada ou liberada por atraso).${DICA_RESERVA_OUTRO_TELEFONE}`;
    return 'Nenhuma reserva ativa encontrada neste telefone (pode já ter sido cancelada ou liberada por atraso). Se o cliente garantir que tem, transfira pra equipe.';
  }

  let alvo = ativas[0];
  if (p.data) {
    const daData = ativas.filter((r) => String(r.data) === p.data);
    if (daData.length === 0) {
      return `Não achei reserva ativa em ${dataBr(p.data)}. As ativas são: ${ativas.map((r) => `${dataBr(String(r.data))} às ${r.hora} (${r.area})`).join('; ')}. Pergunte qual o cliente quer cancelar.`;
    }
    alvo = daData[0];
  } else if (ativas.length > 1) {
    return `O cliente tem ${ativas.length} reservas ativas: ${ativas.map((r) => `${dataBr(String(r.data))} às ${r.hora} (${r.area}, ${r.pessoas} pessoas)`).join('; ')}. Pergunte QUAL cancelar e chame de novo com a data.`;
  }

  // Lounge PAGO não é derrubado pela Nina (pedido do Elison 22/09/2026):
  // cancelar + estorno é decisão da equipe.
  if (alvo.pagamentoStatus === 'pago') {
    return `NÃO CANCELEI: essa é uma reserva PAGA (${alvo.area}, ${dataBr(String(alvo.data))} às ${String(alvo.hora).slice(0, 5)}, R$ ${Number(alvo.pagamentoValor ?? 0).toFixed(2)}). Cancelamento de lounge pago é feito pela equipe. Explique a regra de estorno (48h+ integral / 24-48h metade / menos de 24h retido), diga que vai passar pra um colega concluir e chame transferir_para_humano com o resumo. Se o cliente só quer MUDAR o horário ou o dia, use remarcar_reserva — isso você faz.`;
  }

  await db
    .update(schema.reserva)
    .set({ status: 'cancelada', atualizadoEm: sql`now()` })
    .where(eq(schema.reserva.id, alvo.id));
  await registrarAlteracoesReserva(
    alvo.id,
    { status: alvo.status },
    { status: 'cancelada' },
    { tipo: 'cliente', nome: 'cliente via Nina (WhatsApp)' },
  );

  // Lounge pago: aplica a regra de estorno (48h+ integral / 24-48h 50% /
  // <24h retido) e informa a Nina do resultado pra ela explicar.
  const estorno = await estornarReservaSePago({ ...alvo, data: String(alvo.data) }).catch(() => null);
  const linhaEstorno = estorno ? ` PAGAMENTO: ${estorno.rotulo}. Explique isso ao cliente com clareza.` : '';

  const mesas = alvo.mesaJuntada ? `mesas ${textoMesas(alvo.mesa, alvo.mesaJuntada, ' + ')}` : alvo.mesa ? `mesa ${alvo.mesa}` : 'mesa';
  return `RESERVA CANCELADA: ${dataBr(String(alvo.data))} às ${alvo.hora}, ${alvo.area} (${mesas}), em nome de ${alvo.nome ?? 'cliente'}. A mesa foi liberada.${linhaEstorno} Confirme ao cliente com carinho e diga que quando quiser voltar é só chamar aqui que você reserva na hora.`;
}

/** Entrada de EVENTO paga (orcamento_evento) deste telefone — Terraço, salão
 *  da Tabuará etc. O estorno/cancelar só olhava `reserva` e a Nina dizia "não
 *  encontrei pagamento" pra quem pagou a entrada do evento (caso Tatiane,
 *  Terraço 11/11, 03/11/2026). Devolve o texto pra Nina, ou null. */
async function avisoEventoPago(filialId: string, telefone: string): Promise<string | null> {
  const suf = telefone.replace(/\D/g, '').slice(-8);
  if (suf.length < 8) return null;
  const rows = (await db.execute(sql`
    SELECT numero, data_evento::text AS data, hora, local, cliente_nome, entrada_valor,
           pagamento_status, pago_em
      FROM orcamento_evento
     WHERE filial_id = ${filialId}
       AND right(regexp_replace(coalesce(cliente_telefone, ''), '\\D', '', 'g'), 8) = ${suf}
       AND pagamento_status IS NOT NULL AND pagamento_status <> 'aguardando'
       AND pago_em IS NOT NULL
       AND data_evento >= current_date - interval '90 days'
     ORDER BY data_evento DESC
     LIMIT 3
  `)) as unknown as Array<{
    numero: number; data: string; hora: string | null; local: string | null; cliente_nome: string;
    entrada_valor: string | null; pagamento_status: string;
  }>;
  if (!rows.length) return null;
  const linhas = rows.map((r) => {
    const valor = Number(r.entrada_valor ?? 0).toFixed(2);
    const sit =
      r.pagamento_status === 'pago'
        ? 'entrada PAGA (o pagamento consta no sistema)'
        : r.pagamento_status === 'reembolsado' || r.pagamento_status.startsWith('estornado')
          ? 'entrada JÁ DEVOLVIDA'
          : `pagamento: ${r.pagamento_status}`;
    return `Orçamento de evento nº ${r.numero}: ${r.local ?? 'evento'}, ${dataBr(r.data)}${r.hora ? ` às ${r.hora}` : ''}, em nome de ${r.cliente_nome} — R$ ${valor} de ${sit}.`;
  });
  return `${linhas.join('\n')}\nISSO É EVENTO, NÃO RESERVA DE MESA: confirme ao cliente que o pagamento ESTÁ registrado (não diga que não encontrou). Cancelar evento ou devolver a entrada é decisão da EQUIPE — não prometa devolução nem negue; diga que vai passar pra um colega resolver e chame transferir_para_humano com o resumo (nº do orçamento, data, valor pago e o que o cliente quer).`;
}

/** Estorno de reserva paga (Lounge): acha a reserva COM pagamento deste
 *  telefone (inclui canceladas, últimos 90 dias), consulta a Cielo pra saber
 *  o MEIO do pagamento (cartão volta na fatura; Pix volta na conta de origem)
 *  e devolve a explicação pronta pra Nina. Caso Dr. Vitor (24/08): ele pagou
 *  no CARTÃO, mandou chave Pix e a equipe procurou um Pix que nunca existiu. */
export async function consultarEstornoWhatsApp(filialId: string, telefone: string): Promise<string> {
  const suf = telefone.replace(/\D/g, '').slice(-8);
  if (suf.length < 8) return 'Telefone da conversa inválido — transfira pra equipe.';

  const pagas = await db
    .select({
      id: schema.reserva.id,
      data: schema.reserva.data,
      hora: schema.reserva.hora,
      area: schema.reserva.area,
      status: schema.reserva.status,
      nome: schema.reserva.clienteNome,
      pagamentoStatus: schema.reserva.pagamentoStatus,
      pagamentoId: schema.reserva.pagamentoId,
      pagamentoValor: schema.reserva.pagamentoValor,
      /** dias desde a última mudança — no estorno_falhou, desde que a operadora negou */
      diasParado: sql<number>`greatest(0, (current_date - (${schema.reserva.atualizadoEm} AT TIME ZONE 'America/Sao_Paulo')::date))::int`,
    })
    .from(schema.reserva)
    .where(
      and(
        eq(schema.reserva.filialId, filialId),
        sql`right(regexp_replace(${schema.reserva.clienteTelefone}, '\\D', '', 'g'), 8) = ${suf}`,
        sql`${schema.reserva.pagamentoId} IS NOT NULL`,
        sql`${schema.reserva.data} >= current_date - interval '90 days'`,
      ),
    )
    .orderBy(sql`${schema.reserva.data} DESC`)
    .limit(3);

  if (pagas.length === 0) {
    const evento = await avisoEventoPago(filialId, telefone).catch(() => null);
    if (evento) return evento;
    return 'Não encontrei reserva com pagamento neste telefone (estorno só existe pra reserva de Lounge, que é paga). Se o cliente garantir que pagou, transfira pra equipe com os dados que ele passar.';
  }

  const linhas: string[] = [];
  for (const r of pagas) {
    const valor = Number(r.pagamentoValor ?? 0).toFixed(2);
    const cab = `Reserva de ${dataBr(String(r.data))} às ${r.hora ?? '?'} (${r.area}, ${r.nome ?? 'cliente'}) — R$ ${valor} pagos, situação da reserva: ${r.status}.`;

    // Meio de pagamento direto da Cielo (best-effort): define COMO volta.
    let meio = '';
    let confirmadoCielo = '';
    if (r.pagamentoId) {
      try {
        const pg = await queryPayment(r.pagamentoId, filialId);
        meio = pg.tipo === 'Pix' ? 'Pix' : pg.tipo ? 'cartão' : '';
        if (pg.estornadoCentavos > 0) {
          confirmadoCielo = ` A operadora CONFIRMA estorno de R$ ${(pg.estornadoCentavos / 100).toFixed(2)}${pg.dataEstorno ? ` em ${pg.dataEstorno.slice(0, 10).split('-').reverse().join('/')}` : ''}.`;
        }
      } catch {
        // sem Cielo agora — explica pelo status nosso mesmo
      }
    }
    const comoVolta =
      meio === 'cartão'
        ? 'O pagamento foi no CARTÃO: o valor volta como estorno NA FATURA do cartão (na atual ou na próxima, o banco leva até ~30 dias). NÃO volta como Pix — se o cliente mandou chave Pix, explique com carinho que ela não é necessária.'
        : meio === 'Pix'
          ? 'O pagamento foi no PIX: o valor volta automaticamente pra MESMA conta de onde saiu o Pix (não precisa informar chave). O banco leva alguns dias pra creditar.'
          : 'O valor volta pelo MESMO meio em que foi pago (cartão = estorno na fatura; Pix = volta pra conta de origem). Não é preciso informar chave Pix.';

    const st = r.pagamentoStatus ?? '';
    const diasTravado = Number(r.diasParado ?? 0);
    const situacao =
      st === 'estornado' || st === 'reembolsado'
        ? `ESTORNO INTEGRAL de R$ ${valor} JÁ PROCESSADO e aprovado.${confirmadoCielo} ${comoVolta}`
        : st === 'estornado_50'
          ? `ESTORNO DE 50% (R$ ${(Number(valor) / 2).toFixed(2)}) JÁ PROCESSADO — o restante foi retido pela regra de cancelamento entre 24h e 48h.${confirmadoCielo} ${comoVolta}`
          : st === 'retido'
            ? `Taxa RETIDA: o cancelamento foi com menos de 24h de antecedência, então os R$ ${valor} não retornam (regra combinada na reserva). Explique com carinho.`
            : st.startsWith('estorno_falhou') && diasTravado >= 3
              ? `ESTORNO ATRASADO — a operadora NÃO liberou a devolução de R$ ${st === 'estorno_falhou_50' ? (Number(valor) / 2).toFixed(2) : valor} e já são ${diasTravado} dias. O dinheiro AINDA NÃO voltou pro cliente. PROIBIDO dizer "em processamento", "o banco leva alguns dias" ou dar novo prazo. Peça desculpas pela demora, diga com clareza que a devolução automática não saiu e que a equipe financeira vai devolver o valor diretamente, e chame transferir_para_humano AGORA com o motivo "estorno travado na operadora há ${diasTravado} dias — devolver R$ ${st === 'estorno_falhou_50' ? (Number(valor) / 2).toFixed(2) : valor} na mão".`
            : st.startsWith('estorno_falhou')
              ? `Estorno EM PROCESSAMENTO: o sistema reprocessa automaticamente todo dia até a operadora aprovar. ${comoVolta} Se o cliente insistir que demorou demais, transfira pra equipe.`
              : st === 'pago'
                ? r.status === 'cancelada' || r.status === 'no_show'
                  ? 'Consta pagamento sem estorno registrado — transfira pra equipe verificar.'
                  : `A reserva está ATIVA e paga — não há estorno em andamento. Se o cliente quer cancelar, use cancelar_reserva (a regra: 48h+ antes devolve tudo; 24-48h devolve metade; menos de 24h retém).`
                : `Situação do pagamento: ${st || 'desconhecida'} — transfira pra equipe.`;

    linhas.push(`${cab} ${situacao}`);
  }

  return linhas.join('\n');
}

interface SlotAlocado {
  areaCfg: AreaReserva;
  mesa: string | null;
  mesaJuntada: string | null;
}

/** Todas as regras de "esse horário/área aceita reserva?" + alocação da mesa,
 *  compartilhadas entre criar e remarcar (o site faz o mesmo em
 *  api/reservar/[token]/confirmar). Devolve string = bloqueio pronto pro
 *  modelo falar; objeto = pode gravar.
 *  `excluirReservaId`: na remarcação, a própria reserva não briga com a mesa
 *  que ela já ocupa. */
/** Texto pra Nina quando o cliente pediu perto da passarela (Prainha Bar,
 *  Areia): a passarela fica à esquerda, onde começa a mesa 01. */
function notaPassarela(
  perto: boolean | undefined,
  area: string,
  mesa: string | null,
  juntada: string | null,
): string {
  if (!perto || !/areia/i.test(area) || !mesa) return '';
  const nums = [mesa, juntada].filter(Boolean).map((x) => parseInt(String(x), 10)).filter(Number.isFinite);
  const menor = nums.length ? Math.min(...nums) : NaN;
  const base = ' — PEDIU PERTO DA PASSARELA: peguei a mesa livre de MENOR número que cabe o grupo (a passarela fica do lado esquerdo, onde começa a mesa 01; quanto menor o número, mais perto)';
  if (Number.isFinite(menor) && menor > 13) {
    return `${base}. As primeiras mesas já estavam reservadas: seja honesta, diga que reservou a mais perto que tinha livre, sem prometer que fica colada na passarela`;
  }
  return base;
}

async function validarSlotEAlocarMesa(p: {
  filialId: string;
  cfg: ReservaConfig;
  data: string;
  hora: string;
  pessoas: number;
  area: string;
  excluirReservaId?: string;
  /** telefone do cliente — membro do Cliente VIP com prioridade passa do teto */
  telefone?: string;
  /** Só a CRIAÇÃO pela Nina (31/10/2026): área com taxa (Lounge) pode ser
   *  fechada aqui — a Nina cobra o Pix na conversa — e o Lounge não segue o
   *  corte do dia (é justamente pra quem quer chegar mais tarde). */
  permitirTaxa?: boolean;
  /** Cliente pediu mesa perto da passarela (Prainha Bar, Areia — dono
   *  31/10/2026: a passarela fica do lado esquerdo, onde começa a mesa 01).
   *  Em vez da menor mesa que cabe, pega a de MENOR NÚMERO que cabe. */
  pertoPassarela?: boolean;
  /** SEGURAR A MESA (dono 08/11/2026, caso Dra. Jéssica): reserva que o
   *  cliente JÁ TEM pra hoje, só empurrando o horário pra mais tarde, com a
   *  casa tranquila. Não é reserva nova: dia fechado e corte do dia não
   *  barram. Área, hora-limite e mesa livre continuam valendo. */
  seguraHoje?: boolean;
}): Promise<string | SlotAlocado> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.data)) return 'Data inválida (use YYYY-MM-DD).';
  if (!/^\d{2}:\d{2}$/.test(p.hora)) return 'Hora inválida (use HH:MM).';
  if (p.data < hojeBr()) return 'Essa data já passou. Peça uma data futura.';
  if (p.data === hojeBr()) {
    const agora = horaAgoraBr();
    const [h1, m1] = p.hora.split(':').map(Number);
    const [h0, m0] = agora.split(':').map(Number);
    const minutosAte = h1 * 60 + m1 - (h0 * 60 + m0);
    // Regra da casa (Elison 14/08): em cima da hora não se reserva mais —
    // o cliente vem direto e a recepção acomoda na mesa disponível.
    //
    // MAS a trava de 1h ignorava a casa vazia e batia de frente com o corte
    // dinâmico (16/08, caso Robson): 13:13 a Nina ofereceu "dá pra reservar
    // até as 17h", o cliente pediu 14h (47 min) e ela recusou por
    // antecedência — com 74 mesas a 27%. Casa com espaço = a recepção segura
    // uma mesa com meia hora tranquilamente, e o objetivo do corte dinâmico é
    // justamente ENCHER a casa. Então o mínimo vira 20 min quando há espaço;
    // casa movimentada (>=70%) mantém a hora cheia.
    // Segurar mesa que já existe não é reserva em cima da hora: só não pode
    // ser horário que já passou.
    if (p.seguraHoje && minutosAte < 0) return 'Esse horário já passou. Peça um horário mais tarde.';
    if (minutosAte < 60 && !p.seguraHoje) {
      const oc = await medirOcupacaoHoje(p.filialId, p.cfg);
      // Antes das 9h a casa abre vazia (23/10/2026, caso Charles às 08:58):
      // pedido pras 9h/9h30 de hoje entra sem antecedência mínima.
      const minimo = oc?.antesDeAbrir ? 0 : oc?.corteEstendido ? 20 : 60;
      if (minutosAte < minimo) {
        return `Em cima da hora não dá mais pra reservar (faltam ${minutosAte} min e o mínimo agora é ${minimo}). ${convite(oc)}`;
      }
    }
  }

  if (!p.seguraHoje && p.cfg.excecoes?.some((e) => e.data === p.data && e.fechado)) {
    return `Sem vagas pra ${dataBr(p.data)} (data fechada). Ofereça outro dia.`;
  }
  // Lounge pago pela Nina: o corte do dia (sáb/dom/feriado) não vale — a
  // regra do dono é oferecer o Lounge a quem quer chegar depois do corte.
  // Ainda respeita o horário de abertura e o horaLimite da área (abaixo).
  const areaComTaxa = p.permitirTaxa
    ? p.cfg.areas.find((a) => a.nome.toLowerCase() === p.area.trim().toLowerCase() && a.ativo && !a.somenteEventos && a.taxaReserva)
    : undefined;
  if (areaComTaxa && p.cfg.atendimento?.inicio && p.hora < p.cfg.atendimento.inicio) {
    return `${areaComTaxa.nome}: a casa só recebe a partir das ${p.cfg.atendimento.inicio}. Sugira um horário a partir daí.`;
  }
  const janela = areaComTaxa || p.seguraHoje ? { bloqueado: false as const, motivo: '' } : await foraDaJanelaAtendimento(p.cfg, p.data, p.hora);
  if (janela.bloqueado) {
    // CORTE DINÂMICO (regra do Elison): pedido pra HOJE barrado pelo corte
    // padrão, mas a casa está com espaço agora → libera até o corte
    // estendido (15:00/17:00 conforme a ocupação real), pra encher a casa.
    let liberadoPorOcupacao = false;
    if (p.data === hojeBr()) {
      const oc = await medirOcupacaoHoje(p.filialId, p.cfg);
      if (oc?.corteEstendido && p.hora <= oc.corteEstendido && horaAgoraBr() < oc.corteEstendido) {
        liberadoPorOcupacao = true;
      }
    }
    if (!liberadoPorOcupacao) {
      const antecipada = p.data !== hojeBr();
      // Caso Jussara (20/11/2026): pediu sábado às 16h pra 8–10, a Nina ofereceu
      // o Lounge e ela respondeu "Sim", "Pode", "Pode sim" — a cada sim a Nina
      // chamava criar_reserva com a área COMUM, levava este bloqueio (que só
      // falava em manhã) e repetia ao cliente a regra das 11h30. Quatro voltas
      // em 20 minutos até o Pix sair. O bloqueio agora diz a saída: fechar na
      // área com taxa, que não tem esse corte. Casa sem Lounge e remarcação
      // (permitirTaxa falso): texto igual ao de antes.
      const lounge = p.permitirTaxa
        ? p.cfg.areas.find((a) => a.ativo && !a.somenteEventos && a.taxaReserva)
        : undefined;
      const saidaLounge = lounge
        ? ` ATENÇÃO: a área que você mandou ("${p.area}") é comum e tem esse corte; ${lounge.nome} (com taxa) NÃO tem. Se o cliente JÁ ACEITOU ${lounge.nome} nesta conversa ("sim", "pode", "quero"), NÃO repita a regra do corte pra ele: chame criar_reserva de novo AGORA com area="${lounge.nome}", a mesma data e a mesma hora — o sistema gera o Pix. Se você ainda não ofereceu, ofereça ${lounge.nome} com a taxa desse dia a quem quer chegar depois do corte.`
        : '';
      if (antecipada) {
        return `Bloqueado: ${janela.motivo} Reserva antecipada nesse dia é só pela manhã — a tarde abre no PRÓPRIO dia conforme o movimento da casa (explique isso e ofereça a manhã, ou que a pessoa chame aqui no dia).${saidaLounge}`;
      }
      const oc = await medirOcupacaoHoje(p.filialId, p.cfg);
      return `Bloqueado: ${janela.motivo} ${convite(oc)}${saidaLounge}`;
    }
  }

  const areaCfg = p.cfg.areas.find((a) => a.nome.toLowerCase() === p.area.trim().toLowerCase());
  if (!areaCfg || !areaCfg.ativo || areaCfg.somenteEventos) {
    const validas = p.cfg.areas.filter((a) => a.ativo && !a.somenteEventos).map((a) => a.nome).join(', ');
    return `Área "${p.area}" indisponível. Áreas válidas: ${validas}.`;
  }
  if (areaCfg.taxaReserva && !p.permitirTaxa) {
    const valor = valorTaxaLounge(areaCfg.taxaReserva, p.data, await ehFeriadoOuProlongado(p.data).catch(() => false));
    return `${areaCfg.nome} tem taxa de R$ ${valor} paga por Pix — NÃO dá pra fechar por aqui. Explique a taxa e mande o cliente concluir em reservas.prainhabar.com.`;
  }
  // Lounge (área com taxa) pela Nina não tem hora-limite: dono 01/11/2026,
  // "o lounge pode ser até a hora que ele quiser". As outras áreas seguem.
  if (areaCfg.horaLimite && p.hora > areaCfg.horaLimite && !areaComTaxa) {
    return `${areaCfg.nome} aceita reserva só até ${areaCfg.horaLimite}. Sugira um horário até essa hora.`;
  }
  // Funcionamento por casa (caso Dudu, 10/11/2026): no Tabuará/Mar a hora
  // pedida tem que cair numa janela do dia — seg–qui o Tabuará fecha das 15h
  // às 18h, e só o horaLimite não barra uma reserva às 16h. Bar e filiais
  // fora do mapa: nada muda (horaForaDoFuncionamento devolve null).
  const foraFuncionamento = horaForaDoFuncionamento(p.filialId, p.data, p.hora);
  if (foraFuncionamento) {
    return `${foraFuncionamento} Ofereça um horário dentro do funcionamento.`;
  }

  // Alocação de mesa — menor mesa livre que cabe o grupo (regra do site).
  // Grupo maior que qualquer mesa: JUNTA DUAS mesas (mesa + mesaJuntada, o
  // mesmo recurso que a recepção usa no admin). Não coube em duas: junta 3 ou
  // mais vizinhas (desde 05/12/2026; antes era só com a equipe).
  const mesas = (areaCfg.mesas ?? []) as Array<{ numero: string | number; lugares: number }>;
  if (mesas.length === 0) return { areaCfg, mesa: null, mesaJuntada: null };

  const ocupadas = await mesasOcupadas({
    filialId: p.filialId,
    data: p.data,
    area: areaCfg.nome,
    mesasValidas: mesas.map((m) => String(m.numero)),
    excluirReservaId: p.excluirReservaId,
  });
  let limite =
    typeof areaCfg.percentualReserva === 'number'
      ? Math.floor((mesas.length * areaCfg.percentualReserva) / 100)
      : mesas.length;
  // Pendente sem confirmação pesa pelo comparecimento histórico (dono 08/11):
  // abre vaga no teto, a mesa física continua presa.
  const contaTeto = await ocupadasParaTeto({
    filialId: p.filialId, data: p.data, area: areaCfg.nome, ocupadas, excluirReservaId: p.excluirReservaId,
  });
  if (contaTeto >= limite - 1 && limite < mesas.length && p.telefone) {
    // perto/no teto: membro do Cliente VIP com prioridade usa a área inteira
    const m = await membroPorTelefone(p.filialId, p.telefone).catch(() => null);
    if (m?.prioridadeReserva) limite = mesas.length;
  }
  if (contaTeto >= limite || ocupadas.size >= mesas.length) {
    return `${areaCfg.nome} lotada pra ${dataBr(p.data)}. Ofereça outra área ou outro dia.`;
  }
  const ordenadas = mesas.slice().sort((a, b) => a.lugares - b.lugares);
  const livres = ordenadas.filter((m) => !ocupadas.has(String(m.numero)));
  const passarela = !!p.pertoPassarela && /areia/i.test(areaCfg.nome);
  const numMesa = (m: { numero: string | number }) => {
    const n = parseInt(String(m.numero), 10);
    return Number.isFinite(n) ? n : 9999;
  };
  const unica = passarela
    ? livres.filter((m) => m.lugares >= p.pessoas).sort((a, b) => numMesa(a) - numMesa(b))[0]
    : livres.find((m) => m.lugares >= p.pessoas);
  if (unica) return { areaCfg, mesa: String(unica.numero), mesaJuntada: null };

  // Tenta juntar DUAS mesas livres (par de menor capacidade que atende).
  // Casa que não emenda mesa (cfg.juntarMesas === false) pula isso: grupo que
  // não cabe numa mesa só é assunto da equipe, não do sistema.
  // Só junta mesa ENCOSTADA (do lado, na frente, atrás) — regra do dono
  // 14/10/2026: não dá pra juntar a 1 com a 20. Vizinhas = a mesma planta da
  // tela de Reservas (lib/reservas/vizinhas). Até aqui a Nina emendava par
  // longe (Areia 1+8, 5+21, 1+18).
  const planta = plantaDoEspaco(p.filialId, areaCfg.nome, mesas.map((m) => String(m.numero)));
  let par: [(typeof livres)[number], (typeof livres)[number]] | null = null;
  let parLonge = false;
  if (p.cfg.juntarMesas !== false && limite - ocupadas.size >= 2) {
    for (let i = 0; i < livres.length; i++) {
      for (let j = i + 1; j < livres.length; j++) {
        const soma = livres[i].lugares + livres[j].lugares;
        if (soma < p.pessoas) continue;
        if (!saoVizinhas(planta.vizinhas, String(livres[i].numero), String(livres[j].numero))) {
          parLonge = true;
          continue;
        }
        if (passarela) {
          // perto da passarela: o par que começa no menor número; empate → menor soma
          const menor = Math.min(numMesa(livres[i]), numMesa(livres[j]));
          const menorPar = par ? Math.min(numMesa(par[0]), numMesa(par[1])) : Infinity;
          if (!par || menor < menorPar || (menor === menorPar && soma < par[0].lugares + par[1].lugares)) {
            par = [livres[i], livres[j]];
          }
          continue;
        }
        if (!par || soma < par[0].lugares + par[1].lugares) {
          par = [livres[i], livres[j]];
        }
      }
    }
  }
  if (par) return { areaCfg, mesa: String(par[0].numero), mesaJuntada: String(par[1].numero) };
  // TRÊS OU MAIS mesas encostadas (dono, 05/12/2026: "ela não só pode montar,
  // como já está autorizada a montar" — caso Dany Raich, 20 pessoas com a casa
  // vazia foram pra fila da equipe). Só quando o par não resolveu; respeita o
  // mesmo teto da área (cada mesa do grupo conta) e só emenda mesa vizinha.
  if (p.cfg.juntarMesas !== false) {
    const folga = limite - ocupadas.size;
    const grupo = folga >= 3
      ? mesasVizinhasProGrupo({
          livres,
          vizinhas: planta.vizinhas,
          pessoas: p.pessoas,
          maxMesas: Math.min(MAX_MESAS_JUNTADAS, folga),
          passarela,
        })
      : null;
    if (grupo && grupo.length >= 2) {
      return { areaCfg, mesa: grupo[0], mesaJuntada: serializeJuntadas(grupo.slice(1), grupo[0]) };
    }
  }
  if (parLonge) {
    return `${areaCfg.nome} não tem duas mesas livres ENCOSTADAS uma na outra pra ${p.pessoas} pessoas em ${dataBr(p.data)} (só se junta mesa vizinha; as livres estão separadas). Ofereça outra área ou outro dia, ou transfira pra equipe.`;
  }

  if (p.cfg.juntarMesas === false) {
    const maior = ordenadas.length ? ordenadas[ordenadas.length - 1].lugares : 0;
    return `Grupo de ${p.pessoas} não cabe em ${areaCfg.nome} (maior mesa: ${maior} lugares) e esta casa não junta mesas. Ofereça outra área ou transfira pra equipe.`;
  }

  const duasMaiores = ordenadas.slice(-2).reduce((s, m) => s + m.lugares, 0);
  if (p.pessoas > duasMaiores) {
    return `Grupo de ${p.pessoas} não cabe em ${areaCfg.nome} em ${dataBr(p.data)}: não há mesas vizinhas livres suficientes pra juntar (duas mesas dão até ${duasMaiores}; tentei juntar até ${MAX_MESAS_JUNTADAS} encostadas, dentro do limite de reservas da área). Tente outra área gratuita; se nenhuma der, transfira pra equipe com pessoas, dia e horário.`;
  }
  return `${areaCfg.nome} sem mesas suficientes livres pra ${p.pessoas} pessoas em ${dataBr(p.data)}. Ofereça outra área ou outro dia.`;
}

export interface DadosCriarReserva {
  filialId: string;
  filialNome: string;
  telefone: string; // digitos com DDI (from da conversa)
  data: string; // YYYY-MM-DD
  hora: string; // HH:MM
  pessoas: number;
  area: string;
  /** CPF de quem reserva (preferido — o nome sai do cadastro). */
  cpf?: string | null;
  /** Nome: só quando o cliente não quer dar CPF, ou pra reserva em outro nome. */
  nome?: string | null;
  /** Nome do perfil do WhatsApp (fallback de exibição). */
  nomePerfil?: string | null;
  observacao?: string | null;
  /** Pediu mesa perto da passarela (ver validarSlotEAlocarMesa). */
  pertoPassarela?: boolean;
}

/** Consultas PAGAS ao SPC que a Nina pode disparar por filial em 1 hora —
 *  mesmo teto da reserva pelo site. CPF já consultado sai do cache, de graça. */
const TETO_SPC_HORA_NINA = 40;

/** Nome completo de quem é o CPF, pela cascata de @/lib/identificar-cpf.
 *  '' quando ninguém conhece (ou a consulta falhou) — a reserva segue. */
async function nomePeloCpf(cpf: string, filialId: string): Promise<string> {
  try {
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
          .where(and(eq(schema.spcConsulta.filialId, filialId), gte(schema.spcConsulta.consultadoEm, sql`now() - interval '1 hour'`)));
        if (n >= TETO_SPC_HORA_NINA) permitirSpc = false;
      }
    }
    const r = await identificarPorCpf(cpf, filialId, { permitirSpc });
    const nome = nomeReal(r.dados.nome);
    console.log(`[nina] ferramenta nome pelo CPF: fonte=${r.fonte} achou=${nome ? 'sim' : 'não'}${r.erroSpc ? ` erroSpc=${r.erroSpc}` : ''}`);
    return nome;
  } catch (e) {
    console.warn('[nina] nome pelo CPF falhou —', e instanceof Error ? e.message : e);
    return '';
  }
}

/** Cria a reserva com as MESMAS validações do site. Retorna texto pro modelo
 *  (sucesso com resumo, ou o motivo do bloqueio pra oferecer alternativa). */
export async function criarReservaWhatsApp(p: DadosCriarReserva): Promise<string> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.data)) return 'Data inválida (use YYYY-MM-DD).';
  if (!/^\d{2}:\d{2}$/.test(p.hora)) return 'Hora inválida (use HH:MM).';
  const pessoas = Math.min(Math.max(Math.round(p.pessoas), 1), 99);

  // Identificação: CPF preferido (nome sai do cadastro do cliente); nome só
  // como fallback. Regra do Elison 14/08 — reserva sem identificação não sai.
  const cpfDigitos = (p.cpf ?? '').replace(/\D/g, '');
  let clienteCpf: string | null = null;
  let nome = nomeReal(p.nome);
  let nomeVeioDoCpf = false;
  if (cpfDigitos) {
    if (!cpfValido(cpfDigitos)) {
      return 'CPF inválido (dígito verificador não bate) — peça pro cliente conferir os 11 dígitos.';
    }
    clienteCpf = cpfDigitos;
    if (!nome) {
      const [cli] = (await db.execute(sql`
        SELECT nome FROM cliente
        WHERE filial_id = ${p.filialId}
          AND data_delete IS NULL
          AND regexp_replace(coalesce(cpf_ou_cnpj, ''), '\\D', '', 'g') = ${cpfDigitos}
        LIMIT 1
      `)) as unknown as Array<{ nome: string | null }>;
      if (cli?.nome?.trim()) nome = nomeReal(cli.nome);
    }
    // Não achou no cadastro desta casa: mesmo caminho da reserva pelo site
    // (casas irmãs → base do grupo → cache do SPC → SPC). Em 09/10 um cliente
    // mandou só o CPF e a reserva saiu como "Cliente WhatsApp" — o dono cobrou:
    // o caminho já existia no site e a Nina não usava.
    if (!nome) {
      const achado = await nomePeloCpf(cpfDigitos, p.filialId);
      if (achado) {
        nome = achado;
        nomeVeioDoCpf = true;
      }
    }
  }
  // Sem nome dito: usa o nome do perfil do WhatsApp (é de quem está falando).
  if (!nome) nome = nomeReal(p.nomePerfil);
  if (!clienteCpf && !nome) {
    return 'Falta identificar a reserva: peça o CPF do cliente (preferido — o nome sai do cadastro). Se ele não quiser informar, peça o nome DE VERDADE — nunca escreva "Cliente" nem coisa parecida no lugar do nome.';
  }
  if (!nome) nome = 'Cliente WhatsApp';

  const [filial] = await db
    .select({ reservaConfig: schema.filial.reservaConfig })
    .from(schema.filial)
    .where(eq(schema.filial.id, p.filialId))
    .limit(1);
  const cfg = filial?.reservaConfig;
  if (!cfg?.areas?.length) return 'Reservas indisponíveis no momento — transfira pra equipe.';

  // Já tem mesa nesse dia? (14/08/2026: a Nina criou DUAS reservas com 18s de
  // diferença na mesma conversa, e a cliente já tinha uma feita pelo site —
  // 3 mesas presas pro mesmo grupo de 3 pessoas.) Compara pelos 8 últimos
  // dígitos, então pega também a reserva feita por outro canal.
  const sufTel = p.telefone.replace(/\D/g, '').slice(-8);
  if (sufTel.length === 8) {
    const [jaTem] = await db
      .select({ hora: schema.reserva.hora, area: schema.reserva.area, mesa: schema.reserva.mesa, canal: schema.reserva.canal })
      .from(schema.reserva)
      .where(
        and(
          eq(schema.reserva.filialId, p.filialId),
          eq(schema.reserva.data, p.data),
          sql`right(regexp_replace(${schema.reserva.clienteTelefone}, '\\D', '', 'g'), 8) = ${sufTel}`,
          sql`${schema.reserva.status} IN ('pendente', 'confirmada', 'sentada')`,
        ),
      )
      .limit(1);
    if (jaTem) {
      return `NÃO CRIEI: esse telefone JÁ TEM reserva ativa em ${dataBr(p.data)} às ${String(jaTem.hora).slice(0, 5)} na ${jaTem.area}${jaTem.mesa ? ` (mesa ${jaTem.mesa})` : ''}${jaTem.canal && jaTem.canal !== 'whatsapp' ? ` — feita pelo ${jaTem.canal}` : ''}. Confirme ao cliente que a mesa dele já está garantida. Se ele quer MUDAR horário/pessoas/área, use remarcar_reserva; se quer de verdade uma SEGUNDA mesa pra outro grupo, transfira pra equipe.`;
    }
  }

  const slot = await validarSlotEAlocarMesa({
    filialId: p.filialId,
    cfg,
    data: p.data,
    hora: p.hora,
    pessoas,
    area: p.area,
    telefone: p.telefone,
    permitirTaxa: true,
    pertoPassarela: p.pertoPassarela,
  });
  if (typeof slot === 'string') return slot;
  const { areaCfg, mesa: mesaAlocada, mesaJuntada: mesaJuntadaAlocada } = slot;

  const valorAtual = typeof cfg.valorAtual === 'number' ? cfg.valorAtual : 0;
  const cancelToken = randomBytes(24).toString('hex');

  // Nome da atendente da casa da reserva (20/10/2026: reserva da Prainha Mar
  // feita pela Marina saía "feita pela Nina"). Sem config, continua "Nina".
  const [cfgAtend] = await db
    .select({ nome: schema.atendimentoConfig.nomeAtendente })
    .from(schema.atendimentoConfig)
    .where(eq(schema.atendimentoConfig.filialId, p.filialId))
    .limit(1)
    .catch(() => []);
  const atendente = cfgAtend?.nome?.trim() || 'Nina';
  const pelaAtendente = `${/o$/i.test(atendente) ? 'pelo' : 'pela'} ${atendente}`; // Otávio → "pelo"

  const [criada] = await db.insert(schema.reserva).values({
    filialId: p.filialId,
    clienteNome: nome,
    clienteTelefone: p.telefone,
    clienteCpf,
    ...(await ligacaoDaReserva(p.filialId, { telefone: p.telefone, cpf: clienteCpf })),
    pessoas,
    data: p.data,
    hora: p.hora,
    status: 'pendente',
    area: areaCfg.nome,
    mesa: mesaAlocada,
    mesaJuntada: mesaJuntadaAlocada,
    canal: 'whatsapp',
    observacao: p.observacao?.trim() ? `${p.observacao.trim().slice(0, 1900)} (via ${atendente})` : `Reserva feita ${pelaAtendente} (WhatsApp)`,
    valor: String(valorAtual.toFixed(2)),
    cancelToken,
  }).returning({ id: schema.reserva.id });

  // LOUNGE PELA NINA (dono, 31/10/2026: "se a pessoa já quer chegar mais
  // tarde e não está preocupada com o valor, oferece o lounge e cobra"): a
  // reserva fica de pé e o Pix sai 'cobrado' (não expira, não derruba a
  // mesa). A confirmação vai quando o Pix cair (marcarReservaPaga). Lounge
  // não tem tolerância de no-show, então sem aviso de 15 min.
  if (areaCfg.taxaReserva && criada) {
    const mesaTxtL = mesaAlocada ? ` (mesa ${textoMesas(mesaAlocada, mesaJuntadaAlocada, ' + ')})` : '';
    const nomeL = nomeVeioDoCpf ? nome.split(' ')[0] : nome;
    try {
      const cob = await cobrarTaxaReserva(criada.id);
      if (cob.ok) {
        return (
          `RESERVA DO LOUNGE CRIADA: ${dataBr(p.data)} às ${p.hora}, ${pessoas} pessoa(s), ${areaCfg.nome}${mesaTxtL}, em nome de ${nomeL}. ` +
          `Taxa de R$ ${cob.valor.toFixed(2).replace('.', ',')} (valor desse dia), com garçom exclusivo. ` +
          `O Pix copia e cola SAI AUTOMATICAMENTE numa mensagem separada logo depois da sua — NÃO escreva o código do Pix nem link de site. ` +
          `Na sua mensagem: confirme os dados da reserva em uma frase, diga o valor da taxa e peça pra copiar a mensagem seguinte e colar no app do banco; ` +
          `a reserva fica confirmada quando o Pix cair (a confirmação chega aqui sozinha). No Lounge não tem os 15 minutos de tolerância.\n` +
          `PIX_LOUNGE: ${cob.pixCopiaECola}`
        );
      }
      console.warn('[nina] Pix do Lounge não saiu:', cob.erro);
    } catch (e) {
      console.error('[nina] Pix do Lounge falhou:', e instanceof Error ? e.message : e);
    }
    return `RESERVA DO LOUNGE CRIADA (${dataBr(p.data)} às ${p.hora}, ${areaCfg.nome}${mesaTxtL}, em nome de ${nomeL}), mas o Pix da taxa NÃO saiu agora. Diga ao cliente que a mesa está separada e que a equipe manda o Pix da taxa aqui em instantes, e TRANSFIRA pra equipe (motivo: gerar o Pix da taxa do Lounge pelo botão "Cobrar taxa" na agenda).`;
  }

  // Mesmos disparos do site: confirmação rica + tolerância; se for pra HOJE,
  // o lembrete com botões de confirmar/cancelar (cron da véspera não alcança).
  try {
    const [a, m, d] = p.data.split('-');
    const ok = await enviarConfirmacaoReserva(p.telefone, {
      nome,
      data: `${d}/${m}/${a}`,
      hora: p.hora,
      local: areaCfg.nome,
      pessoas: String(pessoas),
      linkCancelar: `https://app.prainhabar.com/reservar/cancelar/${cancelToken}`,
    }, p.filialId);
    if (ok) await enviarAvisoTolerancia(p.telefone, nome, p.filialId);
    if (p.data === hojeBr() && lembreteReservaConfigurado()) {
      await enviarLembreteReserva(p.telefone, {
        nome: nome.split(' ')[0] || 'tudo bem',
        data: `${d}/${m}/${a}`,
        hora: p.hora,
        local: `${p.filialNome} · ${areaCfg.nome}`,
        token: cancelToken,
      }, p.filialId);
    }
  } catch {
    // best-effort — a reserva já está criada
  }

  // CPF novo e cadastro do cliente sem CPF: mesmo write-back do site
  // (agente atualiza o Consumer). Best-effort, nunca trava a reserva.
  if (clienteCpf) {
    try {
      const local = p.telefone.slice(-11);
      const [cli] = (await db.execute(sql`
        SELECT codigo_externo, cpf_ou_cnpj FROM cliente
        WHERE filial_id = ${p.filialId} AND data_delete IS NULL
          AND regexp_replace(coalesce(telefone, ''), '\\D', '', 'g') LIKE ${'%' + local}
        LIMIT 1
      `)) as unknown as Array<{ codigo_externo: number | null; cpf_ou_cnpj: string | null }>;
      if (cli && cli.codigo_externo && !cli.cpf_ou_cnpj?.trim()) {
        await db.insert(schema.agenteComando).values({
          filialId: p.filialId,
          tipo: 'atualizar_cliente',
          payload: { codigoExterno: cli.codigo_externo, campos: { cnpjOuCpf: clienteCpf } },
        });
      }
    } catch {
      // write-back é bônus
    }
  }

  const mesaTxt = mesaJuntadaAlocada
    ? ` (mesas ${textoMesas(mesaAlocada, mesaJuntadaAlocada, ' + ')} juntadas pro grupo)`
    : mesaAlocada
      ? ` (mesa ${mesaAlocada})`
      : '';
  const cpfTxt = clienteCpf ? ` (CPF final ${clienteCpf.slice(-3)})` : '';
  return `RESERVA CRIADA: ${dataBr(p.data)} às ${p.hora}, ${pessoas} pessoa(s), ${areaCfg.nome}${mesaTxt}${notaPassarela(p.pertoPassarela, areaCfg.nome, mesaAlocada, mesaJuntadaAlocada)}, em nome de ${nomeVeioDoCpf ? nome.split(' ')[0] : nome}${cpfTxt}. Gratuita. Confirme ao cliente em uma frase (cite o nome${nomeVeioDoCpf ? ' — só esse primeiro nome, que saiu do cadastro do CPF; não peça nem invente sobrenome' : ''}; do CPF, no máximo os 3 últimos dígitos) e avise que a mesa fica guardada por 15 minutos após o horário.`;
}

/** Remarca a reserva EXISTENTE (hora, dia, pessoas e/ou área) — a mesma
 *  reserva muda de lugar, sem passar por "cancela e cria de novo".
 *
 *  Por que existe (15/08/2026): a Nina cancelava e só DEPOIS ia criar a nova;
 *  numa conversa real ela cancelou a de 13h, mandou "me avisa que faço na
 *  hora" e nunca criou — cliente ficou sem mesa e a mesa foi pro estoque.
 *  Aqui, se o horário novo não der, NADA muda: a reserva antiga continua de pé
 *  e a Nina oferece outra opção. */
export async function remarcarReservaWhatsApp(p: {
  filialId: string;
  filialNome: string;
  telefone: string;
  /** Data da reserva ATUAL, pra desambiguar quando o cliente tem várias. */
  dataAtual?: string | null;
  novaData?: string | null;
  novaHora?: string | null;
  novasPessoas?: number | null;
  novaArea?: string | null;
  /** Reserva feita por OUTRO telefone / CPF (depois de localizar_reserva). */
  telefoneReserva?: string | null;
  cpfReserva?: string | null;
  /** Quer mesa perto da passarela (realoca a mesa mesmo sem mudar o resto). */
  pertoPassarela?: boolean;
}): Promise<string> {
  const ident: IdentReserva = p.cpfReserva || p.telefoneReserva ? { telefone: p.telefoneReserva, cpf: p.cpfReserva } : { telefone: p.telefone };
  let ativas = await reservasAtivas(p.filialId, ident);
  if ((p.cpfReserva || p.telefoneReserva) && (!ativas || ativas.length === 0)) {
    const b = await reservasPlanoB(p.filialId, { telefoneConversa: p.telefone, telefoneReserva: p.telefoneReserva, cpfReserva: p.cpfReserva });
    if (b.trocadas) ativas = b.trocadas;
    else if (b.daConversa) return avisoReservaDaConversa(b.daConversa, 'chame remarcar_reserva DE NOVO AGORA');
  }
  if (ativas === null) return 'Telefone/CPF inválido — confira com o cliente ou transfira pra equipe.';
  if (ativas.length === 0) {
    const outra = await avisoReservaOutraCasa(p.filialId, { telefoneConversa: p.telefone, telefoneReserva: p.telefoneReserva, cpfReserva: p.cpfReserva });
    if (outra) return outra;
    // Procurou só no telefone da conversa e não achou: antes da equipe, o nome
    // (caso Fernando Santos, 20/11/2026 — reserva do site com um dígito do
    // celular errado; localizar_reserva por nome acharia na hora).
    if (!p.cpfReserva && !p.telefoneReserva) return `Nenhuma reserva ativa neste telefone pra remarcar (pode já ter sido cancelada ou liberada por atraso).${DICA_RESERVA_OUTRO_TELEFONE}`;
    return 'Nenhuma reserva ativa neste telefone pra remarcar (pode já ter sido cancelada ou liberada por atraso). Se o cliente garantir que tem, transfira pra equipe.';
  }

  let alvo = ativas[0];
  if (p.dataAtual) {
    const daData = ativas.filter((r) => String(r.data) === p.dataAtual);
    if (daData.length === 0) {
      return `Não achei reserva ativa em ${dataBr(p.dataAtual)}. As ativas são: ${ativas.map((r) => `${dataBr(String(r.data))} às ${r.hora} (${r.area})`).join('; ')}. Pergunte qual o cliente quer remarcar.`;
    }
    alvo = daData[0];
  } else if (ativas.length > 1) {
    return `O cliente tem ${ativas.length} reservas ativas: ${ativas.map((r) => `${dataBr(String(r.data))} às ${r.hora} (${r.area}, ${r.pessoas} pessoas)`).join('; ')}. Pergunte QUAL remarcar e chame de novo com a data atual dela.`;
  }

  const data = p.novaData?.trim() || String(alvo.data);
  const hora = (p.novaHora?.trim() || String(alvo.hora)).slice(0, 5);
  const pessoas = p.novasPessoas && p.novasPessoas > 0 ? Math.min(Math.round(p.novasPessoas), 99) : alvo.pessoas;
  const area = p.novaArea?.trim() || alvo.area || '';
  if (!area) return 'Essa reserva está sem área definida no sistema — transfira pra equipe ajustar.';
  const horaAtual = String(alvo.hora).slice(0, 5);
  if (!p.pertoPassarela && data === String(alvo.data) && hora === horaAtual && pessoas === alvo.pessoas && area === alvo.area) {
    // "Mudar pra X" quando a reserva JÁ está em X: é pedido ATENDIDO, não
    // erro. A resposta antiga ("confirme o que ele quer mudar") criava loop
    // infinito — a Nina re-perguntava, o cliente dizia SIM, e de novo
    // (caso Shaulla 25/08: 3 voltas do mesmo "certo?").
    const mesaTxt = alvo.mesaJuntada ? `mesas ${textoMesas(alvo.mesa, alvo.mesaJuntada, ' + ')}` : alvo.mesa ? `mesa ${alvo.mesa}` : 'mesa';
    return `A RESERVA JÁ ESTÁ EXATAMENTE ASSIM: ${dataBr(String(alvo.data))} às ${horaAtual}, ${alvo.pessoas} pessoa(s) na ${alvo.area} (${mesaTxt}). O pedido do cliente já está atendido — responda como BOA NOTÍCIA ("sua reserva já está marcada pras ${horaAtual}, tá garantida!") e NÃO pergunte de novo o que ele quer mudar.`;
  }

  const [filial] = await db
    .select({ reservaConfig: schema.filial.reservaConfig })
    .from(schema.filial)
    .where(eq(schema.filial.id, p.filialId))
    .limit(1);
  const cfg = filial?.reservaConfig;
  if (!cfg?.areas?.length) return 'Reservas indisponíveis no momento — transfira pra equipe.';

  // SEGURAR A MESA ATÉ MAIS TARDE (dono 08/11/2026): reserva de HOJE, mesma
  // área, mesmas pessoas ou menos, só o horário mais tarde (até 2h) e a casa
  // tranquila (sem fila, abaixo da ocupação média) → segura, mesmo com o dia
  // fechado pra reserva nova.
  let seguraHoje = false;
  if (
    data === hojeBr() &&
    String(alvo.data) === data &&
    area.toLowerCase() === String(alvo.area ?? '').toLowerCase() &&
    pessoas <= alvo.pessoas &&
    hora > horaAtual
  ) {
    const [hn, mn] = hora.split(':').map(Number);
    const [ha, ma] = horaAtual.split(':').map(Number);
    if (hn * 60 + mn - (ha * 60 + ma) <= 120) {
      const oc = await medirOcupacaoHoje(p.filialId, cfg).catch(() => null);
      seguraHoje = !!oc?.casaTranquila;
    }
  }

  const slot = await validarSlotEAlocarMesa({
    filialId: p.filialId,
    cfg,
    data,
    hora,
    pessoas,
    area,
    seguraHoje,
    excluirReservaId: alvo.id,
    telefone: p.telefone,
    pertoPassarela: p.pertoPassarela,
    // Lounge JÁ PAGO (ou com Pix cobrado) trocando horário/dia no MESMO
    // Lounge: a taxa já está paga, não se cobra de novo (caso 01/11/2026:
    // a Nina recusou 9h30→11h e pediu os R$ 250 de novo). Mudar de uma área
    // grátis PRA o Lounge continua indo pro site/equipe.
    permitirTaxa:
      (alvo.pagamentoStatus === 'pago' || alvo.pagamentoStatus === 'cobrado') &&
      area.toLowerCase() === String(alvo.area ?? '').toLowerCase(),
  });
  if (typeof slot === 'string') {
    // Nada foi alterado — a reserva antiga continua valendo.
    return `NÃO REMARQUEI (a reserva de ${dataBr(String(alvo.data))} às ${horaAtual} CONTINUA DE PÉ): ${slot} Diga isso ao cliente e ofereça alternativa — não deixe ele achar que ficou sem mesa.`;
  }

  await db
    .update(schema.reserva)
    .set({
      data,
      hora,
      pessoas,
      area: slot.areaCfg.nome,
      mesa: slot.mesa,
      mesaJuntada: slot.mesaJuntada,
      atualizadoEm: sql`now()`,
    })
    .where(eq(schema.reserva.id, alvo.id));
  await registrarAlteracoesReserva(
    alvo.id,
    { data: String(alvo.data), hora: horaAtual, pessoas: alvo.pessoas, area: alvo.area, mesa: alvo.mesa, mesaJuntada: alvo.mesaJuntada },
    { data, hora, pessoas, area: slot.areaCfg.nome, mesa: slot.mesa, mesaJuntada: slot.mesaJuntada },
    { tipo: 'cliente', nome: 'cliente via Nina (WhatsApp)' },
  );

  // Confirmação nova (mesmo cancelToken — o link de cancelar continua valendo).
  const nome = alvo.nome ?? 'Cliente';
  const telDestino = alvo.telefone && alvo.telefone.replace(/\D/g, '').length >= 10 ? alvo.telefone : p.telefone;
  try {
    const [a, m, d] = data.split('-');
    await enviarConfirmacaoReserva(telDestino, {
      nome,
      data: `${d}/${m}/${a}`,
      hora,
      local: slot.areaCfg.nome,
      pessoas: String(pessoas),
      linkCancelar: alvo.cancelToken ? `https://app.prainhabar.com/reservar/cancelar/${alvo.cancelToken}` : '',
    }, p.filialId);
    if (data === hojeBr() && alvo.cancelToken && lembreteReservaConfigurado()) {
      await enviarLembreteReserva(telDestino, {
        nome: nome.split(' ')[0] || 'tudo bem',
        data: `${d}/${m}/${a}`,
        hora,
        local: `${p.filialNome} · ${slot.areaCfg.nome}`,
        token: alvo.cancelToken,
      }, p.filialId);
    }
  } catch {
    // best-effort — a remarcação já está gravada
  }

  const mesaTxt = slot.mesaJuntada
    ? ` (mesas ${textoMesas(slot.mesa, slot.mesaJuntada, ' + ')} juntadas)`
    : slot.mesa
      ? ` (mesa ${slot.mesa})`
      : '';
  const fecho =
    alvo.pagamentoStatus === 'pago'
      ? 'Confirme ao cliente em uma frase; lounge pago NÃO tem tolerância — a mesa é dele o dia todo.'
      : 'Confirme ao cliente em uma frase e lembre que a mesa fica guardada por 15 minutos após o horário.';
  return `RESERVA REMARCADA: era ${dataBr(String(alvo.data))} às ${horaAtual} (${alvo.area}), agora é ${dataBr(data)} às ${hora}, ${pessoas} pessoa(s), ${slot.areaCfg.nome}${mesaTxt}${notaPassarela(p.pertoPassarela, slot.areaCfg.nome, slot.mesa, slot.mesaJuntada)}, em nome de ${nome}. É a MESMA reserva — não precisa criar outra. ${fecho}`;
}

const LISTA_ESPERA_PELA_NINA: boolean = false;

/** LISTA DE ESPERA pela Nina (pedido do Elison 06/09: "estamos recebendo por
 *  ordem de chegada — tem fila de espera?"): quando a reserva de hoje não é
 *  possível, o cliente entra na fila da recepção direto pelo WhatsApp e o
 *  painel /lista-espera mostra na hora. Status segue o fluxo do painel:
 *  aguardando -> chamado -> sentado. */
export async function entrarListaEsperaWhatsApp(p: {
  filialId: string;
  telefone: string;
  nome: string;
  pessoas: number;
  area?: string | null;
}): Promise<string> {
  // Desligada em 10/10/2026 por decisão do dono ("melhor não colocar"): a Nina
  // pôs um grupo de 30 na lista, disse "posição 3" e a recepção nem usa essa
  // lista — a casa estava cheia e o cliente veio contando com lugar na fila.
  // O código abaixo fica pra religar se a recepção passar a usar o painel.
  if (!LISTA_ESPERA_PELA_NINA) {
    return 'NÃO COLOQUEI em lista nenhuma: a Nina não põe mais nome em lista de espera. NÃO diga que anotou nem cite posição. Diga que hoje é por ordem de chegada: chegando, é só procurar a recepção, que acomoda conforme as mesas forem vagando — sem mesa garantida e sem hora garantida.';
  }
  const nome = nomeReal(p.nome);
  if (!nome) return 'Preciso do NOME de quem vai chegar — pergunte ao cliente e chame de novo.';
  const pessoas = p.pessoas > 0 ? Math.min(Math.round(p.pessoas), 99) : 0;
  if (!pessoas) return 'Preciso de QUANTAS pessoas — pergunte ao cliente e chame de novo.';

  const suf = p.telefone.replace(/\D/g, '').slice(-8);
  const [ja] = (await db.execute(sql`
    SELECT id FROM lista_espera
    WHERE filial_id = ${p.filialId} AND status IN ('aguardando', 'chamado')
      AND right(regexp_replace(coalesce(telefone, ''), '\\D', '', 'g'), 8) = ${suf}
      AND criado_em > now() - interval '6 hours'
    LIMIT 1
  `)) as unknown as Array<{ id: string }>;
  if (ja) {
    return 'Este cliente JÁ ESTÁ na lista de espera de hoje — confirme que o nome dele segue na fila e que a recepção chama assim que a mesa vagar.';
  }

  await db.execute(sql`
    INSERT INTO lista_espera (filial_id, nome, telefone, pessoas, status, area, observacao)
    VALUES (${p.filialId}, ${nome}, ${p.telefone.replace(/\D/g, '').slice(0, 20)}, ${pessoas},
            'aguardando', ${(p.area ?? '').trim() || null}, 'Entrou pela Nina (WhatsApp) — cliente a caminho')
  `);
  const [pos] = (await db.execute(sql`
    SELECT count(*)::int AS n FROM lista_espera
    WHERE filial_id = ${p.filialId} AND status IN ('aguardando', 'chamado')
      AND criado_em > now() - interval '6 hours'
  `)) as unknown as Array<{ n: number }>;

  return (
    `NA LISTA DE ESPERA: ${nome}, ${pessoas} pessoa(s)${p.area ? `, preferência ${p.area}` : ''} — posição ${pos.n} da fila de hoje. ` +
    'Diga ao cliente que o nome já está com a recepção: quando ele chegar, é só se apresentar que será chamado assim que vagar mesa — a fila anda conforme as mesas liberam, sem hora garantida. Convide a vir com carinho.'
  );
}

/** "Já estou na fila — vocês chamam por aqui?" (caso Verbi, 01/11/2026): a
 *  Nina prometeu passar pra equipe e o cliente ficou sem resposta, enquanto o
 *  nome dele já tinha saído da fila às 12:10. Só LEITURA: acha o nome na fila
 *  de HOJE (dia BRT) pelo telefone desta conversa (últimos 8 dígitos — o
 *  WhatsApp chega sem o 9º dígito) e diz em que pé está. A chamada da fila é
 *  presencial, na recepção; o "📲 Chamar" do painel é extra e nem sempre é usado. */
export async function consultarFilaEsperaWhatsApp(p: {
  filialId: string;
  telefone: string;
  /** Nome que o cliente diz ("no nome de Bruna") — a recepção às vezes anota outro telefone. */
  nome?: string | null;
}): Promise<string> {
  const suf = p.telefone.replace(/\D/g, '').slice(-8);
  const presencial =
    'A chamada da fila é feita PESSOALMENTE na recepção — NÃO prometa aviso pelo WhatsApp; oriente o cliente a ficar por perto da recepção.';
  const hoje = hojeBr();
  type Linha = {
    nome: string; pessoas: number; status: string; area: string | null;
    entrou: string; chamado: string | null; sentado: string | null; mudou: string | null; antes: number;
  };
  const buscar = async (filtro: SQL) =>
    (await db.execute(sql`
      SELECT le.nome, le.pessoas, le.status, le.area,
             to_char(le.criado_em AT TIME ZONE 'America/Maceio', 'HH24:MI') AS entrou,
             to_char(le.chamado_em AT TIME ZONE 'America/Maceio', 'HH24:MI') AS chamado,
             to_char(le.sentado_em AT TIME ZONE 'America/Maceio', 'HH24:MI') AS sentado,
             to_char(le.atualizado_em AT TIME ZONE 'America/Maceio', 'HH24:MI') AS mudou,
             (SELECT count(*)::int FROM lista_espera o
               WHERE o.filial_id = le.filial_id AND o.status = 'aguardando'
                 AND (o.criado_em AT TIME ZONE 'America/Maceio')::date = ${hoje}::date
                 AND o.criado_em < le.criado_em) AS antes
      FROM lista_espera le
      WHERE le.filial_id = ${p.filialId}
        AND (le.criado_em AT TIME ZONE 'America/Maceio')::date = ${hoje}::date
        AND ${filtro}
      ORDER BY le.criado_em DESC
      LIMIT 4
    `)) as unknown as Linha[];

  let linhas: Linha[] = suf.length === 8
    ? await buscar(sql`right(regexp_replace(coalesce(le.telefone, ''), '\\D', '', 'g'), 8) = ${suf}`)
    : [];
  let peloNome = false;
  // Primeiro nome do que o cliente disse, sem acento na comparação simples (ILIKE).
  const primeiro = (p.nome ?? '').trim().split(/\s+/)[0]?.replace(/[%_]/g, '') ?? '';
  if (!linhas.length && primeiro.length >= 3) {
    linhas = await buscar(sql`le.nome ILIKE ${primeiro + '%'}`);
    peloNome = linhas.length > 0;
  }

  if (!linhas.length) {
    return `NÃO ACHEI nome na fila de hoje com o telefone desta conversa${primeiro ? ` nem com o nome "${primeiro}"` : ''} (pode ter sido anotado com outro número ou outro nome — se o cliente não disse em nome de quem está, pergunte e chame de novo com o nome). ${presencial} Se ele insistir que foi esquecido, chame transferir_para_humano com o nome que ele der.`;
  }

  const descrever = (l: Linha): string => {
    const quem = `${l.nome}, ${l.pessoas} pessoa(s)${l.area ? `, ${l.area}` : ''} — entrou na fila às ${l.entrou}`;
    if (l.status === 'aguardando') {
      const frente = l.antes > 0 ? `${l.antes} grupo(s) na frente agora` : 'é o PRÓXIMO da fila';
      return `NA FILA, AGUARDANDO: ${quem}; ${frente}. A fila anda conforme as mesas vagam, sem hora garantida. ${presencial}`;
    }
    if (l.status === 'chamado') {
      return `JÁ FOI CHAMADO às ${l.chamado ?? l.mudou ?? '?'}: ${quem}. A mesa está pronta — diga pra procurar a recepção AGORA e se apresentar pelo nome.`;
    }
    if (l.status === 'sentado') {
      return `JÁ FOI ACOMODADO às ${l.sentado ?? l.mudou ?? '?'}: ${quem}. Se o cliente diz que ainda está esperando, chame transferir_para_humano.`;
    }
    return `O NOME SAIU DA FILA às ${l.mudou ?? '?'} (marcado como desistência — normalmente chegou a vez e o grupo não estava na recepção): ${quem}. Explique isso com gentileza, diga que a chamada é pessoalmente na recepção e oriente a procurar a recepção agora pra ver o encaixe. Em seguida chame transferir_para_humano com o motivo "cliente diz que está aqui; nome ${l.nome} saiu da fila às ${l.mudou ?? '?'}" pra recepção ver.`;
  };

  if (peloNome && linhas.length > 1) {
    return `Achei ${linhas.length} nomes parecidos na fila de hoje (anotados com outro telefone): ${linhas
      .map((l) => `${l.nome}, ${l.pessoas} pessoa(s), entrou às ${l.entrou}, status ${l.status}`)
      .join(' | ')}. Pergunte ao cliente quantas pessoas são ou a que horas deu o nome, e responda só sobre o grupo dele. Regras por status: ${descrever(linhas[0])}`;
  }
  return (peloNome ? 'Achei PELO NOME (anotado com outro telefone). ' : '') + descrever(linhas[0]);
}

/** Passa a reserva pro telefone DESTA conversa e manda a confirmação de novo.
 *
 *  Caso Tainah (11/10/2026): reservou pelo site digitando o celular errado
 *  (71 99286-9284 em vez de 79 99913-9284), a confirmação foi pra um estranho,
 *  ela chamou a Nina, achou a reserva pelo CPF — e a Nina transferiu pra
 *  equipe, porque não tinha como trocar o número. Pedido do dono: "nina deve
 *  editar o celular e mandar a confirmação novamente".
 *
 *  O número novo é SEMPRE o da própria conversa (quem está falando prova que
 *  o número é dele); a reserva é achada pelo CPF ou pelo telefone antigo, do
 *  mesmo jeito que remarcar/cancelar. Lounge pago também troca: não mexe em
 *  dinheiro, mesa nem horário. */
export async function corrigirTelefoneReservaWhatsApp(p: {
  filialId: string;
  filialNome: string;
  telefone: string; // WhatsApp da conversa — vira o telefone da reserva
  data?: string | null;
  telefoneReserva?: string | null;
  cpfReserva?: string | null;
}): Promise<string> {
  if (!p.cpfReserva && !p.telefoneReserva) {
    return 'Pra trocar o telefone preciso achar a reserva pelo CPF de quem reservou ou pelo telefone que ficou gravado (o errado). Peça o CPF ao cliente e chame localizar_reserva.';
  }
  let ativas = await reservasAtivas(p.filialId, { telefone: p.telefoneReserva, cpf: p.cpfReserva });
  if (!ativas || ativas.length === 0) {
    const b = await reservasPlanoB(p.filialId, { telefoneConversa: p.telefone, telefoneReserva: p.telefoneReserva, cpfReserva: p.cpfReserva });
    if (b.trocadas) ativas = b.trocadas;
    else if (b.daConversa) {
      return `A reserva JÁ ESTÁ no telefone desta conversa (${b.daConversa.map((r) => `${dataBr(String(r.data))} às ${String(r.hora).slice(0, 5)}, ${r.area}`).join('; ')}) — não há o que trocar. Diga isso ao cliente.`;
    }
  }
  if (!ativas || ativas.length === 0) {
    const outra = await avisoReservaOutraCasa(p.filialId, { telefoneConversa: p.telefone, telefoneReserva: p.telefoneReserva, cpfReserva: p.cpfReserva });
    if (outra) return outra;
    return 'Nenhuma reserva ativa (de hoje em diante) nesse CPF/telefone. Confira o CPF com o cliente; se ele garantir que existe e nada aparecer, transfira pra equipe.';
  }
  const candidatas = p.data ? ativas.filter((r) => String(r.data) === p.data) : ativas;
  if (candidatas.length !== 1) {
    const linhas = ativas.map((r) => `- ${dataBr(String(r.data))} às ${String(r.hora).slice(0, 5)}, ${r.area}, ${r.pessoas} pessoa(s)`);
    return `Achei ${ativas.length} reservas — pergunte de qual é e chame de novo com a data (YYYY-MM-DD):\n${linhas.join('\n')}`;
  }
  const alvo = candidatas[0]!;
  const novo = p.telefone.replace(/\D/g, '');
  const antigo = (alvo.telefone ?? '').replace(/\D/g, '');
  const jaEra = antigo.slice(-8) === novo.slice(-8);
  const hora = String(alvo.hora).slice(0, 5);

  if (!jaEra) {
    // Este número já tem OUTRA reserva no mesmo dia: trocar deixaria duas no
    // mesmo telefone — isso é pra equipe olhar.
    const doNumero = await reservasAtivas(p.filialId, { telefone: novo });
    if (doNumero?.some((r) => r.id !== alvo.id && String(r.data) === String(alvo.data))) {
      return `NÃO TROQUEI: o telefone desta conversa já tem outra reserva em ${dataBr(String(alvo.data))}. Pode ser reserva repetida — confirme com o cliente qual vale e transfira pra equipe com o resumo.`;
    }
    await db
      .update(schema.reserva)
      .set({ clienteTelefone: novo, atualizadoEm: sql`now()` })
      .where(eq(schema.reserva.id, alvo.id));
    await registrarAlteracoesReserva(
      alvo.id,
      { clienteTelefone: antigo },
      { clienteTelefone: novo },
      { tipo: 'cliente', nome: 'cliente via Nina (WhatsApp)' },
    );
  }

  // Confirmação de novo, agora no número certo (mesmo cancelToken).
  let enviou = false;
  try {
    const [a, m, d] = String(alvo.data).split('-');
    const nome = alvo.nome ?? 'Cliente';
    enviou = await enviarConfirmacaoReserva(novo, {
      nome,
      data: `${d}/${m}/${a}`,
      hora,
      local: alvo.area ?? '',
      pessoas: String(alvo.pessoas),
      linkCancelar: alvo.cancelToken ? `https://app.prainhabar.com/reservar/cancelar/${alvo.cancelToken}` : '',
    }, p.filialId);
    if (String(alvo.data) === hojeBr() && alvo.cancelToken && lembreteReservaConfigurado()) {
      await enviarLembreteReserva(novo, {
        nome: nome.split(' ')[0] || 'tudo bem',
        data: `${d}/${m}/${a}`,
        hora,
        local: `${p.filialNome} · ${alvo.area ?? ''}`,
        token: alvo.cancelToken,
      }, p.filialId);
    }
  } catch {
    // best-effort — a troca já está gravada
  }

  const oQue = jaEra ? 'A reserva JÁ ESTAVA no telefone desta conversa' : 'TELEFONE TROCADO: a reserva agora está no número desta conversa';
  const conf = enviou
    ? 'A confirmação foi enviada de novo, agora pra este número (chega aqui na conversa, com o link de cancelar).'
    : 'NÃO consegui reenviar a mensagem de confirmação — então confirme você mesma, por escrito, os dados abaixo.';
  return `${oQue}. ${conf} Reserva: ${dataBr(String(alvo.data))} às ${hora}, ${alvo.area}${alvo.mesa ? ` (mesa ${alvo.mesa})` : ''}, ${alvo.pessoas} pessoa(s)${rotuloPago(alvo)}. Diga ao cliente em UMA frase que o telefone foi corrigido e que os lembretes passam a chegar neste número. NÃO transfira.`;
}
