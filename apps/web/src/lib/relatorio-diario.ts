// Relatório diário de operação de uma casa: movimento, equipe pelo ponto,
// cancelamentos (demora), tempos do KDS, avaliações e pontos de atenção.
//
// O "dia" é o dia operacional: 05:00 → 05:00 (BRT). Tudo aqui é LEITURA.
// Fontes: pedido / pedido_item / pagamento / ponto_batida / ponto_dia /
// cancelamento_item / avaliacao / reserva / lista_espera / loja_queda.
//
// Limite conhecido: no banco próprio as marcas do KDS (pronto_em/entregue_em)
// ainda chegam pela metade na nuvem — `kds.cobertura` diz quanto do dia tem
// tempo medido, e o relatório só afirma sobre o que tem marca.

import { motivoSemExtrato, semExtratoCielo } from '@/lib/caixa-sem-extrato';
import { db } from '@concilia/db';
import { sql, type SQL } from 'drizzle-orm';
import { dateToBrYmd, hojeBr } from './datas';
import { diasEntre, rotuloTipoDoc } from './empresa-documento';
import { chamarLojaCaixa } from './caixa-loja';
import { saldosDaFilial, type PortadorSaldo } from './portador';
import { X509Certificate } from 'node:crypto';
import { credencialSicredi } from './sicredi-pix';
import { contarEvento } from './evento-ticket';
import { PERMUTA_FORMA_CODIGO } from './permuta';
import { pendenciasEscala, totalPendencias, type PendenciasEscala } from './rh/escala-pendencias';
import { escalaMudou, refazerEscalaDaCasa, type EscalaRefeita } from './rh/escala-refazer';
import { calcularDia, faltaIntervalo } from './rh/calcular-ponto';
import { fmtHoras } from './rh/banco-horas';
import { montarBancoHoras } from './rh/banco-horas-linhas';
import { experienciasVencendoDaCasa, type ExperienciaVencendo } from './rh/experiencia';
import { feriadosVencendoDaCasa, type FeriadoVencendo } from './rh/feriado-trabalhado';
import { googleDoDia, tripadvisorDoDia, type GoogleDia, type TripadvisorDia } from './avaliacoes-publicas-dia';
import { eventosNoPeriodo, fraseEvento, type EventoCalendario } from './eventos-calendario';

const TZ = 'America/Sao_Paulo';
const DIA_MS = 24 * 3600 * 1000;

/** YYYY-MM-DD + n dias (meio-dia BRT pra não escorregar de dia). */
export function somaDias(ymd: string, n: number): string {
  return dateToBrYmd(new Date(new Date(`${ymd}T12:00:00-03:00`).getTime() + n * DIA_MS));
}

/** Último dia operacional já fechado (o dia vira às 05:00 BRT). */
export function ultimoDiaFechado(agora: Date = new Date()): string {
  const hojeOperacional = dateToBrYmd(new Date(agora.getTime() - 5 * 3600 * 1000));
  return somaDias(hojeOperacional, -1);
}

const SEMANA = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];

/** "sábado 03/10" */
export function rotuloDia(ymd: string): string {
  const d = new Date(`${ymd}T12:00:00-03:00`);
  return `${SEMANA[d.getUTCDay()]} ${ymd.slice(8, 10)}/${ymd.slice(5, 7)}`;
}

export function reais(n: number, centavos = true): string {
  return `R$ ${n.toLocaleString('pt-BR', {
    minimumFractionDigits: centavos ? 2 : 0,
    maximumFractionDigits: centavos ? 2 : 0,
  })}`;
}

/** "1 conta" / "3 contas" */
function pl(n: number, um: string, varios: string): string {
  return `${n} ${n === 1 ? um : varios}`;
}

/** Como a função entra numa frase: "4 garçons", "2 no bar". */
function equipeEmTexto(chave: string, n: number): string {
  switch (chave) {
    case 'garcom':
      return pl(n, 'garçom', 'garçons');
    case 'cumim':
      return pl(n, 'cumim', 'cumins');
    case 'cozinha':
      return pl(n, 'cozinheiro', 'cozinheiros');
    case 'auxcozinha':
      return `${n} aux. de cozinha`;
    case 'cozinhaoutros':
      return `${n} na cozinha (outros)`;
    case 'bar':
      return `${n} no bar`;
    case 'caixa':
      return `${n} no caixa`;
    case 'recepcao':
      return `${n} na recepção`;
    case 'gerencia':
      return `${n} na gerência`;
    case 'limpeza':
      return `${n} na limpeza`;
    case 'manobrista':
      return pl(n, 'manobrista', 'manobristas');
    case 'salaosemcargo':
      return `${n} no salão sem cargo no cadastro`;
    default:
      return pl(n, 'outro', 'outros');
  }
}

