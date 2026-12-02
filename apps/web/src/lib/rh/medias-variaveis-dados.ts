// Variáveis de cada mês (hora extra, adicional noturno, hora noturna reduzida e
// reflexos no DSR) pra média do 13º, das férias + 1/3 e do aviso prévio.
//
// Dono 02/12/2026: "as verbas rescisórias têm que calcular todas, como manda a
// lei. Então, incluir em todo o sistema todas as verbas de acordo com a lei."
// O que é pago com habitualidade integra 13º (Lei 4.090), férias (CLT art. 142
// §§5º e 6º) e aviso indenizado (art. 487 §5º) — Súmulas 60 e 347 do TST.
//
// De onde vem o valor de cada mês:
//   1. contracheque do mês (folha_contador), quando a pessoa tem linha naquele
//      mês com alguma dessas rubricas: é o que foi pago de fato;
//   2. senão, o ponto: horas noturnas do mês × o salário de HOJE (Súmula 347:
//      média das horas, valor da hora na data da conta), com a hora reduzida
//      (52min30) e o reflexo no DSR (dias não úteis ÷ dias úteis). Vale também
//      pros meses em que a nossa folha não pagava noturno ao CLT — a lei devia.
//   Mês em que a pessoa era intermitente e não tem contracheque fica em zero
//   (o intermitente recebe 13º e férias junto de cada pagamento).
// O mês da saída NÃO sai daqui: vem da tela do termo (noturno do mês + hora
// extra do banco + reflexo), porque é lá que o dono confere e ajusta.

import { db, schema } from '@concilia/db';
import { and, gte, inArray, lte } from 'drizzle-orm';
import { fatorDsr } from './folha-mensal';
import { horasDoMesPorCpf } from './folha-mensal-dados';
import { historicoVinculo, regimeEm } from './historico-vinculo';
import { proximosFeriados } from '@/lib/reservas/feriados';

export interface VariavelMes {
  comp: string; // AAAA-MM
  valor: number;
  fonte: 'contracheque' | 'ponto';
  /** Como chegou no valor (pra tela mostrar). */
  detalhe: string;
}

/** Rubricas do contracheque que são variável habitual (entram na média). */
export const RUBRICAS_VARIAVEIS = new Set(['25', '26', '150', '205', '219', '241', '250', '854']);

const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;
const pad = (n: number) => String(n).padStart(2, '0');

function compsEntre(de: string, ate: string): string[] {
  const saida: string[] = [];
  let [a, m] = de.split('-').map(Number);
  for (let i = 0; i < 60; i++) {
    const c = `${a}-${pad(m)}`;
    if (c > ate) break;
    saida.push(c);
    m += 1;
    if (m > 12) {
      m = 1;
      a += 1;
    }
  }
  return saida;
}

/** Noturno de um mês pelo ponto, no salário informado (mesma conta da folha mensal). */
export function noturnoDoMes(salario: number, noturnoMin: number, comp: string, feriados: string[]): number {
  if (!(salario > 0) || !(noturnoMin > 0)) return 0;
  const hora = r2(salario / 220);
  const hn = noturnoMin / 60;
  const adic = r2(r2(hn) * hora * 0.2);
  const vFicta = r2(hn * (60 / 52.5 - 1) * r2(hora * 1.2 * 1.5));
  const fator = fatorDsr(comp, feriados, null);
  return r2(adic + vFicta + r2(vFicta * fator) + r2(adic * fator));
}

interface PessoaVariaveis {
  id: string;
  cpf: string | null;
  salario: number;
  admissao: string | null;
}

/**
 * Variáveis dos meses ANTERIORES ao mês de `ate` (até 36 meses pra trás, desde
 * a admissão), de várias pessoas de uma vez (uma leitura só do ponto, dos
 * contracheques e do histórico). `ate` = dia da saída (rescisão) ou hoje (13º).
 * `incluirMesDeAte` traz também o próprio mês de `ate`; `desde` (AAAA-MM)
 * encurta o começo (13º: janeiro do ano).
 */
