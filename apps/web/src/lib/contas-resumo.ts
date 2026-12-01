// Soma do rodapé de Contas a pagar — TODAS as linhas do filtro, cada real uma
// vez só.
//
// Conta que está num borderô (paga pela lotérica) e a conta da lotérica são o
// mesmo dinheiro. Com as duas na lista, soma a da lotérica e a individual vai
// pra linha "no borderô" do rodapé. Sem a da lotérica na lista (filtro por
// nome, categoria, status, período curto), a individual TEM que somar: senão o
// total não bate com as linhas.
//
// Caso Paulo Henrique, 01/12/2026: 27 contas, R$ 8.664,05 nas linhas, e o
// rodapé dizia R$ 4.914,05 e "em aberto R$ 0,00" com conta vermelha na lista.

/** Quantas linhas a tela desenha de uma vez. O total não depende disto: vem
 *  sempre do filtro inteiro. Acima disso aparece o link "mostrar todas". */
export const LINHAS_NA_TELA = 3000;

export type ContaResumo = {
  id: string;
  valor: string | number;
  valorPago: string | number | null;
  dataPagamento: string | null;
  borderoId: string | null;
};

export type ResumoContas = {
  /** Todas as contas do filtro. */
  listadas: number;
  /** Contas que entram na soma (pagas + abertas). */
  qtd: number;
  total: number;
  pagas: number;
  pago: number;
  abertas: number;
  aberto: number;
  /** Tudo que já saiu, com pagamento parcial. */
  pagoTudo: number;
  /** Pago acima do valor da conta (juros, multa) e abaixo (desconto). Com os
   *  dois, fecha: total + pagoAMais - pagoAMenos = pagoTudo + aberto. */
  pagoAMaisQtd: number;
  pagoAMais: number;
  pagoAMenosQtd: number;
  pagoAMenos: number;
  /** Listadas mas já contadas na conta da lotérica. */
  noBordero: number;
  noBorderoValor: number;
};

/** `contaDoBordero`: borderô → conta do intermediário.
 *  `soSaidaDeDinheiro`: lista geral por data de PAGAMENTO — o dia em que o
 *  dinheiro saiu é o da conta da lotérica, não o do depósito pra pessoa; a
 *  individual fica fora mesmo sem a da lotérica na lista. */
export function resumirContas(
  contas: ContaResumo[],
  opts: { soSaidaDeDinheiro: boolean; contaDoBordero: Map<string, string | null> },
): ResumoContas {
  const listadas = new Set(contas.map((c) => c.id));
  const acc: ResumoContas = {
    listadas: contas.length,
    qtd: 0,
    total: 0,
    pagas: 0,
    pago: 0,
    abertas: 0,
    aberto: 0,
    pagoTudo: 0,
    pagoAMaisQtd: 0,
    pagoAMais: 0,
    pagoAMenosQtd: 0,
    pagoAMenos: 0,
    noBordero: 0,
    noBorderoValor: 0,
  };
  for (const c of contas) {
    const valor = Number(c.valor);
    const pago = Number(c.valorPago ?? 0);
    if (c.borderoId) {
      const daLoterica = opts.contaDoBordero.get(c.borderoId);
      if (opts.soSaidaDeDinheiro || (!!daLoterica && listadas.has(daLoterica))) {
        acc.noBordero += 1;
        acc.noBorderoValor += valor;
        continue;
      }
    }
    acc.qtd += 1;
    acc.total += valor;
    acc.pagoTudo += pago;
    const dif = pago - valor;
    if (dif > 0.004) {
      acc.pagoAMaisQtd += 1;
      acc.pagoAMais += dif;
    } else if (c.dataPagamento && dif < -0.004) {
      acc.pagoAMenosQtd += 1;
      acc.pagoAMenos -= dif;
    }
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