function horas(min: number): string {
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return `${h}h${String(m).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Tipos
// ---------------------------------------------------------------------------

export interface PeriodoDia {
  nome: string;
  contas: number;
  total: number;
  /** maior nº de contas abertas ao mesmo tempo no período */
  pico: number;
  picoHora: string | null;
  /** 10% cobrado nas contas do período (pra mostrar o período sem os 10%) */
  servico?: number;
  /** quem estava no ponto na hora do pico */
  garconsNoPico: number;
  cozinhaNoPico: number;
}

export interface PessoaPonto {
  nome: string;
  cargo: string | null;
  entrada: string | null;
  saida: string | null;
  semSaida: boolean;
  minutos: number | null;
}

export interface FuncaoEquipe {
  chave: string;
  rotulo: string;
  pessoas: PessoaPonto[];
}

export interface MotivoCancelamento {
  motivo: string;
  itens: number;
  valor: number;
  mesas: number;
}

export interface PracaDia {
  nome: string;
  itens: number;
  valor: number;
  /** itens com hora de "pronto" na nuvem */
  medidos: number;
  medianaMin: number | null;
  metaMin: number;
  acimaDaMeta: number;
}

/** Lançamento de dinheiro na gaveta (sangria / despesa / suprimento). */
export interface MovGaveta {
  /** HH:MM (BRT) */
  hora: string;
  /** DD/MM (BRT) */
  diaMes: string;
  caixa: number;
  /** de quem é a gaveta (operador do caixa) */
  caixaDe: string;
  valor: number;
  /** quem levou o dinheiro — nulo quando o lançamento não diz */
  levou: string | null;
  motivo: string;
  /** quem lançou no sistema */
  lancou: string | null;
}

export interface GavetaDia {
  codigo: number;
  quem: string;
  /** "DD/MM HH:MM" (BRT) */
  abertoEm: string;
  fechadoEm: string | null;
  aberta: boolean;
  /** abriu dentro do dia do relatório (falso = veio de um dia anterior) */
  doDia: boolean;
  /** dias corridos aberta até agora (só quando ainda aberta) */
  diasAberta: number;
  fundo: number;
  /** dinheiro recebido, entradas e saídas do caixa inteiro (no trecho lido) */
  dinheiro: number;
  entradas: number;
  saidas: number;
  /** fechada: o saldo que a loja calculou; aberta: fundo + dinheiro + entradas − saídas (nulo se a gaveta é mais velha que a leitura) */
  esperado: number | null;
  contado: number | null;
  /** contado − esperado */
  diferenca: number | null;
  /** passagem de caixa: o fechamento anterior que este fundo deveria repetir (nulo = sem caixa anterior no trecho lido, ou abriu zerada) */
  passagem?: PassagemGaveta | null;
}

/** "Quando um caixa fecha, o outro abre com o mesmo saldo." */
export interface PassagemGaveta {
  /** quem fechou o caixa anterior (dois nomes quando a gaveta juntou dois caixas) */
  de: string;
  /** "DD/MM HH:MM" (BRT) do fechamento anterior */
  fechouEm: string;
  /** saldo com que o anterior fechou (contado; sem contagem, o esperado) */
  saldo: number;
  /** fundo desta gaveta − saldo anterior: negativo = dinheiro saiu entre um caixa e outro sem registro */
  diferenca: number;
}

export interface MaquininhaAberta {
  codigo: number;
  quem: string;
  /** "DD/MM HH:MM" (BRT) */
  desde: string;
  dias: number;
  pagamentos: number;
  total: number;
  /** confere e fecha sozinha na próxima passada da madrugada */
  fecharia: boolean;
  categoria: string | null;
  motivo: string | null;
  /** iFood Online que ficou fora da conferência */
  canal: number;
  /** travada de verdade (não é só o extrato do próprio dia que ainda não chegou) */
  travada: boolean;
}

/** Caixa do dia, lido direto da loja. `ok = false` = a loja não respondeu. */
export interface CaixaDia {
  ok: boolean;
  erro: string | null;
  gavetas: GavetaDia[];
  /** saídas e entradas de dinheiro lançadas dentro do dia (05:00 → 05:00) */
  saidas: MovGaveta[];
  entradas: MovGaveta[];
  totalSaidas: number;
  totalEntradas: number;
  /** saídas somadas por quem levou */
  porPessoa: Array<{ nome: string; valor: number; n: number }>;
  /** caixas de maquininha abertos AGORA (nulo = a conferência não respondeu) */
  maquininhas: MaquininhaAberta[] | null;
}

export interface RelatorioCasa {
  filialId: string;
  nome: string;
  dia: string;
  /** false = casa sem venda nenhuma nos últimos 30 dias (filial de teste / parada) */
  ativa: boolean;
  temMovimento: boolean;
  movimento: {
    contas: number;
    total: number;
    servico: number;
    desconto: number;
    ticket: number;
    permanenciaMedianaMin: number | null;
    /** contas com consumo que fecharam sem os 10% (serviço zerado) — base pra ver se está subindo ou caindo */
    semServico?: SemServicoDia;
  };
  semanaPassada: { contas: number; total: number };
  periodos: PeriodoDia[];
  porHora: Array<{ hora: number; contas: number; total: number }>;
  /** dinheiro que entrou (sem o crédito de permuta) */
  pagamentos: Array<{ forma: string; qtd: number; valor: number }>;
  recebido: number;
  /** crédito de permuta lançado/estornado no dia — não é dinheiro, fica fora do `recebido` */
  permuta?: { lancado: number; qtd: number; estornado: number };
  pracas: PracaDia[];
  top: Array<{ nome: string; qtd: number; valor: number }>;
  equipe: { total: number; funcoes: FuncaoEquipe[]; semCargo: number };
  cancelamentos: {
    itens: number;
    valor: number;
    porMotivo: MotivoCancelamento[];
    demora: { itens: number; valor: number; mesas: number; de: string | null; ate: string | null };
    /** mesas em que o cancelado por demora passou do que a mesa pagou */
    mesasQueDesistiram: Array<{ numero: number; cancelado: number; pago: number | null; hora: string }>;
    /** `hora` = cancelamento; `lancado` = quando o item entrou na conta (nulo se a loja não mandou) */
    maiores: Array<{ hora: string; lancado: string | null; numero: number | null; nome: string; valor: number; motivo: string; quem: string | null }>;
  };
  kds: {
    itens: number;
    medidos: number;
    /** 0–1: quanto do dia tem tempo medido */
    cobertura: number;
    piores: Array<{ nome: string; numero: number | null; hora: string; min: number; praca: string }>;
  };
  avaliacoes: {
    total: number;
    media: number | null;
    baixas: Array<{ nota: number; mesa: number | null; hora: string; comentario: string | null }>;
  };
  reservas: { total: number; pessoas: number; sentadas: number; noShow: number; canceladas: number };
  listaEspera: number;
  quedas: Array<{ hora: string; minutos: number }>;
  descontos: Array<{ numero: number | null; desconto: number; pago: number }>;
  jornadasLongas: Array<{ nome: string; minutos: number }>;
  /** gavetas, saídas de dinheiro e maquininhas sem fechar — nulo se a casa não tem a loja ligada */
  caixa: CaixaDia | null;
  /** eventos com prato "de ticket" cadastrados no dia (evento_ticket) — receita que não passa pelo PDV */
  eventos?: EventoDia[];
  /** pontos incompletos da casa nos últimos dias, ainda sem correção (entrada sem saída / saída sem entrada) */
  pontoEmAberto?: PontoAberto[];
  /** banco de horas vencido (mais de 6 meses) ou em alerta (mais de 4) — norma do dono, 19/11/2026 */
  bancoHorasPrazo?: BancoHorasPrazo[];
  /** contrato de experiência vencendo nos próximos dias — renovar ou não (dono, 05/12/2026) */
  experienciaVencendo?: ExperienciaVencendo[];
  /** feriado trabalhado (CLT) sem folga marcada e prazo de 60 dias perto do fim ou vencido (dono, 08/12/2026) */
  feriadoFolgaVencendo?: FeriadoVencendo[];
  /** registrados (CLT/intermitente) que bateram a saída depois das 22h no dia — escala até 22h (05/11/2026) */
  saidasDepoisDas22?: SaidaDepoisDas22[];
  /** vendas na maquininha (Cielo) dos últimos dias sem pagamento no nosso sistema e sem exceção aceita (05/11/2026) */
  cartoesForaDoSistema?: CartaoForaDoSistema[];
  /** documentos da empresa (alvará, certidão…) vencidos ou vencendo em até 30 dias — /empresa/documentos */
  documentosVencendo?: DocVencendo[];
  /** furos de quem saiu e gente nova sem motivo/horário/escala — /rh/escala-mensal (31/10/2026) */
  pendenciasEscala?: PendenciasEscala;
  /** o que o sistema refez na escala agora: quem saiu foi tirado, quem entrou foi escalado (30/11/2026) */
  escalaRefeita?: EscalaRefeita;
  /** TripAdvisor: avaliações novas desde a leitura anterior (01/11/2026) */
  tripadvisor?: TripadvisorDia | null;
  /** Google: avaliações do dia, lidas ao vivo (só com a conta ligada) */
  google?: GoogleDia | null;
  /** Calendário: eventos (orçamento/pedido) de hoje até 14 dias, com status (03/11/2026) */
  proximosEventos?: EventoCalendario[];
  /** Dinheiro guardado agora com cada portador (Cofre, Elison, Marta…) — /financeiro/portadores (23/11/2026, dono) */
  portadores?: PortadorSaldo[];
  atencao: string[];
}

/** Portadores que entram no relatório: o Cofre e o Elison sempre; os outros
 *  (Marta, "sem portador") só quando estão com dinheiro (dono 23/11/2026:
 *  "Marta, se ela tirar dinheiro"). */
export function portadoresDoRelatorio(c: Pick<RelatorioCasa, 'portadores'>): PortadorSaldo[] {
  return (c.portadores ?? []).filter(
    (p) => p.ativo && (p.tipo === 'COFRE' || semAcentoNome(p.nome) === 'ELISON' || Math.abs(p.saldo) >= 0.01),
  );
}

function semAcentoNome(t: string): string {
  return t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().trim();
}

/** Janela do calendário de eventos no relatório diário (a partir de hoje). */
export const DIAS_PROXIMOS_EVENTOS = 14;

export interface DocVencendo {
  titulo: string;
  validade: string;
  /** dias até vencer (negativo = vencido há N dias) */
  dias: number;
  /** Onde renovar, quando não é /empresa/documentos (certificados, 12/11/2026). */
  link?: string;
}

/** Dia de ponto que não fechou: mesma regra do /rh/ponto/relatorio (incompleto ou saída órfã). */
export interface CartaoForaDoSistema {
  dia: string;
  hora: string | null;
  valor: number;
  forma: string | null;
  bandeira: string | null;
  nsu: string | null;
}

/** Saída do ponto depois das 22h (cada minuto depois das 22h tem adicional noturno de 20%). */
export interface SaidaDepoisDas22 {
  nome: string;
  /** "22:37" (ou "00:15" quando passou da meia-noite) */
  saida: string;
  /** minutos de relógio depois das 22:00 */
  minutos: number;
  regime: string | null;
}

export interface BancoHorasPrazo {
  nome: string;
  /** minutos que já passaram do limite de 6 meses */
  vencidoMin: number;
  /** minutos em alerta: mais de 4 meses, ainda dentro dos 6 */
  aVencerMin: number;
  /** dia em que a hora mais antiga vence (AAAA-MM-DD) */
  venceEm: string | null;
}

export interface PontoAberto {
  funcionarioId: string;
  nome: string;
  dia: string;
  /** "entrou 08:12, sem saída" · "saída 17:03 sem entrada" */
  falta: string[];
}

/** Quem tirou os 10%: contas com consumo (valor > 0) e serviço zerado, no dia e no mesmo dia da semana passada. */
export interface SemServicoDia {
  contas: number;
  /** contas com consumo no dia (a base do percentual) */
  deContas: number;
  /** o que essas contas somam (consumo que saiu sem serviço) */
  valor: number;
  contasSp: number;
  deContasSp: number;
}

/** Faturamento sem os 10%: o total das contas menos o serviço cobrado (tickets de evento não têm serviço). */
export function faturamentoSemServico(c: Pick<RelatorioCasa, 'eventos' | 'movimento'>): number {
  return Math.round((faturamentoDoDia(c) - c.movimento.servico) * 100) / 100;
}

/** "19%" — parte das contas com consumo que saiu sem os 10%; nulo sem conta na base. */
export function pctSemServico(contas: number, de: number): number | null {
  return de > 0 ? (contas / de) * 100 : null;
}

/** Linha pronta: "27 de 141 contas sem os 10% (19%; semana passada 12%)". */
export function fraseSemServico(s: SemServicoDia): string {
  const p = pctSemServico(s.contas, s.deContas);
  const sp = pctSemServico(s.contasSp, s.deContasSp);
  const pc = (n: number) => `${n.toFixed(0)}%`;
  return (
    `${s.contas} de ${s.deContas} ${s.deContas === 1 ? 'conta' : 'contas'} sem os 10%` +
    (p == null ? '' : ` (${pc(p)}${sp == null ? '' : `; semana passada ${pc(sp)}`})`)
  );
}

/** Evento com prato de ticket: o prato entra a R$ 0,01 e a casa recebe o ticket por fora. */
export interface EventoDia {
  id: string;
  nome: string;
  pagador: string | null;
  valorTicket: number;
  convidados: number | null;
  /** 'ABERTO' (contagem ao vivo) | 'ENCERRADO' (a receber) | 'RECEBIDO' */
  status: string;
  pratos: number;
  emTickets: number;
  /** o que as contas com prato do evento somam no PDV (já está no faturamento do dia) */
  pdv: number;
  recebido: number;
}

/** O que os eventos de ticket do dia somam por fora do PDV. */
export function ticketsDeEvento(c: Pick<RelatorioCasa, 'eventos'>): number {
  return Math.round((c.eventos ?? []).reduce((s, e) => s + e.emTickets, 0) * 100) / 100;
}

/** Faturamento do dia: contas do PDV + tickets de evento (que a casa recebe por fora). */
export function faturamentoDoDia(c: Pick<RelatorioCasa, 'eventos' | 'movimento'>): number {
  return Math.round((c.movimento.total + ticketsDeEvento(c)) * 100) / 100;
}

// ---------------------------------------------------------------------------
// Apoio
// ---------------------------------------------------------------------------

async function q<T>(query: SQL): Promise<T[]> {
  return (await db.execute(query)) as unknown as T[];
}

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

function mediana(valores: number[]): number | null {
  if (!valores.length) return null;
  const v = [...valores].sort((a, b) => a - b);
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/** Função da pessoa a partir do cargo/setor do cadastro (texto livre no RH). */
function funcaoDe(cargo: string | null, setor: string | null): { chave: string; rotulo: string; ordem: number } {
  const c = (cargo ?? '').toLowerCase();
  const s = (setor ?? '').toUpperCase();
  if (c.includes('garç') || c.includes('garc')) return { chave: 'garcom', rotulo: 'Garçons', ordem: 1 };
  if (c.includes('cumim')) return { chave: 'cumim', rotulo: 'Cumins', ordem: 2 };
  if (c.includes('auxiliar de cozinha')) return { chave: 'auxcozinha', rotulo: 'Aux. de cozinha', ordem: 4 };
  if (c.includes('cozinheir') || c.includes('chef')) return { chave: 'cozinha', rotulo: 'Cozinheiros', ordem: 3 };
  if (c.includes('bartender') || c.includes('barman')) return { chave: 'bar', rotulo: 'Bar', ordem: 5 };
  if (c.includes('caixa')) return { chave: 'caixa', rotulo: 'Caixa', ordem: 6 };
  if (c.includes('recep')) return { chave: 'recepcao', rotulo: 'Recepção', ordem: 7 };
  if (c.includes('gerente')) return { chave: 'gerencia', rotulo: 'Gerência', ordem: 8 };
  if (c.includes('limpeza') || s === 'LIMPEZA') return { chave: 'limpeza', rotulo: 'Limpeza', ordem: 9 };
  if (c.includes('manobr')) return { chave: 'manobrista', rotulo: 'Manobrista', ordem: 10 };
  if (s === 'COZINHA') return { chave: 'cozinhaoutros', rotulo: 'Cozinha (outros)', ordem: 4.5 };
  if (s === 'SALAO') return { chave: 'salaosemcargo', rotulo: 'Salão (sem cargo no cadastro)', ordem: 2.5 };
  if (s === 'BAR') return { chave: 'bar', rotulo: 'Bar', ordem: 5 };
  return { chave: 'outros', rotulo: 'Outros', ordem: 11 };
}

const FUNCOES_COZINHA = new Set(['cozinha', 'auxcozinha', 'cozinhaoutros']);

/** Faixas do dia operacional, em minutos a partir das 05:00. */
const PERIODOS: Array<{ nome: string; de: number; ate: number }> = [
  { nome: 'Manhã', de: 0, ate: 360 }, // 05:00–11:00
  { nome: 'Almoço', de: 360, ate: 600 }, // 11:00–15:00
  { nome: 'Tarde', de: 600, ate: 780 }, // 15:00–18:00
  { nome: 'Noite', de: 780, ate: 1440 }, // 18:00–05:00
];

/** hora cheia (0–23) → minutos desde as 05:00 do dia operacional */
const minutoDaHora = (h: number) => ((h + 19) % 24) * 60;

interface Turno {
  de: number;
  ate: number;
}

interface PessoaInterna extends PessoaPonto {
  chave: string;
  turnos: Turno[];
}

const presentes = (pessoas: PessoaInterna[], minuto: number, filtro: (p: PessoaInterna) => boolean) =>
  pessoas.filter((p) => filtro(p) && p.turnos.some((t) => t.de <= minuto && minuto < t.ate)).length;

// ---------------------------------------------------------------------------
// Montagem
// ---------------------------------------------------------------------------

/** Metas de tempo por praça (código → minutos); `padrao` vale pras demais. */
export interface MetasKds {
  padrao: number;
  porPraca: Record<number, number>;
}

export async function montarRelatorioCasa(
  filial: { id: string; nome: string },
  dia: string,
  metas: MetasKds = { padrao: 15, porPraca: {} },
): Promise<RelatorioCasa> {
  const F = filial.id;
  const ini = `${dia} 05:00:00-03`;
  const fim = `${somaDias(dia, 1)} 05:00:00-03`;
  const doDia = sql`p.filial_id = ${F} AND p.data_abertura >= ${ini}::timestamptz AND p.data_abertura < ${fim}::timestamptz AND p.data_delete IS NULL`;

  const [
    resumo,
    porHoraRows,
    ocupacao,
    pagRows,
    estornoPermutaRows,
    itens,
    topRows,
    pontoRows,
    cancRows,
    desistRows,
    avalRows,
    reservaRows,
    esperaRows,
    quedaRows,
    descRows,
  ] = await Promise.all([
    q<{
      contas: number;
      total: number;
      servico: number;
      desconto: number;
      ticket: number;
      perm: number | null;
      contas_sp: number;
      total_sp: number;
      ativa: boolean;
      sem_serv: number;
      com_consumo: number;
      valor_sem_serv: number;
      sem_serv_sp: number;
      com_consumo_sp: number;
    }>(sql`
      SELECT count(*)::int AS contas,
             coalesce(sum(p.valor_total), 0)::float8 AS total,
             coalesce(sum(p.total_servico), 0)::float8 AS servico,
             coalesce(sum(p.total_desconto), 0)::float8 AS desconto,
             coalesce(avg(p.valor_total) FILTER (WHERE p.valor_total > 0), 0)::float8 AS ticket,
             (percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (p.data_fechamento - p.data_abertura)) / 60)
                FILTER (WHERE p.data_fechamento IS NOT NULL))::float8 AS perm,
             (SELECT count(*)::int FROM pedido s
               WHERE s.filial_id = ${F} AND s.data_delete IS NULL
                 AND s.data_abertura >= ${ini}::timestamptz - interval '7 days'
                 AND s.data_abertura < ${fim}::timestamptz - interval '7 days') AS contas_sp,
             (SELECT coalesce(sum(s.valor_total), 0)::float8 FROM pedido s
               WHERE s.filial_id = ${F} AND s.data_delete IS NULL
                 AND s.data_abertura >= ${ini}::timestamptz - interval '7 days'
                 AND s.data_abertura < ${fim}::timestamptz - interval '7 days') AS total_sp,
             count(*) FILTER (WHERE p.valor_total > 0 AND coalesce(p.total_servico, 0) = 0)::int AS sem_serv,
             count(*) FILTER (WHERE p.valor_total > 0)::int AS com_consumo,
             coalesce(sum(p.valor_total) FILTER (WHERE p.valor_total > 0 AND coalesce(p.total_servico, 0) = 0), 0)::float8 AS valor_sem_serv,
             (SELECT count(*)::int FROM pedido s
               WHERE s.filial_id = ${F} AND s.data_delete IS NULL
                 AND s.valor_total > 0 AND coalesce(s.total_servico, 0) = 0
                 AND s.data_abertura >= ${ini}::timestamptz - interval '7 days'
                 AND s.data_abertura < ${fim}::timestamptz - interval '7 days') AS sem_serv_sp,
             (SELECT count(*)::int FROM pedido s
               WHERE s.filial_id = ${F} AND s.data_delete IS NULL
                 AND s.valor_total > 0
                 AND s.data_abertura >= ${ini}::timestamptz - interval '7 days'
                 AND s.data_abertura < ${fim}::timestamptz - interval '7 days') AS com_consumo_sp,
             EXISTS (SELECT 1 FROM pedido a
               WHERE a.filial_id = ${F}
                 AND a.data_abertura >= ${ini}::timestamptz - interval '30 days'
                 AND a.data_abertura < ${fim}::timestamptz) AS ativa
        FROM pedido p
       WHERE ${doDia}
    `),
    q<{ hora: number; contas: number; total: number; servico: number }>(sql`
      SELECT extract(hour FROM p.data_abertura AT TIME ZONE ${TZ})::int AS hora,
             count(*)::int AS contas,
             coalesce(sum(p.valor_total), 0)::float8 AS total,
             coalesce(sum(p.total_servico), 0)::float8 AS servico
        FROM pedido p
       WHERE ${doDia}
       GROUP BY 1
    `),
    q<{ minuto: number; hora: string; abertas: number }>(sql`
      SELECT (extract(epoch FROM (t.h - ${ini}::timestamptz)) / 60)::int AS minuto,
             to_char(t.h AT TIME ZONE ${TZ}, 'HH24:MI') AS hora,
             (SELECT count(*) FROM pedido p
               WHERE ${doDia}
                 AND p.data_abertura <= t.h
                 AND coalesce(p.data_fechamento, p.data_abertura) > t.h)::int AS abertas
        FROM generate_series(${ini}::timestamptz, ${fim}::timestamptz - interval '30 minutes', interval '30 minutes') AS t(h)
       ORDER BY 1
    `),
    // Crédito de permuta (fiado_lancamento forma 20 aplicado na loja) não é
    // dinheiro: vem marcado e fica fora do recebido (dono, 02/12/2026).
    q<{ forma: string; permuta: boolean; qtd: number; valor: number; sem_conta: number }>(sql`
      WITH perm AS (
        SELECT DISTINCT pagamento_codigo FROM fiado_lancamento
         WHERE filial_id = ${F} AND tipo = 'pagamento' AND forma_codigo = ${PERMUTA_FORMA_CODIGO}
           AND pagamento_codigo IS NOT NULL
      )
      SELECT coalesce(p.forma_efetiva, p.forma_pagamento,
                      CASE WHEN p.codigo_pedido_externo IS NULL THEN 'Fiado/permuta (baixa)' END, '?') AS forma,
             (perm.pagamento_codigo IS NOT NULL) AS permuta,
             count(*)::int AS qtd,
             coalesce(sum(p.valor), 0)::float8 AS valor,
             coalesce(sum(p.valor) FILTER (WHERE p.codigo_pedido_externo IS NULL), 0)::float8 AS sem_conta
        FROM pagamento p
        LEFT JOIN perm ON perm.pagamento_codigo = p.codigo_externo AND p.codigo_pedido_externo IS NULL
       WHERE p.filial_id = ${F}
         AND p.data_pagamento >= ${ini}::timestamptz AND p.data_pagamento < ${fim}::timestamptz
       GROUP BY 1, 2
    `),
    // Estorno de permuta no dia: devolve à conta do parceiro parte do crédito lançado.
    q<{ qtd: number; valor: number }>(sql`
      SELECT count(*)::int AS qtd, coalesce(sum(valor), 0)::float8 AS valor
        FROM fiado_lancamento
       WHERE filial_id = ${F} AND tipo = 'credito' AND status = 'aplicado'
         AND observacao ILIKE 'Permuta%estorn%'
         AND coalesce(aplicado_em, criado_em) >= ${ini}::timestamptz
         AND coalesce(aplicado_em, criado_em) < ${fim}::timestamptz
    `).catch(() => [] as Array<{ qtd: number; valor: number }>),
    // Um por item lançado (sem complemento), com a praça do produto e os tempos do KDS.
    q<{
      nome: string;
      numero: number | null;
      hora: string;
      valor: number;
      praca: string | null;
      praca_codigo: number | null;
      producao_min: number | null;
    }>(sql`
      SELECT pi.nome_produto AS nome,
             p.numero,
             to_char(pi.data_hora_cadastro AT TIME ZONE ${TZ}, 'HH24:MI') AS hora,
             coalesce(pi.valor_total, 0)::float8 AS valor,
             a.nome AS praca,
             a.codigo_externo AS praca_codigo,
             (extract(epoch FROM (pi.pronto_em - pi.data_hora_cadastro)) / 60)::float8 AS producao_min
        FROM pedido_item pi
        JOIN pedido p ON p.id = pi.pedido_id
        LEFT JOIN produto pr
          ON (pi.produto_id IS NOT NULL AND pr.id = pi.produto_id)
          OR (pi.produto_id IS NULL AND pr.filial_id = p.filial_id AND pr.codigo_externo = pi.codigo_produto_externo)
        LEFT JOIN area_producao a ON a.filial_id = p.filial_id AND a.codigo_externo = pr.codigo_cozinha
       WHERE ${doDia}
         AND pi.data_delete IS NULL
         AND coalesce(pi.codigo_item_pedido_tipo, 1) <> 2
    `),
    q<{ nome: string; qtd: number; valor: number }>(sql`
      SELECT pi.nome_produto AS nome,
             coalesce(sum(pi.quantidade), 0)::float8 AS qtd,
             coalesce(sum(pi.valor_total), 0)::float8 AS valor
        FROM pedido_item pi
        JOIN pedido p ON p.id = pi.pedido_id
       WHERE ${doDia}
         AND pi.data_delete IS NULL
         AND coalesce(pi.codigo_item_pedido_tipo, 1) <> 2
       GROUP BY 1
       ORDER BY 3 DESC
       LIMIT 8
    `),
    q<{
      nome: string;
      cargo: string | null;
      setor: string | null;
      batidas: Array<{ m: number; h: string; t: string | null }>;
      total_min: number | null;
    }>(sql`
      SELECT f.nome, f.cargo, f.setor,
             json_agg(json_build_object(
               'm', (extract(epoch FROM (b.quando - ${ini}::timestamptz)) / 60)::int,
               'h', to_char(b.quando AT TIME ZONE ${TZ}, 'HH24:MI'),
               't', b.tipo) ORDER BY b.quando) AS batidas,
             (SELECT d.total_min FROM ponto_dia d
               WHERE d.filial_id = ${F} AND d.funcionario_id = f.id AND d.dia = ${dia}::date
               LIMIT 1) AS total_min
        FROM ponto_batida b
        JOIN funcionario f ON f.id = b.funcionario_id
       WHERE b.filial_id = ${F} AND b.dia_operacional = ${dia}::date AND b.excluida_em IS NULL
       GROUP BY f.id, f.nome, f.cargo, f.setor
       ORDER BY f.nome
    `),
    q<{
      hora: string;
      lancado: string | null;
      numero: number | null;
      nome: string | null;
      valor: number;
      motivo: string | null;
      login: string | null;
      gerente: string | null;
    }>(sql`
      SELECT to_char(c.quando AT TIME ZONE ${TZ}, 'HH24:MI') AS hora,
             -- hora do lançamento: a que a loja mandou; sem ela, a do item que
             -- sobrou na conta (cancelamento parcial, "1 de 3×")
             to_char(coalesce(c.lancado_em, (
               SELECT min(pi.data_hora_cadastro) FROM pedido_item pi
                WHERE pi.filial_id = c.filial_id AND pi.codigo_externo = c.item_codigo
                  AND pi.data_hora_cadastro <= c.quando
             )) AT TIME ZONE ${TZ}, 'HH24:MI') AS lancado,
             c.numero, c.nome, coalesce(c.valor, 0)::float8 AS valor, c.motivo, c.login, c.gerente
        FROM cancelamento_item c
       WHERE c.filial_id = ${F} AND c.quando >= ${ini}::timestamptz AND c.quando < ${fim}::timestamptz
       ORDER BY c.quando
    `),
    q<{ numero: number; cancelado: number; pago: number | null; hora: string }>(sql`
      SELECT c.numero,
             coalesce(sum(c.valor), 0)::float8 AS cancelado,
             max(p.valor_total)::float8 AS pago,
             min(to_char(c.quando AT TIME ZONE ${TZ}, 'HH24:MI')) AS hora
        FROM cancelamento_item c
        LEFT JOIN pedido p
          ON p.filial_id = c.filial_id AND p.numero = c.numero AND p.data_delete IS NULL
         AND c.quando >= p.data_abertura
         AND c.quando <= coalesce(p.data_fechamento, c.quando) + interval '2 minutes'
       WHERE c.filial_id = ${F} AND c.quando >= ${ini}::timestamptz AND c.quando < ${fim}::timestamptz
         AND c.motivo ILIKE 'Demora%' AND c.numero IS NOT NULL
       GROUP BY c.numero
    `),
    q<{ nota: number; mesa: number | null; comentario: string | null; hora: string }>(sql`
      SELECT nota, mesa, comentario, to_char(criado_em AT TIME ZONE ${TZ}, 'HH24:MI') AS hora
        FROM avaliacao
       WHERE filial_id = ${F} AND criado_em >= ${ini}::timestamptz AND criado_em < ${fim}::timestamptz
       ORDER BY criado_em
    `),
    q<{ status: string; n: number; pessoas: number }>(sql`
      SELECT status, count(*)::int AS n, coalesce(sum(pessoas), 0)::int AS pessoas
        FROM reserva
       WHERE filial_id = ${F} AND data = ${dia}::date
       GROUP BY 1
    `),
    q<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM lista_espera
       WHERE filial_id = ${F} AND criado_em >= ${ini}::timestamptz AND criado_em < ${fim}::timestamptz
    `),
    q<{ hora: string; segundos: number }>(sql`
      SELECT to_char(caiu_em AT TIME ZONE ${TZ}, 'HH24:MI') AS hora, segundos
        FROM loja_queda
       WHERE filial_id = ${F} AND caiu_em >= ${ini}::timestamptz AND caiu_em < ${fim}::timestamptz
       ORDER BY caiu_em
    `),
    q<{ numero: number | null; desconto: number; pago: number }>(sql`
      SELECT p.numero, p.total_desconto::float8 AS desconto, coalesce(p.valor_total, 0)::float8 AS pago
        FROM pedido p
       WHERE ${doDia} AND p.total_desconto >= 100
       ORDER BY p.total_desconto DESC
       LIMIT 5
    `),
  ]);

  const r0 = resumo[0];
  const movimento = {
    contas: num(r0?.contas),
    total: num(r0?.total),
    servico: num(r0?.servico),
    desconto: num(r0?.desconto),
    ticket: num(r0?.ticket),
    permanenciaMedianaMin: r0?.perm == null ? null : num(r0.perm),
    semServico: {
      contas: num(r0?.sem_serv),
      deContas: num(r0?.com_consumo),
      valor: num(r0?.valor_sem_serv),
      contasSp: num(r0?.sem_serv_sp),
      deContasSp: num(r0?.com_consumo_sp),
    },
  };

  // --- Equipe pelo ponto -----------------------------------------------------
  const pessoas: PessoaInterna[] = pontoRows.map((p) => {
    const f = funcaoDe(p.cargo, p.setor);
    const turnos: Turno[] = [];
    let aberto: number | null = null;
    for (const b of p.batidas ?? []) {
      if (b.t === 'saida') {
        if (aberto != null) turnos.push({ de: aberto, ate: b.m });
        aberto = null;
      } else if (aberto == null) {
        aberto = b.m;
      }
    }
    const semSaida = aberto != null;
    // Entrada sem saída: conta 10 h de presença (teto no fim do dia operacional).
    if (aberto != null) turnos.push({ de: aberto, ate: Math.min(aberto + 600, 1440) });
    const entradas = (p.batidas ?? []).filter((b) => b.t !== 'saida');
    const saidas = (p.batidas ?? []).filter((b) => b.t === 'saida');
    return {
      nome: p.nome,
      cargo: p.cargo,
      entrada: entradas[0]?.h ?? null,
      saida: semSaida ? null : (saidas[saidas.length - 1]?.h ?? null),
      semSaida,
      minutos: p.total_min ?? (semSaida ? null : turnos.reduce((s, t) => s + (t.ate - t.de), 0)),
      chave: f.chave,
      turnos,
    };
  });
  const funcoesMap = new Map<string, FuncaoEquipe & { ordem: number }>();
  for (const p of pontoRows) {
    const f = funcaoDe(p.cargo, p.setor);
    if (!funcoesMap.has(f.chave)) funcoesMap.set(f.chave, { chave: f.chave, rotulo: f.rotulo, ordem: f.ordem, pessoas: [] });
  }
  for (const p of pessoas) {
    const { chave: _c, turnos: _t, ...publica } = p;
    funcoesMap.get(p.chave)?.pessoas.push(publica);
  }
  const funcoes = [...funcoesMap.values()].sort((a, b) => a.ordem - b.ordem).map(({ ordem: _o, ...f }) => f);

  // --- Períodos e pico ---------------------------------------------------------
  const porHora = porHoraRows
    .map((h) => ({ hora: num(h.hora), contas: num(h.contas), total: num(h.total), servico: num(h.servico) }))
    .sort((a, b) => minutoDaHora(a.hora) - minutoDaHora(b.hora));
  const periodos: PeriodoDia[] = [];
  for (const per of PERIODOS) {
    const horasDoPeriodo = porHora.filter((h) => {
      const m = minutoDaHora(h.hora);
      return m >= per.de && m < per.ate;
    });
    const contas = horasDoPeriodo.reduce((s, h) => s + h.contas, 0);
    if (!contas) continue;
    let pico = 0;
    let picoHora: string | null = null;
    let picoMin = per.de;
    for (const o of ocupacao) {
      if (o.minuto >= per.de && o.minuto < per.ate && num(o.abertas) > pico) {
        pico = num(o.abertas);
        picoHora = o.hora;
        picoMin = num(o.minuto);
      }
    }
    periodos.push({
      nome: per.nome,
      contas,
      total: horasDoPeriodo.reduce((s, h) => s + h.total, 0),
      servico: horasDoPeriodo.reduce((s, h) => s + h.servico, 0),
      pico,
      picoHora,
      garconsNoPico: presentes(pessoas, picoMin, (p) => p.chave === 'garcom'),
      cozinhaNoPico: presentes(pessoas, picoMin, (p) => FUNCOES_COZINHA.has(p.chave)),
    });
  }

  // --- Pagamentos ("Crédito à vista" e "Crédito" são a mesma coisa pro dono) ---
  const pagMap = new Map<string, { forma: string; qtd: number; valor: number }>();
  const permuta = { lancado: 0, qtd: 0, estornado: num(estornoPermutaRows[0]?.valor) };
  for (const p of pagRows) {
    if (p.permuta) {
      permuta.lancado += num(p.valor);
      permuta.qtd += num(p.qtd);
      continue;
    }
    const forma = String(p.forma).replace(/\s+à vista$/i, '').trim() || '?';
    const atual = pagMap.get(forma) ?? { forma, qtd: 0, valor: 0 };
    atual.qtd += num(p.qtd);
    atual.valor += num(p.valor);
    pagMap.set(forma, atual);
  }
  const pagamentos = [...pagMap.values()].sort((a, b) => b.valor - a.valor);
  const recebido = pagamentos.reduce((s, p) => s + p.valor, 0);
  // Recebimento sem conta = baixa de fiado/permuta (dívida antiga quitada hoje).
  // Entra no recebido, mas não é venda do dia: fica fora da comparação com as contas.
  const recebidoSemConta = pagRows.reduce((s, p) => s + (p.permuta ? 0 : num(p.sem_conta)), 0);

  // --- Praças + tempos do KDS --------------------------------------------------
  const pracaMap = new Map<string, { nome: string; codigo: number | null; itens: number; valor: number; tempos: number[] }>();
  for (const it of itens) {
    const nome = it.praca ?? 'Sem praça';
    const p = pracaMap.get(nome) ?? { nome, codigo: it.praca_codigo, itens: 0, valor: 0, tempos: [] };
    p.itens += 1;
    p.valor += num(it.valor);
    if (it.producao_min != null && num(it.producao_min) >= 0) p.tempos.push(num(it.producao_min));
    pracaMap.set(nome, p);
  }
  const pracas: PracaDia[] = [...pracaMap.values()]
    .sort((a, b) => b.valor - a.valor)
    .map((p) => {
      const meta = (p.codigo != null ? metas.porPraca[p.codigo] : undefined) ?? metas.padrao;
      return {
        nome: p.nome,
        itens: p.itens,
        valor: p.valor,
        medidos: p.tempos.length,
        medianaMin: mediana(p.tempos),
        metaMin: meta,
        acimaDaMeta: p.tempos.filter((t) => t > meta).length,
      };
    });
  const medidos = itens.filter((i) => i.producao_min != null && num(i.producao_min) >= 0);
  const kds = {
    itens: itens.length,
    medidos: medidos.length,
    cobertura: itens.length ? medidos.length / itens.length : 0,
    piores: [...medidos]
      .sort((a, b) => num(b.producao_min) - num(a.producao_min))
      .slice(0, 5)
      .filter((i) => num(i.producao_min) > metas.padrao)
      .map((i) => ({
        nome: i.nome,
        numero: i.numero,
        hora: i.hora,
        min: Math.round(num(i.producao_min)),
        praca: i.praca ?? 'Sem praça',
      })),
  };

  // --- Cancelamentos -------------------------------------------------------------
  const motivoMap = new Map<string, { motivo: string; itens: number; valor: number; mesas: Set<number> }>();
  for (const c of cancRows) {
    const bruto = (c.motivo ?? '').trim() || 'Sem motivo';
    const motivo = /^outro\b/i.test(bruto) ? 'Outro' : bruto;
    const m = motivoMap.get(motivo) ?? { motivo, itens: 0, valor: 0, mesas: new Set<number>() };
    m.itens += 1;
    m.valor += num(c.valor);
    if (c.numero != null) m.mesas.add(c.numero);
    motivoMap.set(motivo, m);
  }
  const porMotivo = [...motivoMap.values()]
    .sort((a, b) => b.valor - a.valor)
    .map((m) => ({ motivo: m.motivo, itens: m.itens, valor: m.valor, mesas: m.mesas.size }));
  const demoras = cancRows.filter((c) => /^demora/i.test(c.motivo ?? ''));
  const cancelamentos = {
    itens: cancRows.length,
    valor: cancRows.reduce((s, c) => s + num(c.valor), 0),
    porMotivo,
    demora: {
      itens: demoras.length,
      valor: demoras.reduce((s, c) => s + num(c.valor), 0),
      mesas: new Set(demoras.map((c) => c.numero).filter((n) => n != null)).size,
      de: demoras[0]?.hora ?? null,
      ate: demoras[demoras.length - 1]?.hora ?? null,
    },
    mesasQueDesistiram: desistRows
      .map((d) => ({ numero: num(d.numero), cancelado: num(d.cancelado), pago: d.pago == null ? null : num(d.pago), hora: d.hora }))
      .filter((d) => d.pago != null && d.cancelado > d.pago)
      .sort((a, b) => b.cancelado - a.cancelado),
    maiores: [...cancRows]
      .sort((a, b) => num(b.valor) - num(a.valor))
      .slice(0, 5)
      .map((c) => ({
        hora: c.hora,
        lancado: c.lancado ?? null,
        numero: c.numero,
        nome: c.nome ?? '?',
        valor: num(c.valor),
        motivo: (c.motivo ?? '').trim() || 'Sem motivo',
        quem: c.login ?? c.gerente ?? null,
      })),
  };

  // --- Avaliações, reservas, quedas ------------------------------------------------
  const avaliacoes = {
    total: avalRows.length,
    media: avalRows.length ? avalRows.reduce((s, a) => s + num(a.nota), 0) / avalRows.length : null,
    baixas: avalRows
      .filter((a) => num(a.nota) <= 3)
      .map((a) => ({ nota: num(a.nota), mesa: a.mesa, hora: a.hora, comentario: a.comentario?.trim() || null })),
  };
  const rsv = (st: string) => reservaRows.filter((r) => r.status === st).reduce((s, r) => s + num(r.n), 0);
  const reservas = {
    total: reservaRows.reduce((s, r) => s + num(r.n), 0) - rsv('cancelada'),
    pessoas: reservaRows.filter((r) => r.status !== 'cancelada').reduce((s, r) => s + num(r.pessoas), 0),
    sentadas: rsv('sentada'),
    noShow: rsv('no_show'),
    canceladas: rsv('cancelada'),
  };
  const quedas = quedaRows.map((k) => ({ hora: k.hora, minutos: Math.max(1, Math.round(num(k.segundos) / 60)) }));
  const descontos = descRows.map((d) => ({ numero: d.numero, desconto: num(d.desconto), pago: num(d.pago) }));
  const jornadasLongas = pessoas
    .filter((p) => (p.minutos ?? 0) >= 660)
    .map((p) => ({ nome: p.nome, minutos: p.minutos ?? 0 }))
    .sort((a, b) => b.minutos - a.minutos);

  const semanaPassada = { contas: num(r0?.contas_sp), total: num(r0?.total_sp) };
  const temMovimento = movimento.contas > 0 || pessoas.length > 0 || cancRows.length > 0;

  // --- Pontos de atenção -----------------------------------------------------------
  const atencao: string[] = [];
  const d = cancelamentos.demora;
  if (d.itens > 0) {
    atencao.push(
      `${d.itens} ${d.itens === 1 ? 'item cancelado' : 'itens cancelados'} por demora no preparo (${reais(d.valor)}) em ${d.mesas} ${d.mesas === 1 ? 'mesa' : 'mesas'}` +
        (d.de && d.ate && d.de !== d.ate ? `, entre ${d.de} e ${d.ate}` : d.de ? `, às ${d.de}` : ''),
    );
  }
  if (cancelamentos.mesasQueDesistiram.length) {
    const lista = cancelamentos.mesasQueDesistiram
      .slice(0, 4)
      .map((m) => `${m.numero} (cancelou ${reais(m.cancelado, false)}, pagou ${reais(m.pago ?? 0, false)})`)
      .join(', ');
    atencao.push(
      `${cancelamentos.mesasQueDesistiram.length > 1 ? 'Mesas que foram embora' : 'Mesa que foi embora'} sem o pedido: ${lista}`,
    );
  }
  for (const per of periodos) {
    if (per.pico < 12) continue;
    const mesasPorGarcom = per.garconsNoPico ? per.pico / per.garconsNoPico : null;
    const poucoGarcom = mesasPorGarcom != null && mesasPorGarcom > 6;
    const poucaCozinha = per.cozinhaNoPico > 0 && per.pico / per.cozinhaNoPico > 10;
    if (poucoGarcom || poucaCozinha) {
      atencao.push(
        `${per.nome}: pico de ${per.pico} mesas às ${per.picoHora} com ${pl(per.garconsNoPico, 'garçom', 'garçons')} e ${per.cozinhaNoPico} na cozinha no ponto`,
      );
    }
  }
  const falta = porMotivo.find((m) => /falta/i.test(m.motivo));
  if (falta && falta.itens >= 3) {
    atencao.push(`${pl(falta.itens, 'item cancelado', 'itens cancelados')} por produto em falta (${reais(falta.valor)})`);
  }
  for (const a of avaliacoes.baixas.slice(0, 3)) {
    atencao.push(
      `Avaliação nota ${a.nota}${a.mesa != null ? ` na mesa ${a.mesa}` : ''} às ${a.hora}${a.comentario ? `: "${a.comentario.slice(0, 140)}"` : ''}`,
    );
  }
  const atrasados = pracas.reduce((s, p) => s + p.acimaDaMeta, 0);
  if (kds.cobertura >= 0.5 && atrasados > 0) {
    atencao.push(`${atrasados} de ${kds.medidos} itens saíram acima da meta de tempo da praça`);
  }
  for (const c of descontos.filter((x) => x.pago <= x.desconto * 0.1).slice(0, 2)) {
    atencao.push(`Mesa/comanda ${c.numero ?? '?'} fechou zerada: ${reais(c.desconto)} de desconto`);
  }
  if (semanaPassada.total > 500 && movimento.total < semanaPassada.total * 0.7) {
    const queda = Math.round((1 - movimento.total / semanaPassada.total) * 100);
    atencao.push(`Faturamento ${queda}% abaixo do mesmo dia da semana passada (${reais(semanaPassada.total, false)})`);
  }
  const recebidoDasContas = recebido - recebidoSemConta;
  if (Math.abs(recebidoDasContas - movimento.total) >= 50 && movimento.contas > 0) {
    const dif = recebidoDasContas - movimento.total;
    atencao.push(`Recebido no caixa ${reais(recebidoDasContas)}: ${reais(Math.abs(dif))} ${dif > 0 ? 'a mais' : 'a menos'} que o total das contas`);
  }
  if (recebidoSemConta >= 0.01) {
    atencao.push(`${reais(recebidoSemConta)} de baixa de fiado/permuta lançada no dia — não é venda de hoje e ficou fora da comparação acima`);
  }
  if (permuta.lancado >= 0.01) {
    atencao.push(`${reais(permuta.lancado)} de crédito de permuta lançado na conta do parceiro — não é dinheiro, ficou fora do recebido`);
  }
  if (permuta.estornado >= 0.01) {
    atencao.push(`${reais(permuta.estornado)} de crédito de permuta estornado no dia`);
  }
  // Estorno de reserva que a operadora negou e o reprocesso não resolve
  // (João Paulo, 11/11 → 10/12/2026: um mês "em processamento" sem ninguém
  // saber). Aparece TODO dia até alguém devolver na mão.
  const estornosTravados = await q<{ nome: string | null; valor: number; dias: number; metade: boolean }>(sql`
    SELECT cliente_nome AS nome, coalesce(pagamento_valor, 0)::float8 AS valor,
           greatest(0, (current_date - (atualizado_em AT TIME ZONE 'America/Sao_Paulo')::date))::int AS dias,
           (pagamento_status = 'estorno_falhou_50') AS metade
      FROM reserva
     WHERE filial_id = ${F} AND pagamento_status LIKE 'estorno_falhou%'
       AND atualizado_em < now() - interval '2 days'
     ORDER BY atualizado_em
  `).catch(() => [] as Array<{ nome: string | null; valor: number; dias: number; metade: boolean }>);
  if (estornosTravados.length) {
    const total = estornosTravados.reduce((t, e) => t + (e.metade ? e.valor / 2 : e.valor), 0);
    atencao.push(
      `Estorno de reserva TRAVADO na operadora (${reais(total)}): ${estornosTravados
        .slice(0, 6)
        .map((e) => `${(e.nome ?? 'cliente').split(' ').slice(0, 2).join(' ')} ${reais(e.metade ? e.valor / 2 : e.valor)} há ${e.dias} dias`)
        .join(', ')} — o cliente não recebeu; devolver na mão e marcar "taxa devolvida" na reserva`,
    );
  }
  if (jornadasLongas.length) {
    atencao.push(
      `Jornada acima de 11 h: ${jornadasLongas
        .slice(0, 5)
        .map((j) => `${j.nome.split(' ')[0]} (${horas(j.minutos)})`)
        .join(', ')}`,
    );
  }
  const totalQueda = quedas.reduce((s, k) => s + k.minutos, 0);
  if (totalQueda >= 5) {
    atencao.push(`Servidor da loja ficou fora ${totalQueda} min (${quedas.length} ${quedas.length === 1 ? 'queda' : 'quedas'}, a primeira às ${quedas[0].hora})`);
  }

  return {
    filialId: filial.id,
    nome: filial.nome,
    dia,
    ativa: !!r0?.ativa,
    temMovimento,
    movimento,
    semanaPassada,
    periodos,
    porHora,
    pagamentos,
    recebido,
    permuta,
    pracas,
    top: topRows.map((t) => ({ nome: t.nome, qtd: num(t.qtd), valor: num(t.valor) })),
    equipe: {
      total: pessoas.length,
      funcoes,
      semCargo: pessoas.filter((p) => p.chave === 'salaosemcargo' || p.chave === 'outros').length,
    },
    cancelamentos,
    kds,
    avaliacoes,
    reservas,
    listaEspera: num(esperaRows[0]?.n),
    quedas,
    descontos,
    jornadasLongas,
    caixa: null,
    atencao,
  };
}

