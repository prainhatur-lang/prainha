// Banco de horas de uma pessoa até o dia da saída, pro TRCT (só leitura).
// O saldo é o mesmo da tela /rh/banco-horas (montarBancoHoras), contado até o
// afastamento. Quem não tem banco (sem jornada fixa/escala, intermitente) volta
// null e a tela do TRCT fica igual.

import { hojeBr } from '@/lib/datas';
import { somarDias } from '@/lib/rh/dia-operacional';
import { montarBancoHoras } from '@/lib/rh/banco-horas-linhas';
import { historicoVinculo, regimeEm } from '@/lib/rh/historico-vinculo';
import type { BancoTrct } from '@/lib/rh/trct-banco-conta';

export async function bancoDoTrct(funcionarioId: string, filialId: string, afastamento: string): Promise<BancoTrct | null> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(afastamento)) return null;
  const hojeReal = hojeBr();
  // O banco conta até a véspera de `hoje`: com o dia seguinte ao da saída, o
  // dia da saída entra. Saída no futuro conta até onde já há ponto.
  const depois = somarDias(afastamento, 1);
  const hoje = depois < hojeReal ? depois : hojeReal;
  const [bh, vinculos] = await Promise.all([
    montarBancoHoras(filialId, hoje, afastamento.slice(0, 7), { funcionarioId }),
    historicoVinculo([funcionarioId], hojeReal),
  ]);
  const linha = bh.linhas.find((l) => l.id === funcionarioId);
  if (!linha || linha.jornadaTipo !== 'fixa') return null;
  // Regime no dia da saída, pelo histórico: intermitente recebe pelas horas.
  const v = vinculos.get(funcionarioId);
  if (!v || regimeEm(v, afastamento) !== 'clt_mensal') return null;
  return {
    ate: somarDias(hoje, -1),
    // Saldo negativo do Stelanto não conferido não trava a falta (dono 09/12/2026).
    saldoMin: linha.saldoMin - (linha.stelantoPendenteMin ?? 0),
    inicialMin: linha.inicialMin,
    stelantoPendenteMin: linha.stelantoPendenteMin ?? 0,
    acertosMin: linha.acertosMin,
    contaDesde: linha.contaDesde ?? null,
    jornadaNome: linha.jornadaNome ?? null,
    incompletos: linha.incompletos,
    semIntervaloDias: linha.semIntervaloDias ?? 0,
    semBatida: linha.mes?.semBatidaLista ?? [],
    doze36: linha.tipoPessoa === '12x36',
  };
}
