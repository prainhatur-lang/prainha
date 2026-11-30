// Histórico de vínculo antes de conta trabalhista (skill .claude/skills/conta-trabalhista).
// SÓ LEITURA. Rodar de apps/web:
//   ../../packages/db/node_modules/.bin/tsx --env-file=../../.env scripts/historico-vinculo.ts <bar|tabuara|mar|todas> [inicio] [fim] [nome]
// Sem período: o ano corrente. Com nome: só quem tem esse trecho no nome.

import { hojeBr } from '../src/lib/datas';
import { historicoVinculoDaCasa, mudancasNoPeriodo, resumoRegime } from '../src/lib/rh/historico-vinculo';

const CASAS: Record<string, { nome: string; id: string }> = {
  bar: { nome: 'Prainha Bar', id: '7c5c66ce-cceb-4e89-9c6d-d0785255c4f9' },
  tabuara: { nome: 'Tabuará', id: 'fde37b95-7c7e-4b41-a618-2aba1fbc0de7' },
  mar: { nome: 'Prainha Mar', id: 'e899dae2-38bf-4f3f-9149-7effd059fab8' },
};
const br = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;

async function main() {
  const [qual = 'todas', iniArg, fimArg, ...resto] = process.argv.slice(2);
  const hoje = hojeBr();
  const ini = iniArg ?? `${hoje.slice(0, 4)}-01-01`;
  const fim = fimArg ?? `${hoje.slice(0, 4)}-12-31`;
  const filtro = resto.join(' ').toLowerCase();
  const casas = qual === 'todas' ? Object.values(CASAS) : CASAS[qual] ? [CASAS[qual]!] : null;
  if (!casas) throw new Error('casa: bar | tabuara | mar | todas');

  for (const casa of casas) {
    const todos = (await historicoVinculoDaCasa(casa.id, hoje, ini)).filter((h) => (filtro ? h.nome.toLowerCase().includes(filtro) : !!h.regimeHoje)); // sem regime = fora da folha
    const comMudanca = todos.filter((h) => mudancasNoPeriodo(h, ini, fim).length > 0 || h.alertas.length > 0);
    console.log(`\n=== ${casa.nome} — ${br(ini)} a ${br(fim)} — ${todos.length} pessoas, ${comMudanca.length} com mudança ou alerta ===`);
    for (const h of filtro ? todos : comMudanca) {
      console.log(`\n${h.nome} — ${resumoRegime(h)}`);
      for (const e of mudancasNoPeriodo(h, ini, fim)) console.log(`   ${br(e.data)}  ${e.texto}`);
      for (const a of h.alertas) console.log(`   ⚠ ${a}`);
    }
    const semNada = todos.length - comMudanca.length;
    if (!filtro && semNada > 0) console.log(`\n(${semNada} sem mudança no período: mesmo regime o tempo todo)`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