/** Metas de tempo do KDS direto da loja (`/api/tempos`, sem login). Falhou → padrão. */
async function metasDaLoja(caixaUrl: string | null): Promise<MetasKds> {
  const padrao: MetasKds = { padrao: 15, porPraca: {} };
  if (!caixaUrl) return padrao;
  try {
    const resp = await fetch(`${caixaUrl.replace(/\/+$/, '')}/api/tempos`, { signal: AbortSignal.timeout(3000) });
    if (!resp.ok) return padrao;
    const j = (await resp.json()) as { padrao?: number; areas?: Array<{ codigo?: number; minutos?: number | null }> };
    const metas: MetasKds = { padrao: num(j.padrao) || 15, porPraca: {} };
    for (const a of j.areas ?? []) {
      if (a.codigo != null && a.minutos != null && num(a.minutos) > 0) metas.porPraca[a.codigo] = num(a.minutos);
    }
    return metas;
  } catch {
    return padrao;
  }
}

// ---------------------------------------------------------------------------
// Caixa do dia: gavetas, saídas de dinheiro e maquininhas sem fechar
// ---------------------------------------------------------------------------
// A nuvem não recebe mais caixa nem sangria desde o corte do Consumer
// (07/09/2026): `caixa`/`caixa_operacao` pararam ali. A fonte é a loja, pelo
// canal assinado da Conferência de Caixa — só LEITURA (/relatorio e /conferir).
// Loja fora do ar não derruba o relatório: sai `caixa.ok = false` e o resto igual.
//
// O "dia" de /relatorio?data= é o dia do relógio do banco da loja, e cada loja
// está num fuso (Bar −03, Tabuará +00, Mar −07). Por isso lê D−1, D e D+1 e
// recorta pelo INSTANTE, na janela 05:00 → 05:00 BRT: cada saída aparece no
// relatório de um dia só, o dia em que o dinheiro saiu.

