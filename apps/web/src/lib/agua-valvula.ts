// Água do Prainha Bar — COMANDO das duas válvulas do barrilete (dono 29/11/2026:
// "temos que controlar, já que nosso sistema que vai gerir").
//
// REGRA DO DONO, travada aqui: nunca V1 e V2 fechadas juntas. Abrir é sempre
// permitido; FECHAR uma só passa se, numa leitura feita NA HORA, a outra está
// no ar e aberta. Quem conduz a troca (abrir a de destino, esperar o giro e só
// então fechar a outra) é o servidor da loja, por /api/loja/agua/valvula.
//
// "Aberta" aqui = válvula ligada (switch_1 true) no controlador. É o último
// comando: o aparelho não informa se a válvula girou até o fim.
// Os aparelhos são fixos: nada de fora escolhe em que aparelho mexer, e bomba
// não passa por aqui.

import { ligarDesligar } from '@/lib/tuya';
import { lerTuyaDaAgua, type AguaTuyaValvula } from '@/lib/agua-tuya';

export type NumeroValvula = 1 | 2;

const APARELHO: Record<NumeroValvula, string> = {
  1: 'eb72ec1e67cce8539crw4r', // Válvula 01 = V1 (térrea)
  2: 'eb2cd9b1b129bb3363vajo', // Válvula 02 = V2 (irrigação)
};
const CODIGO = 'switch_1';
const NOME: Record<NumeroValvula, string> = { 1: 'V1 (térrea)', 2: 'V2 (irrigação)' };

export interface ResultadoValvula {
  ok: boolean;
  erro?: string;
  /** Fechar recusado porque a outra válvula não está confirmada aberta. */
  outraNaoConfirmada?: boolean;
  /** A conta Tuya não deixa comandar mais aparelhos: insistir não resolve. */
  cota?: boolean;
  valvulas: AguaTuyaValvula[];
  lidoEm: string;
}

const espera = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function comPrazo<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error('a Tuya não respondeu a tempo')), ms)),
  ]);
}

/** Leitura feita agora, direto da Tuya (sem reaproveitar a anterior). */
async function ler(): Promise<{ valvulas: AguaTuyaValvula[]; lidoEm: string }> {
  const t = await lerTuyaDaAgua({
    bombas: [],
    valvulas: [
      { id: 1, device: APARELHO[1] },
      { id: 2, device: APARELHO[2] },
    ],
  });
  return { valvulas: t.valvulas, lidoEm: t.lidoEm };
}

const da = (vs: AguaTuyaValvula[], n: NumeroValvula) => vs.find((v) => v.id === n);
const noAr = (v: AguaTuyaValvula | undefined) => !!v && !v.erro && v.online === true;
const abertaConfirmada = (v: AguaTuyaValvula | undefined) => noAr(v) && v!.comando === true;

/** Põe o estado novo no retrato guardado, pra leitura reaproveitada não regredir. */
async function guardar(valvulas: AguaTuyaValvula[]) {
  try {
    const { db } = await import('@concilia/db');
    const { sql } = await import('drizzle-orm');
    await db.execute(sql`
      update agua_placa set tuya = jsonb_set(tuya, '{valvulas}', ${JSON.stringify(valvulas)}::jsonb)
      where id = 1 and tuya is not null`);
  } catch (e) {
    console.error('[agua] retrato das válvulas não gravou', e instanceof Error ? e.message : e);
  }
}

/**
 * O que a loja precisa pra falar com as duas válvulas direto pela rede dela
 * (a conta Tuya recusa o comando pela nuvem): MAC, se é Wi-Fi e a chave local.
 * Só leitura. A chave é segredo: sai só pra loja, por rota assinada, e não é
 * registrada em log nem gravada no banco da nuvem.
 */
