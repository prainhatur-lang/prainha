// Soma do rodapé de Contas a pagar — as linhas que o filtro listou.
//
// Conta que está num borderô (paga pela lotérica) não é saída de dinheiro: a
// saída é a conta do intermediário (origem BORDERO). Na lista geral as duas
// aparecem, então a individual fica fora da soma, e o rodapé mostra quanto
// ficou de fora — senão o total não bate com as linhas.
//
// Quando o filtro é por pessoa, categoria ou origem, a conta da lotérica não
// está na lista: aí não há o que contar em dobro e a individual TEM que somar.
// Caso Paulo Henrique, 01/12/2026: 27 contas, R$ 8.664,05 nas linhas, e o
// rodapé dizia R$ 4.914,05 e "em aberto R$ 0,00" com conta vermelha na lista.

export type ContaResumo = {
  id: string;
  valor: string | number;
  valorPago: string | number | null;
  dataPagamento: string | null;
  borderoId: string | null;
};

export type ResumoContas = {
  /** Contas que entram na soma (pagas + abertas). */
  qtd: number;
  total: number;
  pagas: number;
  pago: number;
  abertas: number;
  aberto: number;
  /** Tudo que já saiu, com pagamento parcial. */
  pagoTudo: number;
  /** Listadas mas fora da soma: a saída é a conta da lotérica. */
  noBordero: number;
  noBorderoValor: number;
};

/** `filtroPorConta`: a lista foi filtrada por nome, categoria ou origem (e não
 *  só por data/status). `contaDoBordero`: borderô → conta do intermediário. */
export function resumirContas(
  contas: ContaResumo[],
  opts: { filtroPorConta: boolean; contaDoBordero: Map<string, string | null> },
): ResumoContas {
  const listadas = new Set(contas.map((c) => c.id));
  const acc: ResumoContas = {
    qtd: 0,
    total: 0,
    pagas: 0,
    pago: 0,
    abertas: 0,
    aberto: 0,
    pagoTudo: 0,
    noBordero: 0,
    noBorderoValor: 0,
  };
  for (const c of contas) {
    const valor = Number(c.valor);
    const pago = Number(c.valorPago ?? 0);
    if (c.borderoId) {
      const daLoterica = opts.contaDoBordero.get(c.borderoId);
      const jaSomada = !opts.filtroPorConta || (!!daLoterica && listadas.has(daLoterica));
      if (jaSomada) {
        acc.noBordero += 1;
        acc.noBorderoValor += valor;
        continue;
      }
    }
    acc.qtd += 1;
    acc.total += valor;
    acc.pagoTudo += pago;
    if (c.dataPagamento) {
      acc.pagas += 1;
      acc.pago += pago;
    } else {
      acc.abertas += 1;
      acc.aberto += Math.max(0, valor - pago);
    }
  }
  return acc;
}
