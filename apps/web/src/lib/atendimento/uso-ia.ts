// Medição do gasto de IA do atendimento (dono, 02/12/2026: "a Nina está
// consumindo muita IA"). Cada resposta gerada soma os tokens de todas as
// rodadas no modelo e grava UMA linha em atendimento_ia_uso. É só medição:
// nunca atrasa, nunca derruba a resposta — falhou a gravação, segue a vida.
import { db, schema } from '@concilia/db';

export interface UsoIa {
  chamadas: number;
  /** Entrada total, já contando o que veio do cache. */
  entrada: number;
  /** Parte da entrada que o provedor cobrou com desconto (cache). */
  cache: number;
  saida: number;
}

export function novoUsoIa(): UsoIa {
  return { chamadas: 0, entrada: 0, cache: 0, saida: 0 };
}

/** OpenAI: prompt_tokens já inclui os cacheados. Devolve a própria resposta
 *  pra encaixar na chamada sem mudar o fluxo. */
export function somarUsoOpenAI<
  T extends {
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: number } | null;
    } | null;
  },
>(uso: UsoIa, resp: T): T {
  uso.chamadas += 1;
  uso.entrada += resp.usage?.prompt_tokens ?? 0;
  uso.cache += resp.usage?.prompt_tokens_details?.cached_tokens ?? 0;
  uso.saida += resp.usage?.completion_tokens ?? 0;
  return resp;
}

/** Anthropic: input_tokens NÃO inclui cache — soma leitura e escrita de cache
 *  pra entrada ficar comparável com a da OpenAI. */
export function somarUsoClaude(
  uso: UsoIa,
  usage:
    | {
        input_tokens?: number | null;
        output_tokens?: number | null;
        cache_read_input_tokens?: number | null;
        cache_creation_input_tokens?: number | null;
      }
    | null
    | undefined,
): void {
  uso.chamadas += 1;
  const lido = usage?.cache_read_input_tokens ?? 0;
  uso.entrada += (usage?.input_tokens ?? 0) + lido + (usage?.cache_creation_input_tokens ?? 0);
  uso.cache += lido;
  uso.saida += usage?.output_tokens ?? 0;
}

/** Grava sem esperar. Nada chamou o modelo (erro antes da 1ª rodada) = não grava. */
export function registrarUsoIa(p: { filialId: string | null; origem: 'nina' | 'fornecedor' | 'supervisor'; modelo: string; uso: UsoIa }): void {
  if (p.uso.chamadas === 0) return;
  void db
    .insert(schema.atendimentoIaUso)
    .values({
      filialId: p.filialId,
      origem: p.origem,
      modelo: p.modelo.slice(0, 60),
      chamadas: p.uso.chamadas,
      tokensEntrada: p.uso.entrada,
      tokensCache: p.uso.cache,
      tokensSaida: p.uso.saida,
    })
    .then(
      () => undefined,
      (e: unknown) => console.error('[nina] uso de IA não gravado:', e instanceof Error ? e.message : e),
    );
}