/** A leitura do caixa não pode segurar o relatório (cron e webhook têm 60 s). */
const PRAZO_CAIXA_MS = 9000;

/**
 * Cada parte EXTRA do relatório (ponto em aberto, escala, avaliações...) tem
 * prazo: passou, sai sem ela, como já sai quando dá erro. 09/12/2026: o cron
 * das 07:00 estourou os 300 s da Vercel e o resumo de 08/12 não saiu pra
 * ninguém. Também deixa no log a parte que demorou, pra achar a próxima.
 */
const PRAZO_EXTRA_MS = 25000;
async function comPrazoExtra<T>(p: Promise<T>, nome: string): Promise<T> {
  const t0 = Date.now();
  let relogio: ReturnType<typeof setTimeout> | undefined;
  const prazo = new Promise<never>((_, rej) => {
    relogio = setTimeout(() => rej(new Error(`${nome}: passou de ${PRAZO_EXTRA_MS / 1000} s`)), PRAZO_EXTRA_MS);
  });
  try {
    return await Promise.race([p, prazo]);
  } finally {
    clearTimeout(relogio);
    const ms = Date.now() - t0;
    if (ms > 5000) console.warn(`[relatorio-diario] ${nome} levou ${Math.round(ms / 1000)} s`);
  }
}

interface CxLoja {
  codigo: number;
  quem?: string | null;
  aberto_em?: string | null;
  fechado_em?: string | null;
  fundo?: number | null;
  esperado?: number | null;
  contado?: number | null;
  tipo?: string | null;
  formas?: Array<{ codigo?: number; valor?: number }>;
}
interface MovLoja {
  caixa: number;
  quando?: string | null;
  entrada?: number | null;
  saida?: number | null;
  obs?: string | null;
}
interface ConfLoja {
  codigo: number;
  quem?: string | null;
  tipo?: string | null;
  aberto_em?: string | null;
  pagamentos?: number;
  total?: number;
  fecharia?: boolean;
  categoria?: string | null;
  motivo?: string | null;
  canal?: { n?: number; total?: number } | null;
}

/** Forma "Dinheiro" no vendas-local. */
const FORMA_DINHEIRO = 1;

const r2 = (n: number): number => Math.round(n * 100) / 100;

/** Instante vindo da loja: ISO ("…Z") ou texto do Postgres, que vem com o fuso
 *  DA LOJA ("2026-10-01 08:45:05.628072-07", "2026-09-02 16:36:19.121+00"). */
function instanteDaLoja(v: unknown): Date | null {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)(?:\.(\d+))?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/.exec(s);
  let d: Date;
  if (m) {
    const hora = m[2].length === 5 ? `${m[2]}:00` : m[2];
    const ms = m[3] ? `.${m[3].slice(0, 3).padEnd(3, '0')}` : '';
    let fuso = m[4] ?? '-03:00';
    if (fuso !== 'Z') {
      const f = /^([+-]\d{2}):?(\d{2})?$/.exec(fuso);
      fuso = f ? `${f[1]}:${f[2] ?? '00'}` : '-03:00';
    }
    d = new Date(`${m[1]}T${hora}${ms}${fuso}`);
  } else {
    d = new Date(s);
  }
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "15:10" em BRT. */
function horaBr(d: Date): string {
  return new Date(d.getTime() - 3 * 3600 * 1000).toISOString().slice(11, 16);
}

/** "08/10" em BRT. */
function diaMesBr(d: Date): string {
  const y = dateToBrYmd(d);
  return `${y.slice(8, 10)}/${y.slice(5, 7)}`;
}

/** A observação do lançamento na gaveta é montada pela loja assim:
 *  sangria  → "levou: <quem levou> · <motivo> · <quem lançou>"
 *  despesa / suprimento → "<motivo> · <quem lançou>" */
function lerObsGaveta(obs: string | null | undefined): { levou: string | null; motivo: string; lancou: string | null } {
  const partes = String(obs ?? '')
    .split(' · ')
    .map((x) => x.trim())
    .filter(Boolean);
  let levou: string | null = null;
  if (partes.length && /^levou:/i.test(partes[0])) {
    levou = (partes.shift() ?? '').replace(/^levou:\s*/i, '').trim() || null;
  }
  const lancou = partes.length > 1 ? (partes.pop() ?? null) : null;
  return { levou, motivo: partes.join(' · ') || 'sem motivo', lancou };
}