export async function variaveisDosMesesEmLote(
  pessoas: PessoaVariaveis[],
  ate: string,
  opts: { incluirMesDeAte?: boolean; desde?: string } = {},
): Promise<Map<string, VariavelMes[]>> {
  const saida = new Map<string, VariavelMes[]>();
  const [aa, mm] = ate.split('-').map(Number);
  let ultimo = `${aa}-${pad(mm)}`;
  if (!opts.incluirMesDeAte) ultimo = mm === 1 ? `${aa - 1}-12` : `${aa}-${pad(mm - 1)}`;
  const tot = aa * 12 + (mm - 1) - 35;
  let limite = `${Math.floor(tot / 12)}-${pad((tot % 12) + 1)}`;
  if (opts.desde && opts.desde > limite) limite = opts.desde;

  const validas = pessoas
    .filter((f): f is PessoaVariaveis & { cpf: string; admissao: string } => !!f.cpf && !!f.admissao && f.salario > 0)
    .map((f) => ({ ...f, cpfLimpo: f.cpf.replace(/\D/g, ''), primeiro: f.admissao.slice(0, 7) > limite ? f.admissao.slice(0, 7) : limite }))
    .filter((f) => f.primeiro <= ultimo);
  if (validas.length === 0) return saida;

  const primeiro = validas.reduce((m, f) => (f.primeiro < m ? f.primeiro : m), validas[0]!.primeiro);
  const ini = `${primeiro}-01`;
  const [ua, um] = ultimo.split('-').map(Number);
  const fimDia = opts.incluirMesDeAte ? ate : `${ultimo}-${pad(new Date(Date.UTC(ua, um, 0)).getUTCDate())}`;
  const anos = [...new Set(compsEntre(primeiro, ultimo).map((c) => c.slice(0, 4)))];
  const cpfs = [...new Set(validas.map((f) => f.cpf))];
  const cpfsLimpos = [...new Set(validas.map((f) => f.cpfLimpo))];

  const [linhas, horas, hist] = await Promise.all([
    db
      .select({ cpf: schema.folhaContador.cpf, comp: schema.folhaContador.competencia, rubricas: schema.folhaContador.rubricas })
      .from(schema.folhaContador)
      .where(
        and(
          inArray(schema.folhaContador.cpf, cpfsLimpos),
          gte(schema.folhaContador.competencia, primeiro),
          lte(schema.folhaContador.competencia, ultimo),
        ),
      ),
    horasDoMesPorCpf(cpfs, ini, fimDia),
    historicoVinculo(validas.map((f) => f.id), fimDia),
  ]);
  const feriados: string[] = [];
  for (const a of anos) {
    try {
      feriados.push(...(await proximosFeriados(`${a}-01-01`, 365)).map((x) => x.data));
    } catch {
      // sem a lista de feriados, o reflexo conta só os domingos
    }
  }

  const contracheque = new Map<string, number>(); // cpf|comp
  for (const l of linhas) {
    const v = (l.rubricas ?? [])
      .filter((r) => r.tipo === 'P' && RUBRICAS_VARIAVEIS.has(String(r.codigo)))
      .reduce((s, r) => s + (Number(r.valor) || 0), 0);
    const k = `${l.cpf}|${l.comp}`;
    if (v > 0) contracheque.set(k, r2((contracheque.get(k) ?? 0) + v));
  }

  for (const f of validas) {
    const noturnoMin = new Map<string, number>();
    for (const d of horas.get(f.cpf) ?? []) {
      const c = d.dia.slice(0, 7);
      noturnoMin.set(c, (noturnoMin.get(c) ?? 0) + (d.noturnoMin || 0));
    }
    const h = hist.get(f.id);
    const lista: VariavelMes[] = [];
    for (const comp of compsEntre(f.primeiro, ultimo)) {
      const pago = contracheque.get(`${f.cpfLimpo}|${comp}`) ?? 0;
      if (pago > 0) {
        lista.push({ comp, valor: pago, fonte: 'contracheque', detalhe: 'noturno, hora extra e reflexos do contracheque' });
        continue;
      }
      const min = noturnoMin.get(comp) ?? 0;
      if (!(min > 0)) continue;
      const [a, m] = comp.split('-').map(Number);
      const fimMes = `${comp}-${pad(new Date(Date.UTC(a, m, 0)).getUTCDate())}`;
      const regime = h ? regimeEm(h, fimMes) : 'clt_mensal';
      if (regime !== 'clt_mensal') continue;
      const valor = noturnoDoMes(f.salario, min, comp, feriados);
      if (valor > 0) {
        const hh = Math.floor(min / 60);
        lista.push({ comp, valor, fonte: 'ponto', detalhe: `${hh}h${pad(Math.round(min - hh * 60))} noturnas no ponto, no salário de hoje` });
      }
    }
    saida.set(f.id, lista);
  }
  return saida;
}

/** O mesmo, de uma pessoa só (tela da rescisão). */
export async function variaveisDosMeses(
  f: PessoaVariaveis,
  ate: string,
  opts: { incluirMesDeAte?: boolean; desde?: string } = {},
): Promise<VariavelMes[]> {
  return (await variaveisDosMesesEmLote([f], ate, opts)).get(f.id) ?? [];
}