export async function redeDasValvulas() {
  const { getAparelhosRede } = await import('@/lib/tuya');
  const r = await getAparelhosRede([APARELHO[1], APARELHO[2]]);
  return ([1, 2] as NumeroValvula[]).map((n) => {
    const a = r.find((x) => x.id === APARELHO[n]);
    return { valvula: n, device: APARELHO[n], mac: a?.mac ?? null, sub: a?.sub ?? null, categoria: a?.categoria ?? null, produto: a?.produto ?? null, chave: a?.chave ?? null, erro: a ? a.erro : 'sem resposta' };
  });
}

/** Disjuntores inteligentes dos poços e da bomba 4 (os mesmos da leitura). */
const DISJUNTOR_BOMBA: Record<number, string> = {
  1: 'eb225bebd89dd2ed60l82v',
  2: 'eb5b4a2dc8c9a67fd0w41e',
  3: 'ebe65483866748b7c946nj',
  4: 'eb49a8fc87e4374778qswp',
};

/**
 * O que a loja precisa pra LER os disjuntores das bombas direto pela rede dela
 * (dono 05/12/2026, primeiro passo do rodízio dos poços): MAC e chave local.
 * Só leitura na Tuya; nada aqui comanda disjuntor. A chave é segredo: sai só
 * pra loja, por rota assinada, e não é registrada em log nem gravada na nuvem.
 */
export async function redeDasBombas() {
  const { getAparelhosRede } = await import('@/lib/tuya');
  const ids = Object.values(DISJUNTOR_BOMBA);
  const r = await getAparelhosRede(ids);
  return Object.entries(DISJUNTOR_BOMBA).map(([n, device]) => {
    const a = r.find((x) => x.id === device);
    return { bomba: Number(n), device, mac: a?.mac ?? null, sub: a?.sub ?? null, categoria: a?.categoria ?? null, produto: a?.produto ?? null, chave: a?.chave ?? null, erro: a ? a.erro : 'sem resposta' };
  });
}

export async function lerValvulas(): Promise<ResultadoValvula> {
  const l = await ler();
  const ok = l.valvulas.length === 2 && l.valvulas.every((v) => !v.erro);
  if (ok) await guardar(l.valvulas);
  return { ok, erro: ok ? undefined : 'a Tuya não informou as duas válvulas', ...l };
}

export async function comandarValvula(acao: 'abrir' | 'fechar', n: NumeroValvula): Promise<ResultadoValvula> {
  const outra: NumeroValvula = n === 1 ? 2 : 1;
  let l = await ler();
  if (!noAr(da(l.valvulas, n))) {
    return { ok: false, erro: `a válvula ${NOME[n]} está fora do ar`, ...l };
  }
  // a trava: fechar só com a outra comprovadamente no ar e aberta, agora
  if (acao === 'fechar' && !abertaConfirmada(da(l.valvulas, outra))) {
    return {
      ok: false,
      outraNaoConfirmada: true,
      erro: `não fechou a ${NOME[n]}: a ${NOME[outra]} não está confirmada aberta`,
      ...l,
    };
  }
  const querAberta = acao === 'abrir';
  try {
    await comPrazo(ligarDesligar(APARELHO[n], CODIGO, querAberta), 9000);
  } catch (e) {
    const erro = e instanceof Error ? e.message : String(e);
    // 60001001: limite de aparelhos comandáveis do plano da Tuya (29/11/2026)
    if (erro.includes('60001001')) {
      return { ok: false, cota: true, erro: 'limite de aparelhos da conta Tuya atingido', ...l };
    }
    return { ok: false, erro: erro.slice(0, 160), ...l };
  }
  // confere o que o aparelho passou a informar
  const ate = Date.now() + 8000;
  let confirmou = false;
  do {
    await espera(1500);
    l = await ler();
    const v = da(l.valvulas, n);
    confirmou = noAr(v) && v!.comando === querAberta;
  } while (!confirmou && Date.now() < ate);
  if (l.valvulas.every((v) => !v.erro)) await guardar(l.valvulas);
  return confirmou
    ? { ok: true, ...l }
    : { ok: false, erro: `a válvula ${NOME[n]} não confirmou que ${querAberta ? 'abriu' : 'fechou'}`, ...l };
}