/** Chave pra somar por pessoa: o nome é digitado no balcão ("Cintia", "cíntia "). */
function chaveNome(nome: string): string {
  return nome
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function caixaSemResposta(erro: string): CaixaDia {
  return {
    ok: false,
    erro,
    gavetas: [],
    saidas: [],
    entradas: [],
    totalSaidas: 0,
    totalEntradas: 0,
    porPessoa: [],
    maquininhas: null,
  };
}

/** Centavos de troco arredondado na abertura não viram alerta. */
const FOLGA_PASSAGEM = 1;
/** Quem entra costuma abrir o caixa antes de quem sai fechar o dele. */
const FOLGA_TROCA_MS = 2 * 3600 * 1000;

export interface CaixaNaFila {
  codigo: number;
  quem: string;
  aberto: Date;
  fechado: Date | null;
  fundo: number;
  /** saldo do fechamento (contado; sem contagem, o esperado) */
  saldo: number | null;
}

/**
 * Passagem de caixa: pra cada gaveta que abriu com fundo, acha o fechamento
 * anterior que esse fundo deveria repetir. Cada fechamento serve a UMA abertura.
 * Com mais de um fechamento esperando (a casa teve dois caixas), vale o que
 * mais se aproxima do fundo — um deles sozinho ou a soma de todos (a Prainha
 * Mar juntou dois caixas numa gaveta em 06/10). Gaveta que abre zerada é caixa
 * de apoio: não compara nem gasta o fechamento de ninguém.
 */
export function passagensDeGaveta(
  lista: CaixaNaFila[],
): Map<number, { de: string; fechou: Date; saldo: number; diferenca: number }> {
  const out = new Map<number, { de: string; fechou: Date; saldo: number; diferenca: number }>();
  const usados = new Set<number>();
  const fila = [...lista].sort((a, b) => a.aberto.getTime() - b.aberto.getTime() || a.codigo - b.codigo);
  for (const o of fila) {
    if (o.fundo < 0.01) continue;
    const ab = o.aberto.getTime();
    const espera = fila
      .filter(
        (c) =>
          c.codigo !== o.codigo &&
          !usados.has(c.codigo) &&
          c.fechado != null &&
          c.saldo != null &&
          c.saldo >= 0.01 &&
          c.aberto.getTime() < ab &&
          c.fechado.getTime() <= ab + FOLGA_TROCA_MS,
      )
      .sort((a, b) => (b.fechado as Date).getTime() - (a.fechado as Date).getTime());
    if (!espera.length) continue;
    // O mais recente ganha o empate.
    let melhor: CaixaNaFila[] = [espera[0]];
    let dist = Math.abs(o.fundo - (espera[0].saldo as number));
    for (const c of espera.slice(1)) {
      const d = Math.abs(o.fundo - (c.saldo as number));
      if (d < dist - 0.005) {
        melhor = [c];
        dist = d;
      }
    }
    if (espera.length > 1) {
      const soma = espera.reduce((t, c) => t + (c.saldo as number), 0);
      if (Math.abs(o.fundo - soma) < dist - 0.005) melhor = espera;
    }
    const saldo = r2(melhor.reduce((t, c) => t + (c.saldo as number), 0));
    for (const c of melhor) usados.add(c.codigo);
    const nomes = [...new Set(melhor.map((c) => c.quem))];
    out.set(o.codigo, {
      de: nomes.join(' + '),
      fechou: melhor[0].fechado as Date,
      saldo,
      diferenca: r2(o.fundo - saldo),
    });
  }
  return out;
}

/** Gavetas, saídas de dinheiro e maquininhas abertas da casa no dia. Nunca lança. */
async function caixaDaLoja(filialId: string, dia: string): Promise<CaixaDia> {
  try {
    const leitura = Promise.all([
      chamarLojaCaixa(filialId, `/relatorio?data=${somaDias(dia, -1)}`),
      chamarLojaCaixa(filialId, `/relatorio?data=${dia}`),
      chamarLojaCaixa(filialId, `/relatorio?data=${somaDias(dia, 1)}`),
      chamarLojaCaixa(filialId, '/conferir'),
    ]);
    // Só pra passagem de caixa: o fechamento anterior pode ser de 2 ou 3 dias
    // atrás (casa que não abriu na véspera). Se não vier, o resto sai igual.
    const leituraAntes = Promise.all([
      chamarLojaCaixa(filialId, `/relatorio?data=${somaDias(dia, -3)}`),
      chamarLojaCaixa(filialId, `/relatorio?data=${somaDias(dia, -2)}`),
    ]).catch(() => null);
    let relogio: ReturnType<typeof setTimeout> | undefined;
    const prazo = new Promise<null>((res) => {
      relogio = setTimeout(() => res(null), PRAZO_CAIXA_MS);
    });
    const lido = await Promise.race([leitura, prazo]);
    const lidoAntes = lido ? await Promise.race([leituraAntes, prazo]) : null;
    clearTimeout(relogio);
    if (!lido) return caixaSemResposta('a loja não respondeu a tempo');
    const [antes, noDia, depois, conf] = lido;
    const dias = [antes, noDia, depois];
    const falhou = dias.find((x) => !x.ok);
    if (falhou) return caixaSemResposta(String(falhou.erro || 'a loja não respondeu'));

    const iniMs = new Date(`${dia}T05:00:00-03:00`).getTime();
    const fimMs = new Date(`${somaDias(dia, 1)}T05:00:00-03:00`).getTime();
    const agoraMs = Date.now();
    // O trecho que as 3 leituras cobrem com certeza, seja qual for o fuso da loja.
    const cobreDe = new Date(`${somaDias(dia, -1)}T12:00:00Z`).getTime();
    const cobreAte = new Date(`${somaDias(dia, 2)}T00:00:00Z`).getTime();

    // O estado do caixa (fundo, esperado, contado, fechado) é o de AGORA em
    // qualquer um dos dias; o recebido por forma é só do dia pedido → soma.
    interface Acum {
      codigo: number;
      quem: string;
      tipo: string;
      aberto: Date | null;
      fechado: Date | null;
      fundo: number;
      esperado: number | null;
      contado: number | null;
      dinheiro: number;
      entradas: number;
      saidas: number;
    }
    const cxs = new Map<number, Acum>();
    const movs = new Map<string, MovLoja>();
    for (const d of dias) {
      for (const c of (Array.isArray(d.caixas) ? d.caixas : []) as CxLoja[]) {
        const cod = Number(c.codigo);
        if (!Number.isFinite(cod)) continue;
        const a: Acum = cxs.get(cod) ?? {
          codigo: cod,
          quem: '',
          tipo: 'sistema',
          aberto: null,
          fechado: null,
          fundo: 0,
          esperado: null,
          contado: null,
          dinheiro: 0,
          entradas: 0,
          saidas: 0,
        };
        a.quem = String(c.quem ?? '').trim() || a.quem;
        a.tipo = String(c.tipo ?? a.tipo);
        a.aberto = instanteDaLoja(c.aberto_em) ?? a.aberto;
        a.fechado = instanteDaLoja(c.fechado_em);
        a.fundo = num(c.fundo);
        a.esperado = c.esperado == null ? null : num(c.esperado);
        a.contado = c.contado == null ? null : num(c.contado);
        for (const f of c.formas ?? []) {
          if (Number(f.codigo) === FORMA_DINHEIRO) a.dinheiro += num(f.valor);
        }
        cxs.set(cod, a);
      }
      for (const m of (Array.isArray(d.movs) ? d.movs : []) as MovLoja[]) {
        movs.set([m.caixa, m.quando, m.entrada, m.saida, m.obs].join('|'), m);
      }
    }

    const saidas: MovGaveta[] = [];
    const entradas: MovGaveta[] = [];
    const ordem = new Map<MovGaveta, number>();
    for (const m of movs.values()) {
      const quando = instanteDaLoja(m.quando);
      const cx = cxs.get(Number(m.caixa));
      const entra = num(m.entrada);
      const sai = num(m.saida);
      if (cx) {
        cx.entradas += entra;
        cx.saidas += sai;
      }
      if (!quando) continue;
      const t = quando.getTime();
      if (t < iniMs || t >= fimMs) continue;
      const obs = lerObsGaveta(m.obs);
      const base = {
        hora: horaBr(quando),
        diaMes: diaMesBr(quando),
        caixa: Number(m.caixa),
        caixaDe: cx?.quem || `caixa ${m.caixa}`,
        ...obs,
      };
      if (sai > 0) {
        const linha = { ...base, valor: r2(sai) };
        saidas.push(linha);
        ordem.set(linha, t);
      }
      if (entra > 0) {
        const linha = { ...base, valor: r2(entra) };
        entradas.push(linha);
        ordem.set(linha, t);
      }
    }
    const porHora = (a: MovGaveta, b: MovGaveta) => (ordem.get(a) ?? 0) - (ordem.get(b) ?? 0);
    saidas.sort(porHora);
    entradas.sort(porHora);

    const pessoas = new Map<string, { nome: string; valor: number; n: number }>();
    for (const x of saidas) {
      // Despesa paga no balcão não tem "quem levou": a loja só pede o nome na sangria.
      const nome = x.levou ?? 'despesa paga no caixa';
      const k = chaveNome(nome);
      const p = pessoas.get(k) ?? { nome, valor: 0, n: 0 };
      p.valor = r2(p.valor + x.valor);
      p.n += 1;
      pessoas.set(k, p);
    }

    const rotulo = (d: Date) => `${diaMesBr(d)} ${horaBr(d)}`;

    // Passagem de caixa: a fila de gavetas do trecho lido (até 3 dias antes).
    const filaCx = new Map<number, CaixaNaFila>();
    for (const d of lidoAntes ?? []) {
      if (!d?.ok) continue;
      for (const c of (Array.isArray(d.caixas) ? d.caixas : []) as CxLoja[]) {
        const cod = Number(c.codigo);
        const aberto = instanteDaLoja(c.aberto_em);
        if (!Number.isFinite(cod) || !aberto || String(c.tipo ?? '') === 'maquininha') continue;
        const saldo = c.contado != null ? num(c.contado) : c.esperado != null ? num(c.esperado) : null;
        filaCx.set(cod, {
          codigo: cod,
          quem: String(c.quem ?? '').trim() || `caixa ${cod}`,
          aberto,
          fechado: instanteDaLoja(c.fechado_em),
          fundo: num(c.fundo),
          saldo,
        });
      }
    }
    for (const c of cxs.values()) {
      if (c.tipo === 'maquininha' || c.aberto == null) continue;
      filaCx.set(c.codigo, {
        codigo: c.codigo,
        quem: c.quem || `caixa ${c.codigo}`,
        aberto: c.aberto,
        fechado: c.fechado,
        fundo: c.fundo,
        saldo: c.contado ?? c.esperado,
      });
    }
    const passagens = passagensDeGaveta([...filaCx.values()]);

    const gavetas: GavetaDia[] = [...cxs.values()]
      .filter((c) => c.tipo !== 'maquininha' && c.aberto != null)
      .filter((c) => {
        const ab = (c.aberto as Date).getTime();
        return ab < fimMs && (c.fechado == null || c.fechado.getTime() >= iniMs);
      })
      .sort((a, b) => (a.aberto as Date).getTime() - (b.aberto as Date).getTime())
      .map((c) => {
        const ab = (c.aberto as Date).getTime();
        const aberta = c.fechado == null;
        let esperado = c.esperado;
        // Gaveta ainda aberta: a loja só calcula o saldo ao fechar. Dá pra dizer
        // quanto deve ter lá dentro se a leitura pegou o caixa desde a abertura.
        if (aberta && ab >= cobreDe && agoraMs <= cobreAte) {
          esperado = r2(c.fundo + c.dinheiro + c.entradas - c.saidas);
        }
        const contado = aberta ? null : c.contado;
        return {
          codigo: c.codigo,
          quem: c.quem || `caixa ${c.codigo}`,
          abertoEm: rotulo(c.aberto as Date),
          fechadoEm: c.fechado ? rotulo(c.fechado) : null,
          aberta,
          doDia: ab >= iniMs,
          diasAberta: aberta ? Math.floor((agoraMs - ab) / DIA_MS) : 0,
          fundo: r2(c.fundo),
          dinheiro: r2(c.dinheiro),
          entradas: r2(c.entradas),
          saidas: r2(c.saidas),
          esperado,
          contado,
          diferenca: !aberta && esperado != null && contado != null ? r2(contado - esperado) : null,
          passagem: (() => {
            const p = passagens.get(c.codigo);
            return p ? { de: p.de, fechouEm: rotulo(p.fechou), saldo: p.saldo, diferenca: p.diferenca } : null;
          })(),
        };
      });

    // Maquininhas: a conferência diz como está AGORA (não tem histórico). Entra
    // o que abriu até o fim do dia do relatório e continua aberto.
    let maquininhas: MaquininhaAberta[] | null = null;
    if (conf.ok && Array.isArray(conf.caixas)) {
      const passageiras = ['extrato_atrasado', 'extrato_indisponivel', 'erro_banco'];
      maquininhas = (conf.caixas as ConfLoja[])
        .filter((c) => c.tipo === 'maquininha')
        .map((c) => ({ c, aberto: instanteDaLoja(c.aberto_em) }))
        .filter((x): x is { c: ConfLoja; aberto: Date } => x.aberto != null && x.aberto.getTime() < fimMs)
        .sort((a, b) => a.aberto.getTime() - b.aberto.getTime())
        .map(({ c, aberto }) => {
          const fecharia = c.fecharia === true;
          const categoria = c.categoria ?? null;
          return {
            codigo: Number(c.codigo),
            quem: cxs.get(Number(c.codigo))?.quem || String(c.quem ?? '').trim() || `caixa ${c.codigo}`,
            desde: rotulo(aberto),
            dias: Math.floor((agoraMs - aberto.getTime()) / DIA_MS),
            pagamentos: num(c.pagamentos),
            total: r2(num(c.total)),
            fecharia,
            categoria,
            motivo: c.motivo
              ? motivoSemExtrato(String(c.motivo)).replace(' (vai até 00/00/0000)', ' (a nuvem ainda não tem extrato da Cielo desta casa)')
              : null,
            canal: r2(num(c.canal?.total)),
            // Extrato do próprio dia que ainda não chegou é passageiro; o resto
            // (dinheiro lançado, sem par, duplicado, ou caixa de dias atrás) é trava.
            // Casa sem extrato da Cielo: o arquivo não chega, então não é passageiro.
            travada:
              !fecharia &&
              (!passageiras.includes(categoria ?? '') || aberto.getTime() < iniMs || semExtratoCielo(null, c.motivo)),
          };
        });
    }

    return {
      ok: true,
      erro: null,
      gavetas,
      saidas,
      entradas,
      totalSaidas: r2(saidas.reduce((s, x) => s + x.valor, 0)),
      totalEntradas: r2(entradas.reduce((s, x) => s + x.valor, 0)),
      porPessoa: [...pessoas.values()].sort((a, b) => b.valor - a.valor),
      maquininhas,
    };
  } catch (e) {
    return caixaSemResposta(e instanceof Error ? e.message : 'falha ao ler o caixa da loja');
  }
}

/** O que do caixa vira ponto de atenção do dia. */
function atencaoDoCaixa(cx: CaixaDia): string[] {
  const out: string[] = [];
  if (!cx.ok) return out;
  for (const g of cx.gavetas) {
    if (g.diferenca != null && Math.abs(g.diferenca) >= 1) {
      out.push(
        `Gaveta de ${g.quem} fechou com ${reais(Math.abs(g.diferenca))} ${g.diferenca < 0 ? 'a menos' : 'a mais'} que o esperado (esperado ${reais(g.esperado ?? 0)}, contado ${reais(g.contado ?? 0)})`,
      );
    }
    // Dinheiro: o caixa que abre tem que abrir com o saldo do que fechou.
    const p = g.passagem;
    if (g.doDia && p && Math.abs(p.diferenca) >= FOLGA_PASSAGEM) {
      out.push(
        `Gaveta de ${g.quem} abriu (${g.abertoEm}) com ${reais(g.fundo)}, mas o caixa anterior (${p.de}) fechou ${p.fechouEm} com ${reais(p.saldo)} — ` +
          (p.diferenca < 0
            ? `${reais(Math.abs(p.diferenca))} a menos, sem saída registrada`
            : `${reais(p.diferenca)} a mais, sem entrada registrada`),
      );
    }
    if (g.aberta && g.diasAberta >= 2) {
      out.push(`Gaveta de ${g.quem} aberta desde ${g.abertoEm.slice(0, 5)} (${g.diasAberta} dias) — ninguém fechou`);
    }
  }
  const travadas = (cx.maquininhas ?? []).filter((m) => m.travada);
  if (travadas.length) {
    const lista = travadas
      .slice(0, 5)
      .map((m) => `${m.quem} desde ${m.desde.slice(0, 5)} (${reais(m.total)})`)
      .join(', ');
    const mesmoMotivo = travadas.every((m) => m.categoria === travadas[0].categoria);
    const semExtrato = travadas.every((m) => (m.motivo ?? '').includes('a nuvem ainda não tem extrato'));
    const curto: Record<string, string> = {
      extrato_atrasado: 'o extrato da Cielo desses dias ainda não chegou',
      extrato_indisponivel: 'a loja não conseguiu ler o extrato da Cielo',
      dinheiro_lancado: 'tem dinheiro lançado em caixa de maquininha',
      sem_par: 'tem cartão ou Pix sem par na Cielo',
      duplicado: 'tem pagamento lançado em dobro',
      erro_banco: 'a conferência deu erro na loja',
    };
    const porque = semExtrato
      ? 'a nuvem não tem extrato da Cielo desta casa, então a conferência não fecha nenhum'
      : mesmoMotivo
        ? (curto[travadas[0].categoria ?? ''] ?? travadas[0].motivo ?? 'não conferem')
        : 'motivos em Financeiro › Conferência de caixa';
    out.push(
      `${pl(travadas.length, 'caixa de maquininha travado', 'caixas de maquininha travados')} sem fechar: ${lista}` +
        (travadas.length > 5 ? ` e mais ${travadas.length - 5}` : '') +
        ` — ${porque}`,
    );
  }
  return out;
}

/** Relatório do dia de todas as casas da organização (só as que estão em operação). */
export async function montarRelatorioOrganizacao(organizacaoId: string, dia: string): Promise<RelatorioCasa[]> {
  const filiais = await q<{ id: string; nome: string; caixa_url: string | null }>(sql`
    SELECT id, nome, caixa_url FROM filial WHERE organizacao_id = ${organizacaoId} ORDER BY cnpj, nome
  `);
  return montarRelatorioFiliais(filiais, dia);
}

/** Quantos dias pra trás o relatório procura ponto sem fechar (até o próprio dia). */
const DIAS_PONTO_ABERTO = 7;

/**
 * Pontos incompletos da casa nos últimos 7 dias operacionais até `dia`, que
 * ninguém corrigiu ainda. Mesma regra do /rh/ponto/relatorio: por casa, entrada
 * sem saída (inclusive duas entradas seguidas) ou saída sem entrada.
 */
async function pontoEmAbertoDaCasa(filialId: string, dia: string): Promise<PontoAberto[]> {
  const desde = somaDias(dia, -(DIAS_PONTO_ABERTO - 1));
  const rows = await q<{ funcionario_id: string; nome: string; dia: string; pre: boolean; batidas: Array<{ h: string; t: string; q: string }> }>(sql`
    SELECT b.funcionario_id, f.nome, b.dia_operacional::text AS dia, f.intervalo_pre_assinalado AS pre,
           json_agg(json_build_object(
             'h', to_char(b.quando AT TIME ZONE ${TZ}, 'HH24:MI'),
             't', b.tipo,
             'q', b.quando) ORDER BY b.quando) AS batidas
      FROM ponto_batida b
      JOIN funcionario f ON f.id = b.funcionario_id
     WHERE b.filial_id = ${filialId}
       AND b.dia_operacional >= ${desde}::date AND b.dia_operacional <= ${dia}::date
       AND b.excluida_em IS NULL
     GROUP BY b.funcionario_id, f.nome, b.dia_operacional, f.intervalo_pre_assinalado
  `);
  const out: PontoAberto[] = [];
  for (const r of rows) {
    const falta: string[] = [];
    let aberta: string | null = null;
    for (const b of r.batidas ?? []) {
      if (b.t === 'saida') {
        if (aberta == null) falta.push(`saída ${b.h} sem entrada`);
        aberta = null;
      } else {
        if (aberta != null) falta.push(`entrou ${aberta}, sem saída`);
        aberta = b.h;
      }
    }
    if (aberta != null) falta.push(`entrou ${aberta}, sem saída`);
    // Intervalo obrigatório (03/11/2026): mais de 6h sem bater o intervalo
    // também é pendência — o dia fica fora da folha até lançar o intervalo.
    if (!falta.length) {
      const calc = calcularDia((r.batidas ?? []).map((b) => ({ quando: new Date(b.q), tipo: b.t === 'saida' ? 'saida' : 'entrada' })));
      if (faltaIntervalo(r.dia, calc, !!r.pre)) {
        falta.push(`${Math.floor(calc.totalMin / 60)}h${String(calc.totalMin % 60).padStart(2, '0')} sem bater o intervalo (fora da folha)`);
      }
    }
    if (falta.length) out.push({ funcionarioId: r.funcionario_id, nome: r.nome, dia: r.dia, falta });
  }
  // Mais recente primeiro; no mesmo dia, por nome.
  return out.sort((a, b) => (a.dia === b.dia ? a.nome.localeCompare(b.nome, 'pt-BR') : a.dia < b.dia ? 1 : -1));
}

/**
 * Quem é registrado (CLT mensal ou intermitente) e bateu a última saída do dia
 * operacional depois das 22h. Decisão do dono 05/11/2026 ("estamos sem recursos"
 * → escala até 22h): o adicional noturno é lei e continua pago; o jeito de não
 * gastar com ele é a equipe sair até 22h. Diarista fica fora (não tem noturno).
 */
/** Dono 05/11/2026: tirou o noturno e "não avisa nada" — o bloco 🌙 fica desligado. Voltar = true. */
const AVISAR_SAIDA_DEPOIS_22 = false;

async function saidasDepoisDas22DaCasa(filialId: string, dia: string): Promise<SaidaDepoisDas22[]> {
  const rows = await q<{ nome: string; saida: string; minutos: number; regime: string | null }>(sql`
    WITH s AS (
      SELECT b.funcionario_id, max(b.quando) AS ult
        FROM ponto_batida b
       WHERE b.filial_id = ${filialId}
         AND b.dia_operacional = ${dia}::date
         AND b.excluida_em IS NULL
         AND b.tipo = 'saida'
       GROUP BY b.funcionario_id
    )
    SELECT f.nome, f.regime_salarial AS regime,
           to_char(s.ult AT TIME ZONE ${TZ}, 'HH24:MI') AS saida,
           floor(extract(epoch FROM (s.ult - ((${dia}::date + time '22:00') AT TIME ZONE ${TZ}))) / 60)::int AS minutos
      FROM s
      JOIN funcionario f ON f.id = s.funcionario_id
     WHERE s.ult > ((${dia}::date + time '22:00') AT TIME ZONE ${TZ})
       AND f.regime_salarial IN ('clt_mensal', 'intermitente_hora')
     ORDER BY s.ult DESC, f.nome
  `);
  // Segundos depois das 22:00 não contam (saiu na hora).
  return rows
    .map((r) => ({ nome: r.nome, saida: r.saida, minutos: Number(r.minutos), regime: r.regime }))
    .filter((r) => r.minutos >= 1);
}

/** Quantos dias pra trás o relatório procura venda da Cielo sem lançamento (o EDI chega D+1). */
const DIAS_CARTAO_FORA = 7;

/**
 * Vendas na maquininha (extrato da Cielo) dos últimos 7 dias até `dia` que não
 * casaram com nenhum pagamento do nosso sistema (match_pdv_cielo nem
 * conciliacao_pagamento) e que ninguém aceitou como exceção. Pedido do dono
 * 05/11/2026: "quais cartões não passaram pelo nosso sistema".
 */
async function cartoesForaDoSistemaDaCasa(filialId: string, dia: string): Promise<CartaoForaDoSistema[]> {
  const desde = somaDias(dia, -(DIAS_CARTAO_FORA - 1));
  const rows = await q<{ dia: string; hora: string | null; valor: string; forma: string | null; bandeira: string | null; nsu: string | null }>(sql`
    SELECT va.data_venda::text AS dia, left(va.hora_venda, 5) AS hora, va.valor_bruto::text AS valor,
           va.forma_pagamento AS forma, va.bandeira, va.nsu
      FROM venda_adquirente va
     WHERE va.filial_id = ${filialId}
       AND va.data_venda >= ${desde}::date AND va.data_venda <= ${dia}::date
       AND va.valor_bruto > 0
       AND NOT EXISTS (SELECT 1 FROM match_pdv_cielo m WHERE m.venda_adquirente_id = va.id)
       AND NOT EXISTS (SELECT 1 FROM conciliacao_pagamento c WHERE c.venda_adquirente_id = va.id)
       AND NOT EXISTS (SELECT 1 FROM excecao x WHERE x.venda_adquirente_id = va.id AND x.aceita_em IS NOT NULL)
     ORDER BY va.data_venda DESC, va.hora_venda DESC NULLS LAST
  `);
  return rows.map((r) => ({ dia: r.dia, hora: r.hora, valor: Number(r.valor), forma: r.forma, bandeira: r.bandeira, nsu: r.nsu }));
}

/** Eventos de ticket cadastrados na casa nesse dia: encerrado vale a foto, aberto conta ao vivo. */
export async function eventosDoDia(filialId: string, dia: string): Promise<EventoDia[]> {
  const linhas = await q<{
    id: string; nome: string; pagador: string | null; valor_ticket: string; convidados: number | null; status: string;
    produtos: number[] | null; pratos: string | null; valor_tickets: string | null; valor_pdv: string | null; valor_recebido: string | null;
  }>(sql`
    SELECT id, nome, pagador, valor_ticket, convidados, status, produtos, pratos, valor_tickets, valor_pdv, valor_recebido
      FROM evento_ticket
     WHERE filial_id = ${filialId} AND dia = ${dia}::date
     ORDER BY criado_em
  `);
  return Promise.all(
    linhas.map(async (e) => {
      const valorTicket = Number(e.valor_ticket);
      const base = { id: e.id, nome: e.nome, pagador: e.pagador, valorTicket, convidados: e.convidados, status: e.status, recebido: Number(e.valor_recebido ?? 0) };
      if (e.status !== 'ABERTO') {
        return { ...base, pratos: Number(e.pratos ?? 0), emTickets: Number(e.valor_tickets ?? 0), pdv: Number(e.valor_pdv ?? 0) };
      }
      const c = await contarEvento(filialId, dia, (e.produtos ?? []).map(Number));
      return { ...base, pratos: c.pratos, emTickets: Math.round(c.pratos * valorTicket * 100) / 100, pdv: c.pdv };
    }),
  );
}

export async function montarRelatorioFiliais(
  filiais: Array<{ id: string; nome: string; caixa_url?: string | null }>,
  dia: string,
): Promise<RelatorioCasa[]> {
  const casas = await Promise.all(
    filiais.map(async (f) => {
      // O caixa vem da loja em paralelo com o resto; casa sem loja ligada fica sem.
      const [casa, caixa, eventos] = await Promise.all([
        (async () => montarRelatorioCasa(f, dia, await metasDaLoja(f.caixa_url ?? null)))(),
        f.caixa_url?.trim() ? caixaDaLoja(f.id, dia) : Promise.resolve(null),
        // Evento de ticket é extra: se a leitura falhar, o relatório sai sem ele.
        comPrazoExtra(eventosDoDia(f.id, dia), `${f.nome} eventos`).catch(() => [] as EventoDia[]),
      ]);
      // Ponto em aberto (26/10/2026, dono): também é extra — falhou, sai sem.
      casa.pontoEmAberto = await comPrazoExtra(pontoEmAbertoDaCasa(f.id, dia), `${f.nome} ponto em aberto`).catch((e) => {
        console.error('[relatorio-diario] ponto em aberto:', e);
        return [] as PontoAberto[];
      });
      // Banco de horas em alerta (4 meses) ou vencido (6 meses) (19/11/2026, dono) — extra: falhou, sai sem.
      casa.bancoHorasPrazo = await comPrazoExtra(bancoHorasPrazoDaCasa(f.id), `${f.nome} banco de horas`).catch((e) => {
        console.error('[relatorio-diario] banco de horas (prazo):', e);
        return [] as BancoHorasPrazo[];
      });
      // Contrato de experiência vencendo (05/12/2026, dono) — extra: falhou, sai sem.
      casa.experienciaVencendo = await comPrazoExtra(experienciasVencendoDaCasa(f.id, hojeBr()), `${f.nome} experiência`).catch((e) => {
        console.error('[relatorio-diario] experiência vencendo:', e);
        return [] as ExperienciaVencendo[];
      });
      // Folga de feriado trabalhado vencendo (08/12/2026, dono) — extra: falhou, sai sem.
      casa.feriadoFolgaVencendo = await comPrazoExtra(feriadosVencendoDaCasa(f.id, hojeBr()), `${f.nome} feriado`).catch((e) => {
        console.error('[relatorio-diario] folga de feriado:', e);
        return [] as FeriadoVencendo[];
      });
      // Saída depois das 22h (05/11/2026). Desligado no mesmo dia (dono: "não avisa nada") — AVISAR_SAIDA_DEPOIS_22.
      casa.saidasDepoisDas22 = !AVISAR_SAIDA_DEPOIS_22 ? [] : await comPrazoExtra(saidasDepoisDas22DaCasa(f.id, dia), `${f.nome} saída 22h`).catch((e) => {
        console.error('[relatorio-diario] saída depois das 22h:', e);
        return [] as SaidaDepoisDas22[];
      });
      // Cartões na maquininha sem lançamento no sistema (05/11/2026, dono). Extra — falhou, sai sem.
      casa.cartoesForaDoSistema = await comPrazoExtra(cartoesForaDoSistemaDaCasa(f.id, dia), `${f.nome} cartões`).catch((e) => {
        console.error('[relatorio-diario] cartões fora do sistema:', e);
        return [] as CartaoForaDoSistema[];
      });
      // Documentos da empresa (26/10/2026): vencido ou vence em até 30 dias. Extra — falhou, sai sem.
      casa.documentosVencendo = await comPrazoExtra(documentosVencendoDaCasa(f.id), `${f.nome} documentos`).catch((e) => {
        console.error('[relatorio-diario] documentos:', e);
        return [] as DocVencendo[];
      });
      // Pendências da escala (31/10/2026, dono: "houve uma demissão, quem cobre?").
      // Conta a partir de hoje (não do dia do relatório). Extra — falhou, sai sem.
      // Antes: entrou ou saiu → a escala se refaz (30/11/2026). Rede de segurança
      // pra saída/entrada que não passou pela tela. Extra — falhou, sai sem.
      casa.escalaRefeita = await comPrazoExtra(refazerEscalaDaCasa(f.id, hojeBr(), null), `${f.nome} refazer escala`).catch((e) => {
        console.error('[relatorio-diario] refazer escala:', e);
        return undefined;
      });
      casa.pendenciasEscala = await comPrazoExtra(pendenciasEscala(f.id, hojeBr()), `${f.nome} pendências da escala`).catch((e) => {
        console.error('[relatorio-diario] pendências da escala:', e);
        return undefined;
      });
      // Avaliações públicas (01/11/2026, dono: "a média do resumo é sempre 5").
      // O ⭐ é só o QR da mesa; TripAdvisor e Google entram em linhas próprias. Extra — falhou, sai sem.
      casa.tripadvisor = await comPrazoExtra(tripadvisorDoDia(f.id, dia), `${f.nome} tripadvisor`).catch((e) => {
        console.error('[relatorio-diario] tripadvisor:', e);
        return null;
      });
      casa.google = await comPrazoExtra(googleDoDia(f.id, dia), `${f.nome} google`).catch((e) => {
        console.error('[relatorio-diario] google:', e);
        return null;
      });
      // Calendário de eventos (03/11/2026, dono): de hoje até 14 dias, com status. Extra — falhou, sai sem.
      casa.proximosEventos = await comPrazoExtra(eventosNoPeriodo([f.id], hojeBr(), somaDias(hojeBr(), DIAS_PROXIMOS_EVENTOS)), `${f.nome} calendário`).catch((e) => {
        console.error('[relatorio-diario] calendário de eventos:', e);
        return [] as EventoCalendario[];
      });
      // Dinheiro com cada portador (23/11/2026, dono). Extra — falhou, sai sem.
      casa.portadores = await comPrazoExtra(saldosDaFilial(f.id), `${f.nome} portadores`).catch((e) => {
        console.error('[relatorio-diario] portadores:', e);
        return [] as PortadorSaldo[];
      });
      const taBaixas = [1, 2, 3].reduce((s, n) => s + (casa.tripadvisor?.porNota[n] ?? 0), 0);
      if (taBaixas) {
        casa.atencao.push(`TripAdvisor: ${taBaixas} ${taBaixas === 1 ? 'avaliação nova' : 'avaliações novas'} com nota 3 ou menos — ver em /avaliacoes`);
      }
      for (const b of (casa.google?.baixas ?? []).slice(0, 3)) {
        casa.atencao.push(`Google: nota ${b.nota}${b.hora ? ` às ${b.hora}` : ''}${b.texto ? `: "${b.texto.slice(0, 120)}"` : ''}`);
      }
      if (eventos.length) {
        casa.eventos = eventos;
        // A queda contra a semana passada foi medida só com o PDV; com ticket de
        // evento o dia vale mais — mede de novo com o evento dentro.
        const tickets = ticketsDeEvento(casa);
        if (tickets > 0) {
          const sp = casa.semanaPassada.total;
          const comEvento = faturamentoDoDia(casa);
          const i = casa.atencao.findIndex((a) => a.startsWith('Faturamento ') && a.includes('abaixo do mesmo dia da semana passada'));
          if (i >= 0) {
            if (sp > 500 && comEvento < sp * 0.7) {
              const queda = Math.round((1 - comEvento / sp) * 100);
              casa.atencao[i] = `Faturamento ${queda}% abaixo do mesmo dia da semana passada (${reais(sp, false)}), já com o evento`;
            } else {
              casa.atencao.splice(i, 1);
            }
          }
        }
        for (const e of eventos) {
          if (e.status === 'ABERTO' && e.pratos > 0) {
            casa.atencao.push(`Evento "${e.nome}" ainda não foi encerrado: ${e.pratos} pratos (${reais(e.emTickets)} em tickets) sem lançar a receber`);
          }
          if (e.convidados && e.pratos > e.convidados) {
            casa.atencao.push(`Evento "${e.nome}": saíram ${e.pratos} pratos e o combinado era ${e.convidados} — ${e.pratos - e.convidados} a mais`);
          }
        }
      }
      if (caixa) {
        casa.caixa = caixa;
        casa.atencao.push(...atencaoDoCaixa(caixa));
      }
      return casa;
    }),
  );
  return casas.filter((c) => c.ativa || c.temMovimento);
}

/** Documentos vigentes da casa vencidos ou vencendo em até 30 dias (a contar de hoje). */
async function documentosVencendoDaCasa(filialId: string): Promise<DocVencendo[]> {
  const hoje = hojeBr();
  const rows = (await db.execute(sql`
    SELECT tipo, titulo, validade::text AS validade
      FROM empresa_documento
     WHERE filial_id = ${filialId}
       AND substituido_por IS NULL AND cancelado_em IS NULL
       AND NOT sem_vencimento AND validade IS NOT NULL
       AND validade <= (${hoje}::date + 30)
     ORDER BY validade
  `)) as unknown as Array<{ tipo: string; titulo: string | null; validade: string }>;
  const lista: DocVencendo[] = rows.map((r) => ({ titulo: r.titulo || rotuloTipoDoc(r.tipo), validade: r.validade, dias: diasEntre(hoje, r.validade) }));
  // Certificados também vencem (pedido do dono 12/11/2026): avisa a partir de 30 dias antes.
  const certs = await certificadosVencendoDaCasa(filialId, hoje).catch((e) => {
    console.error('[relatorio-diario] certificados:', e);
    return [] as DocVencendo[];
  });
  return [...lista, ...certs].sort((a, b) => a.validade.localeCompare(b.validade));
}

/** Certificado da API Pix Sicredi e certificado digital A1 (SEFAZ) vencidos ou vencendo em até 30 dias. */
async function certificadosVencendoDaCasa(filialId: string, hoje: string): Promise<DocVencendo[]> {
  const out: DocVencendo[] = [];
  const sic = await credencialSicredi(filialId).catch(() => null);
  if (sic?.cert?.length) {
    try {
      const validade = dateToBrYmd(new Date(new X509Certificate(sic.cert).validTo));
      const dias = diasEntre(hoje, validade);
      if (dias <= 30) {
        out.push({
          titulo: 'Certificado da API Pix Sicredi',
          validade,
          dias,
          link: `https://app.prainhabar.com/configuracoes/pagamento?${new URLSearchParams({ filialId }).toString()}`,
        });
      }
    } catch { /* certificado ilegível: o teste de conexão da tela já acusa */ }
  }
  const a1 = (await db.execute(sql`
    SELECT validade_fim::text AS validade
      FROM certificado_filial
     WHERE filial_id = ${filialId} AND ativo AND validade_fim IS NOT NULL
       AND validade_fim <= (${hoje}::date + 30)
     ORDER BY validade_fim DESC
     LIMIT 1
  `)) as unknown as Array<{ validade: string }>;
  for (const r of a1) {
    out.push({
      titulo: 'Certificado digital A1 (notas/SEFAZ)',
      validade: r.validade,
      dias: diasEntre(hoje, r.validade),
      link: 'https://app.prainhabar.com/configuracoes/certificados',
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Texto (WhatsApp)
// ---------------------------------------------------------------------------

/** Uma linha, sem quebra — vai na variável do modelo da Meta. */
export function resumoUmaLinha(casas: RelatorioCasa[]): string {
  const total = casas.reduce((s, c) => s + faturamentoDoDia(c), 0);
  const partes = casas.map((c) =>
    c.movimento.contas
      ? `${c.nome} ${reais(faturamentoDoDia(c), false)} (${pl(c.movimento.contas, 'conta', 'contas')}${ticketsDeEvento(c) > 0 ? ', com evento' : ''})`
      : `${c.nome} sem movimento`,
  );
  const abertos = casas.reduce((s, c) => s + (c.pontoEmAberto?.length ?? 0), 0);
  const docs = casas.reduce((s, c) => s + (c.documentosVencendo?.length ?? 0), 0);
  const banco = casas.reduce((s, c) => s + (c.bancoHorasPrazo?.filter((p) => p.vencidoMin > 0).length ?? 0), 0);
  const experiencia = casas.reduce((s, c) => s + (c.experienciaVencendo?.length ?? 0), 0);
  const folgaFeriado = casas.reduce((s, c) => s + (c.feriadoFolgaVencendo?.length ?? 0), 0);
  const cartoes = casas.reduce((s, c) => s + (c.cartoesForaDoSistema?.length ?? 0), 0);
  const escala = casas.reduce((s, c) => s + totalPendencias(c.pendenciasEscala), 0);
  const depois22 = casas.reduce((s, c) => s + (c.saidasDepoisDas22?.length ?? 0), 0);
  return `${partes.join(' · ')} · Total ${reais(total, false)}${abertos ? ` · Ponto em aberto: ${abertos}` : ''}${banco ? ` · Banco de horas vencido: ${banco}` : ''}${experiencia ? ` · Experiência vencendo: ${experiencia}` : ''}${folgaFeriado ? ` · Folga de feriado vencendo: ${folgaFeriado}` : ''}${
    docs ? ` · Documentos vencendo: ${docs}` : ''
  }${escala ? ` · Escala: ${escala} ${escala === 1 ? "pendência" : "pendências"}` : ''}${
    cartoes ? ` · Cartões fora do sistema: ${cartoes}` : ''
  }${depois22 ? ` · Saíram depois das 22h: ${depois22}` : ''}`;
}

const nota1 = (n: number | null) => (n == null ? '—' : n.toFixed(1).replace('.', ','));

/** TripAdvisor e Google, cada um na sua linha (separados do QR da mesa). */
export function linhasAvaliacoesPublicas(c: RelatorioCasa): string[] {
  const L: string[] = [];
  const t = c.tripadvisor;
  if (t && t.novas > 0) {
    const notas = Object.keys(t.porNota).map(Number);
    const detalhe =
      notas.length === 1
        ? t.novas === 1 ? `${notas[0]}★` : `todas ${notas[0]}★`
        : [5, 4, 3, 2, 1].filter((n) => t.porNota[n]).map((n) => `${t.porNota[n]}× ${n}★`).join(', ');
    L.push(`🦉 TripAdvisor: +${t.novas} ${t.novas === 1 ? 'nova' : 'novas'} (${detalhe}) · nota geral ${nota1(t.nota)} (${t.total})`);
  }
  const g = c.google;
  if (g && (g.total > 0 || g.totalGeral > 0)) {
    L.push(
      `🔎 Google: ${g.total ? `${g.total} ${g.total === 1 ? 'avaliação' : 'avaliações'} no dia, média ${nota1(g.media)}${g.baixas.length ? ` — ${g.baixas.length} com nota baixa` : ''}` : 'nenhuma avaliação no dia'} · nota geral ${nota1(g.notaGeral)} (${g.totalGeral})`,
    );
  }
  return L;
}

/** Frase da validade de um documento ("venceu há 3 dias", "vence em 7 dias"). */
export function fraseDocVencendo(d: DocVencendo): string {
  const [a, m, dd] = d.validade.split('-');
  const data = `${dd}/${m}/${a}`;
  if (d.dias < 0) return `VENCEU em ${data} (há ${-d.dias} ${-d.dias === 1 ? 'dia' : 'dias'})`;
  if (d.dias === 0) return `vence HOJE (${data})`;
  return `vence em ${d.dias} ${d.dias === 1 ? 'dia' : 'dias'} (${data})`;
}

/** Documentos vencidos/vencendo pro texto do WhatsApp (vazio = nenhum). */
function linhasDocumentos(c: RelatorioCasa): string[] {
  const lista = c.documentosVencendo ?? [];
  if (!lista.length) return [];
  const L = [`📄 Documentos (${lista.length}) — vencido ou vencendo em até 30 dias:`];
  for (const d of lista) {
    L.push(`• ${d.dias < 0 ? '🔴' : d.dias <= 7 ? '🟠' : '🟡'} ${d.titulo} — ${fraseDocVencendo(d)}`);
    if (d.link) L.push(`  Renovar: ${d.link}`);
  }
  if (lista.some((d) => !d.link)) L.push(`Renovar: https://app.prainhabar.com/empresa/documentos?${new URLSearchParams({ filialId: c.filialId }).toString()}`);
  return L;
}

/** Próximos eventos pro texto do WhatsApp (vazio = nenhum). */
function linhasProximosEventos(c: RelatorioCasa): string[] {
  const lista = (c.proximosEventos ?? []).filter((e) => e.status !== 'cancelado');
  if (!lista.length) return [];
  const MAX = 12;
  const L = [`🗓️ Eventos nos próximos ${DIAS_PROXIMOS_EVENTOS} dias (${lista.length}):`];
  for (const e of lista.slice(0, MAX)) L.push(`• ${fraseEvento(e)}`);
  if (lista.length > MAX) L.push(`• e mais ${lista.length - MAX}`);
  L.push(`Calendário: https://app.prainhabar.com/dashboard?${new URLSearchParams({ filialId: c.filialId }).toString()}`);
  return L;
}

function ddmm(ymd: string): string {
  const [, m, d] = ymd.split('-');
  return `${d}/${m}`;
}

function nome1(n: string): string {
  const p = n.trim().split(/\s+/)[0] ?? n;
  return p.charAt(0) + p.slice(1).toLowerCase();
}

/** Pendências da escala pro texto do WhatsApp (vazio = nenhuma). */
function linhasEscala(c: RelatorioCasa): string[] {
  const p = c.pendenciasEscala;
  const R: string[] = [];
  const r = c.escalaRefeita;
  if (r && escalaMudou(r)) {
    R.push('🔄 Escala refeita:');
    for (const s of r.saidas)
      R.push(`• ${nome1(s.nome)} saiu${s.desligamento ? ` em ${ddmm(s.desligamento)}` : ''}: tirado(a) de ${s.dias.length} ${s.dias.length === 1 ? 'dia' : 'dias'} de trabalho`);
    for (const v of r.voltas) R.push(`• ${nome1(v.nome)} voltou: ${v.dias} ${v.dias === 1 ? 'dia devolvido' : 'dias devolvidos'}`);
    for (const n of r.entradas) R.push(`• ${nome1(n.nome)} entrou: escalado(a) de ${ddmm(n.de)} a ${ddmm(n.ate)} pela folga fixa`);
  }
  if (!p || !totalPendencias(p)) return R;
  const L = [...R, `📅 Escala (${totalPendencias(p)} ${totalPendencias(p) === 1 ? "pendência" : "pendências"}):`];
  // Furos agrupados por quem saiu.
  const porPessoa = new Map<string, typeof p.furos>();
  for (const f of p.furos) {
    const lista = porPessoa.get(f.funcionarioId) ?? [];
    lista.push(f);
    porPessoa.set(f.funcionarioId, lista);
  }
  for (const lista of porPessoa.values()) {
    const f0 = lista[0];
    const dias = lista
      .map((f) => {
        const quem = f.candidatos.slice(0, 2).map((x) => nome1(x.nome));
        return `${ddmm(f.dia)} (${quem.length ? `pode cobrir: ${quem.join(', ')}` : 'ninguém livre → vai faltar'})`;
      })
      .slice(0, 6);
    L.push(
      `• 🚨 ${nome1(f0.nome)}${f0.cargo ? ` (${f0.cargo})` : ''} saiu${f0.desligamento ? ` em ${ddmm(f0.desligamento)}` : ''} — dias sem ninguém no lugar: ${dias.join('; ')}${lista.length > 6 ? ` e mais ${lista.length - 6}` : ''}`,
    );
  }
  const MAX = 10;
  for (const e of p.entradas.slice(0, MAX)) {
    const semFolgaFixa = r?.semFolga?.some((s) => s.funcionarioId === e.funcionarioId);
    const falta = [
      !e.motivo && 'por quê',
      !e.horaEntrada && 'horário',
      e.mesSemEscala && (semFolgaFixa ? 'escala (sem folga fixa: marcar a folga na grade)' : 'escala'),
    ].filter(Boolean);
    L.push(`• 🆕 ${nome1(e.nome)}${e.cargo ? ` (${e.cargo})` : ''} entrou ${ddmm(e.admissao)} — falta: ${falta.join(', ')}`);
  }
  if (p.entradas.length > MAX) L.push(`• e mais ${p.entradas.length - MAX} pessoas novas`);
  L.push(`Resolver: https://app.prainhabar.com/rh/escala-mensal?${new URLSearchParams({ filialId: c.filialId }).toString()}`);
  return L;
}

/** Quem tem hora de banco vencida (mais de 6 meses) ou em alerta (mais de 4) — mesma conta da tela /rh/banco-horas. */
async function bancoHorasPrazoDaCasa(filialId: string): Promise<BancoHorasPrazo[]> {
  const { linhas } = await montarBancoHoras(filialId, hojeBr());
  return linhas
    .filter((l) => l.jornadaTipo === 'fixa' && ((l.prazo?.vencidoMin ?? 0) > 0 || (l.prazo?.aVencerMin ?? 0) > 0))
    .map((l) => ({
      nome: l.nome,
      vencidoMin: l.prazo?.vencidoMin ?? 0,
      aVencerMin: l.prazo?.aVencerMin ?? 0,
      venceEm: l.prazo?.venceEm ?? null,
    }))
    .sort((a, b) => b.vencidoMin - a.vencidoMin || b.aVencerMin - a.aVencerMin);
}

/** Banco de horas vencido ou em alerta, pro texto do WhatsApp (vazio = ninguém). */
function linhasBancoHoras(c: RelatorioCasa): string[] {
  const lista = c.bancoHorasPrazo ?? [];
  if (!lista.length) return [];
  const MAX = 15;
  const vencidos = lista.filter((p) => p.vencidoMin > 0);
  const L: string[] = [];
  if (vencidos.length) {
    L.push(`⏳ Banco de horas com mais de 6 meses (${vencidos.length}) — passou do limite, dar a folga ou pagar como extra:`);
    for (const p of vencidos.slice(0, MAX)) {
      L.push(`• ${p.nome} — ${fmtHoras(p.vencidoMin)}${p.aVencerMin > 0 ? ` (e mais ${fmtHoras(p.aVencerMin)} com mais de 4 meses)` : ''}`);
    }
    if (vencidos.length > MAX) L.push(`• e mais ${vencidos.length - MAX}`);
  }
  const perto = lista.filter((p) => p.vencidoMin === 0);
  if (perto.length) {
    L.push(`⏳ Alerta: banco de horas com mais de 4 meses (${perto.length}) — o limite é 6, marcar a folga antes:`);
    for (const p of perto.slice(0, MAX)) {
      const [, mm, dd] = (p.venceEm ?? '').split('-');
      L.push(`• ${p.nome} — ${fmtHoras(p.aVencerMin)}${dd ? ` (vence a partir de ${dd}/${mm})` : ''}`);
    }
    if (perto.length > MAX) L.push(`• e mais ${perto.length - MAX}`);
  }
  L.push(`Ver: https://app.prainhabar.com/rh/banco-horas?${new URLSearchParams({ filialId: c.filialId }).toString()}`);
  return L;
}

/** Contrato de experiência vencendo, pro texto do WhatsApp (vazio = ninguém). */
function linhasExperiencia(c: RelatorioCasa): string[] {
  const lista = c.experienciaVencendo ?? [];
  if (!lista.length) return [];
  const MAX = 15;
  const L = [`📝 Contrato de experiência vencendo (${lista.length}) — decidir antes da data:`];
  for (const p of lista.slice(0, MAX)) {
    const quando = p.faltam === 0 ? 'vence HOJE' : p.faltam === 1 ? 'vence amanhã' : `vence em ${p.faltam} dias`;
    const decisao =
      p.etapa === 'primeiro'
        ? `renovar${p.prorrogaAte ? ` até ${ddmm(p.prorrogaAte)}` : ''} ou encerrar`
        : 'efetivar ou encerrar (passou da data, vira prazo indeterminado)';
    L.push(
      `• ${p.nome} — ${ddmm(p.vence)} (${quando}, ${p.diasContrato} dias; entrou ${ddmm(p.admissao)}): ${decisao}${
        p.doContrato ? '' : ' — prazo padrão 45 + 45, conferir no contrato'
      }`,
    );
  }
  if (lista.length > MAX) L.push(`• e mais ${lista.length - MAX}`);
  return L;
}

/** Folga de feriado trabalhado perto do prazo de 60 dias, pro texto do WhatsApp (vazio = ninguém). */
function linhasFeriado(c: RelatorioCasa): string[] {
  const lista = c.feriadoFolgaVencendo ?? [];
  if (!lista.length) return [];
  const MAX = 15;
  const L = [`🎌 Folga de feriado trabalhado (${lista.length}) — marcar a folga antes do prazo, senão a folha paga em dobro:`];
  for (const p of lista.slice(0, MAX)) {
    const quando =
      p.diasRestantes < 0
        ? 'venceu: vai pra folha em dobro'
        : p.diasRestantes === 0
          ? 'prazo HOJE'
          : p.diasRestantes === 1
            ? 'prazo amanhã'
            : `faltam ${p.diasRestantes} dias`;
    L.push(`• ${p.nome} — feriado ${ddmm(p.feriado)} (${p.feriadoNome}), prazo ${ddmm(p.prazo)}: ${quando}`);
  }
  if (lista.length > MAX) L.push(`• e mais ${lista.length - MAX}`);
  L.push(`Marcar: https://app.prainhabar.com/rh/feriados?${new URLSearchParams({ filialId: c.filialId }).toString()}`);
  return L;
}

/** Pontos incompletos da casa pro texto do WhatsApp (vazio = nenhum). */
function linhasPontoAberto(c: RelatorioCasa): string[] {
  const lista = c.pontoEmAberto ?? [];
  if (!lista.length) return [];
  const MAX = 15;
  const L = [`🕘 Ponto em aberto (${lista.length}) — sem saída, sem entrada ou sem intervalo, falta corrigir:`];
  for (const p of lista.slice(0, MAX)) {
    const [, mm, dd] = p.dia.split('-');
    L.push(`• ${p.nome} — ${dd}/${mm}: ${p.falta.join('; ')}`);
  }
  if (lista.length > MAX) L.push(`• e mais ${lista.length - MAX}`);
  const maisAntigo = lista.reduce((m, p) => (p.dia < m ? p.dia : m), lista[0].dia);
  L.push(`Corrigir: https://app.prainhabar.com/rh/ponto?${new URLSearchParams({ filialId: c.filialId, inicio: maisAntigo }).toString()}`);
  return L;
}

/** Registrados que saíram depois das 22h, pro texto do WhatsApp (vazio = ninguém). */
function linhasSaidaDepoisDas22(c: RelatorioCasa): string[] {
  const lista = c.saidasDepoisDas22 ?? [];
  if (!lista.length) return [];
  const MAX = 15;
  const total = lista.reduce((s, x) => s + x.minutos, 0);
  const hm = (m: number) => (m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}` : `${m} min`);
  const L = [`🌙 Saíram depois das 22h (${lista.length}, ${hm(total)} somados) — escala é até 22h, depois disso paga adicional noturno:`];
  for (const x of lista.slice(0, MAX)) L.push(`• ${x.nome} — saiu ${x.saida} (+${hm(x.minutos)})`);
  if (lista.length > MAX) L.push(`• e mais ${lista.length - MAX}`);
  return L;
}

/** Vendas da Cielo sem pagamento no sistema, pro texto do WhatsApp (vazio = nenhuma). */
function linhasCartoesForaDoSistema(c: RelatorioCasa): string[] {
  const lista = c.cartoesForaDoSistema ?? [];
  if (!lista.length) return [];
  const MAX = 15;
  const total = lista.reduce((s, x) => s + x.valor, 0);
  const L = [`💳 Cartões que passaram na maquininha e não estão no sistema (${lista.length}, ${reais(total)}) — últimos ${DIAS_CARTAO_FORA} dias:`];
  for (const x of lista.slice(0, MAX)) {
    const [, mm, dd] = x.dia.split('-');
    const tipo = (x.bandeira && x.forma && x.bandeira === x.forma ? [x.forma] : [x.bandeira, x.forma]).filter(Boolean).join(' ');
    L.push(`• ${dd}/${mm}${x.hora ? ` ${x.hora}` : ''} — ${reais(x.valor)}${tipo ? ` ${tipo}` : ''}${x.nsu ? ` (NSU ${x.nsu})` : ''}`);
  }
  if (lista.length > MAX) L.push(`• e mais ${lista.length - MAX}`);
  const maisAntigo = lista.reduce((m, x) => (x.dia < m ? x.dia : m), lista[0].dia);
  L.push(`Ver: https://app.prainhabar.com/conciliacao/operadora?${new URLSearchParams({ filialId: c.filialId, dataInicio: maisAntigo, dataFim: lista[0].dia }).toString()}`);
  return L;
}

/** Gaveta, saídas de dinheiro e maquininhas sem fechar, pro texto do WhatsApp. */
function linhasCaixa(c: RelatorioCasa): string[] {
  const cx = c.caixa;
  if (!cx) return [];
  if (!cx.ok) return ['💵 Caixa: a loja não respondeu na hora do relatório — gaveta e saídas ficam na tela.'];
  const L: string[] = [];
  // Gaveta do dia: a que abriu ou a que fechou nele. A esquecida aberta vai em Atenção.
  for (const g of cx.gavetas.filter((x) => x.doDia || !x.aberta)) {
    let fim: string;
    if (g.aberta) {
      fim = g.esperado != null ? `ainda aberta, deve ter ${reais(g.esperado)}` : 'ainda aberta';
    } else if (g.contado == null) {
      fim = 'fechou sem contagem';
    } else if (g.diferenca == null || Math.abs(g.diferenca) < 0.01) {
      fim = `fechou com ${reais(g.contado)} — bateu`;
    } else {
      fim = `fechou com ${reais(g.contado)} — ${reais(Math.abs(g.diferenca))} ${g.diferenca < 0 ? 'a menos' : 'a mais'} que o esperado`;
    }
    const conta =
      `fundo ${reais(g.fundo)} + dinheiro ${reais(g.dinheiro)}` +
      (g.entradas ? ` + entradas ${reais(g.entradas)}` : '') +
      (g.saidas ? ` − saídas ${reais(g.saidas)}` : '');
    L.push(`💵 Gaveta de ${g.quem}${g.doDia ? '' : ` (aberta em ${g.abertoEm.slice(0, 5)})`}: ${conta} · ${fim}`);
    const p = g.passagem;
    if (g.doDia && p) {
      L.push(
        Math.abs(p.diferenca) < FOLGA_PASSAGEM
          ? `   ↪ abriu com o mesmo saldo do caixa anterior (${p.de}, ${reais(p.saldo)})`
          : `   ⚠️ abriu com ${reais(Math.abs(p.diferenca))} ${p.diferenca < 0 ? 'a menos' : 'a mais'} que o caixa anterior (${p.de} fechou ${p.fechouEm} com ${reais(p.saldo)})`,
      );
    }
  }
  const linha = (x: MovGaveta) =>
    `• ${x.hora} ${reais(x.valor)} — ${x.levou ? `${x.levou}: ` : ''}${x.motivo}${x.lancou ? ` (lançou ${x.lancou})` : ''}`;
  if (cx.saidas.length) {
    const quem = cx.porPessoa.map((p) => `${p.nome} ${reais(p.valor)}`).join(', ');
    L.push(`💸 Saídas de dinheiro: ${reais(cx.totalSaidas)} em ${cx.saidas.length} — ${quem}`);
    for (const x of cx.saidas.slice(0, 12)) L.push(linha(x));
    if (cx.saidas.length > 12) L.push(`• e mais ${cx.saidas.length - 12} na tela`);
  } else if (cx.gavetas.length) {
    L.push('💸 Nenhuma saída de dinheiro da gaveta.');
  }
  if (cx.entradas.length) {
    L.push(`➕ Entradas na gaveta: ${reais(cx.totalEntradas)} em ${cx.entradas.length}`);
    for (const x of cx.entradas.slice(0, 5)) L.push(linha(x));
  }
  const maq = cx.maquininhas ?? [];
  if (maq.length) {
    const sozinhas = maq.filter((m) => m.fecharia).length;
    const travadas = maq.filter((m) => m.travada).length;
    const esperando = maq.length - sozinhas - travadas;
    const partes = [
      sozinhas ? `${sozinhas} ${sozinhas === 1 ? 'fecha sozinha' : 'fecham sozinhas'} na madrugada` : '',
      esperando ? `${esperando} esperando o extrato da Cielo` : '',
      travadas ? `${travadas} ${travadas === 1 ? 'travada' : 'travadas'}` : '',
    ].filter(Boolean);
    L.push(`🔓 ${pl(maq.length, 'maquininha aberta', 'maquininhas abertas')} agora: ${partes.join(', ')}`);
  }
  return L;
}

/** Quanto tem agora no Cofre, com o Elison e com a Marta (se ela tirou). */
function linhasPortadores(c: RelatorioCasa): string[] {
  const ps = portadoresDoRelatorio(c);
  if (!ps.length) return [];
  const total = ps.reduce((s, p) => s + p.saldo, 0);
  const lista = ps.map((p) => `${p.nome} ${reais(p.saldo)}`).join(' · ');
  return [`🏦 Dinheiro guardado agora: ${lista}${ps.length > 1 ? ` — total ${reais(total)}` : ''}`];
}

function textoCasa(c: RelatorioCasa): string {
  const L: string[] = [];
  L.push(`*${c.nome}*`);
  if (!c.movimento.contas) {
    L.push(c.equipe.total ? `Sem contas no dia (${c.equipe.total} pessoas bateram ponto).` : 'Sem movimento no dia.');
    // Casa sem conta no dia também pode ter gaveta aberta, saída de dinheiro ou maquininha parada.
    const cx = c.caixa;
    if (cx?.ok && (cx.gavetas.length || cx.saidas.length || cx.entradas.length || cx.maquininhas?.length)) {
      L.push(...linhasCaixa(c));
      const doCaixa = atencaoDoCaixa(cx);
      if (doCaixa.length) {
        L.push('⚠️ Atenção:');
        for (const a of doCaixa) L.push(`• ${a}`);
      }
    }
    L.push(...linhasPortadores(c));
    L.push(...linhasCartoesForaDoSistema(c));
    L.push(...linhasPontoAberto(c));
    L.push(...linhasBancoHoras(c));
    L.push(...linhasExperiencia(c));
    L.push(...linhasFeriado(c));
    L.push(...linhasSaidaDepoisDas22(c));
    L.push(...linhasEscala(c));
    L.push(...linhasDocumentos(c));
    L.push(...linhasProximosEventos(c));
    return L.join('\n');
  }
  const m = c.movimento;
  const comp = c.semanaPassada.total > 0 ? ` (semana passada: ${reais(c.semanaPassada.total, false)})` : '';
  const tk = ticketsDeEvento(c);
  L.push(
    tk > 0
      ? `💰 ${reais(faturamentoDoDia(c))} (contas ${reais(m.total)} + evento ${reais(tk)}) · ${pl(m.contas, 'conta', 'contas')} · ticket ${reais(m.ticket)}${comp}`
      : `💰 ${reais(m.total)} · ${pl(m.contas, 'conta', 'contas')} · ticket ${reais(m.ticket)}${comp}`,
  );
  L.push(
    `🧾 Sem os 10%: ${reais(faturamentoSemServico(c))} · serviço ${reais(m.servico)}` +
      (m.semServico ? ` · ${fraseSemServico(m.semServico)}` : ''),
  );
  for (const e of c.eventos ?? []) {
    const sit = e.status === 'RECEBIDO' ? 'já recebido' : `a receber${e.pagador ? ` de ${e.pagador}` : ''}${e.status === 'ABERTO' ? ', ainda contando' : ''}`;
    L.push(
      `🎟️ Evento ${e.nome}: ${pl(e.pratos, 'prato', 'pratos')} × ${reais(e.valorTicket)} = ${reais(e.emTickets)} em tickets (${sit}) — por fora do PDV, já somado no faturamento acima.`,
    );
  }
  const pers = c.periodos
    .map(
      (p) =>
        `${p.nome} ${pl(p.contas, 'conta', 'contas')} ${reais(p.total, false)}` +
        (p.pico >= 5 ? ` (pico ${p.pico} mesas às ${p.picoHora})` : ''),
    )
    .join(' · ');
  if (pers) L.push(`🕐 ${pers}`);
  if (c.equipe.total) {
    const eq = c.equipe.funcoes.map((f) => equipeEmTexto(f.chave, f.pessoas.length)).join(', ');
    L.push(`👥 No ponto (${c.equipe.total}): ${eq}`);
  }
  const k = c.cancelamentos;
  if (k.itens) {
    L.push(
      `❌ ${pl(k.itens, 'item cancelado', 'itens cancelados')} (${reais(k.valor)})` +
        (k.demora.itens ? ` — ${k.demora.itens} por demora (${reais(k.demora.valor)})` : ''),
    );
  }
  if (c.kds.cobertura >= 0.5) {
    const tempos = c.pracas
      .filter((p) => p.medianaMin != null)
      .map((p) => `${p.nome} ${Math.round(p.medianaMin ?? 0)} min (${p.acimaDaMeta} acima de ${p.metaMin})`)
      .join(' · ');
    if (tempos) L.push(`⏱ Preparo: ${tempos}`);
  }
  if (c.avaliacoes.total) {
    L.push(
      `⭐ QR da mesa: ${c.avaliacoes.total} ${c.avaliacoes.total === 1 ? 'avaliação' : 'avaliações'}, média ${(c.avaliacoes.media ?? 0).toFixed(1).replace('.', ',')}` +
        (c.avaliacoes.baixas.length ? ` — ${c.avaliacoes.baixas.length} com nota baixa` : ''),
    );
  }
  L.push(...linhasAvaliacoesPublicas(c));
  if (c.reservas.total) {
    L.push(
      `📅 ${pl(c.reservas.total, 'reserva', 'reservas')}: ${pl(c.reservas.sentadas, 'veio', 'vieram')}, ${pl(c.reservas.noShow, 'faltou', 'faltaram')}`,
    );
  }
  L.push(...linhasCaixa(c));
  L.push(...linhasPortadores(c));
  L.push(...linhasCartoesForaDoSistema(c));
  L.push(...linhasPontoAberto(c));
  L.push(...linhasBancoHoras(c));
  L.push(...linhasExperiencia(c));
  L.push(...linhasFeriado(c));
  L.push(...linhasSaidaDepoisDas22(c));
  L.push(...linhasEscala(c));
  L.push(...linhasDocumentos(c));
  L.push(...linhasProximosEventos(c));
  if (c.atencao.length) {
    L.push('⚠️ Atenção:');
    for (const a of c.atencao) L.push(`• ${a}`);
  }
  return L.join('\n');
}

/** Mensagens prontas pro WhatsApp (cada uma abaixo do limite de 4096 caracteres). */
export function textoRelatorio(casas: RelatorioCasa[], dia: string, link: string): string[] {
  const total = casas.reduce((s, c) => s + faturamentoDoDia(c), 0);
  const contas = casas.reduce((s, c) => s + c.movimento.contas, 0);
  const cabecalho = `📊 *Relatório de ${rotuloDia(dia)}*\n${pl(casas.length, 'casa', 'casas')} · ${reais(total)} em ${pl(contas, 'conta', 'contas')}`;
  const blocos = [cabecalho, ...casas.map(textoCasa), `Completo: ${link}`];
  const mensagens: string[] = [];
  let atual = '';
  for (const b of blocos) {
    const bloco = b.length > 3800 ? `${b.slice(0, 3790)}…` : b;
    if (atual && atual.length + bloco.length + 2 > 3800) {
      mensagens.push(atual);
      atual = '';
    }
    atual = atual ? `${atual}\n\n${bloco}` : bloco;
  }
  if (atual) mensagens.push(atual);
  return mensagens;
}
