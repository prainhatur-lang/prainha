// Água do Prainha — leitura dos disjuntores inteligentes das bombas e das
// válvulas na nuvem da Tuya (dono 28/11/2026). SÓ LEITURA: este arquivo não
// importa nem chama nada que comande aparelho. A troca das válvulas (dono
// 29/11/2026) fica em lib/agua-valvula.ts, com a trava V1/V2. Ligar/desligar
// bomba continua fora, e só com o ok do dono.
//
// Os aparelhos da água NÃO entram em tuya_dispositivo de propósito: lá o
// painel do gerente tem tecla de liga/desliga, e bomba não é lâmpada.

import {
  getAparelhosComStatus,
  getDeviceStatus,
  interpretarStatus,
  type TuyaStatusItem,
} from '@/lib/tuya';

export interface AguaTuyaBomba {
  id: number;
  /** Chave do disjuntor: true = ligado (energia chega na bomba). */
  ligado: boolean | null;
  tensaoV: number | null;
  correnteA: number | null;
  potenciaW: number | null;
  /** Contador de consumo do próprio disjuntor, em kWh. */
  energiaKwh: number | null;
  temperaturaC: number | null;
  /** Código de falha que o disjuntor informa (0 = nenhuma). */
  falha: number | null;
  /** Corrente de fuga (função DR), em mA. */
  fugaMa: number | null;
  online: boolean | null;
  erro: string | null;
}

export interface AguaTuyaValvula {
  id: number;
  /**
   * O que foi mandado pra válvula (switch_1). NÃO é a posição: o controlador
   * não informa se a válvula girou até o fim.
   */
  comando: boolean | null;
  online: boolean | null;
  erro: string | null;
}

export interface AguaTuya {
  /** Quando a nuvem leu a Tuya. */
  lidoEm: string;
  bombas: AguaTuyaBomba[];
  valvulas: AguaTuyaValvula[];
  /** Falha geral (Tuya fora, sem credencial). */
  erro: string | null;
}

export interface AguaTuyaPedido {
  bombas: { id: number; device: string }[];
  valvulas: { id: number; device: string }[];
}

const numero = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * Corrente do disjuntor da bomba, em ampères de verdade (05/12/2026: a bomba 4
 * aparecia com 0,4 A e o aplicativo da Tuya mostrava 3,6 A, com 777 W em 223,7 V).
 * A leitura comum divide cur_current por 1000 (miliampère), mas este disjuntor
 * manda em centésimos de ampère (363 = 3,63 A): saía 10 vezes menor.
 * A conferência é pela física: tensão × corrente nunca é menor que a potência.
 * Se a corrente lida não sustenta a potência medida, a escala está errada e sobe
 * de 10 em 10 até sustentar. Sem potência ou tensão pra conferir, fica como veio.
 */
export function correnteDaBomba(correnteA: number | null, tensaoV: number | null, potenciaW: number | null): number | null {
  if (correnteA == null || !(correnteA > 0)) return correnteA;
  if (tensaoV == null || potenciaW == null || !(tensaoV > 50) || !(potenciaW >= 20)) return correnteA;
  let a = correnteA;
  // 0,9: folga pra arredondamento das três medidas
  for (let i = 0; i < 2 && tensaoV * a < potenciaW * 0.9; i++) a *= 10;
  return tensaoV * a < potenciaW * 0.9 ? correnteA : Math.round(a * 1000) / 1000;
}

function bomba(id: number, itens: TuyaStatusItem[], online: boolean | null): AguaTuyaBomba {
  const l = interpretarStatus(itens, 'switch');
  const get = (code: string) => itens.find((i) => i.code === code)?.value;
  return {
    id,
    ligado: l.ligado,
    tensaoV: l.tensaoV,
    correnteA: correnteDaBomba(l.correnteA, l.tensaoV, l.potenciaW),
    potenciaW: l.potenciaW,
    energiaKwh: l.energiaKwh,
    temperaturaC: numero(get('temp_value')),
    falha: numero(get('fault')),
    fugaMa: numero(get('leakage_current')),
    online,
    erro: null,
  };
}

function valvula(id: number, itens: TuyaStatusItem[], online: boolean | null): AguaTuyaValvula {
  const v = itens.find((i) => i.code === 'switch_1')?.value ?? itens.find((i) => i.code === 'switch')?.value;
  return { id, comando: typeof v === 'boolean' ? v : null, online, erro: null };
}

const BOMBA_VAZIA = { ligado: null, tensaoV: null, correnteA: null, potenciaW: null, energiaKwh: null, temperaturaC: null, falha: null, fugaMa: null };

function comPrazo<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error('a Tuya não respondeu a tempo')), ms)),
  ]);
}

/** Lê os aparelhos pedidos. Nunca lança: o que falhar volta com `erro`. */
export async function lerTuyaDaAgua(pedido: AguaTuyaPedido): Promise<AguaTuya> {
  const lidoEm = new Date().toISOString();
  const todos = [...pedido.bombas, ...pedido.valvulas].map((x) => x.device);
  const achados = new Map<string, { itens: TuyaStatusItem[]; online: boolean | null }>();
  const erros = new Map<string, string>();
  let erroGeral: string | null = null;
  try {
    // uma chamada só pros 6
    const lista = await comPrazo(getAparelhosComStatus(todos), 9000);
    for (const d of lista) {
      achados.set(d.id, { itens: d.status ?? [], online: typeof d.online === 'boolean' ? d.online : null });
    }
  } catch (e) {
    erroGeral = e instanceof Error ? e.message : String(e);
  }
  // o que a chamada em lote não trouxe, tenta um por um (sem saber se está online)
  const faltam = todos.filter((d) => !achados.has(d));
  if (faltam.length) {
    await Promise.all(
      faltam.map(async (d) => {
        try {
          achados.set(d, { itens: await comPrazo(getDeviceStatus(d), 9000), online: null });
        } catch (e) {
          erros.set(d, (e instanceof Error ? e.message : String(e)).slice(0, 200));
        }
      }),
    );
  }
  const algum = achados.size > 0;
  return {
    lidoEm,
    bombas: pedido.bombas.map((b) => {
      const a = achados.get(b.device);
      return a ? bomba(b.id, a.itens, a.online) : { id: b.id, ...BOMBA_VAZIA, online: null, erro: erros.get(b.device) ?? 'sem resposta' };
    }),
    valvulas: pedido.valvulas.map((v) => {
      const a = achados.get(v.device);
      return a ? valvula(v.id, a.itens, a.online) : { id: v.id, comando: null, online: null, erro: erros.get(v.device) ?? 'sem resposta' };
    }),
    erro: algum ? null : (erroGeral ?? 'a Tuya não respondeu').slice(0, 200),
  };
}
