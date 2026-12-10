#!/usr/bin/env node
// Gera o crontab do servidor Oracle a partir do vercel.json (fonte única das
// tarefas agendadas: o mesmo arquivo que a Vercel lê). Os horários do
// vercel.json são UTC, e o servidor roda em UTC (instalar-servidor.sh garante),
// então a expressão vai igual.
//
// uso: node gerar-crontab.mjs <caminho/vercel.json> <caminho/chamar-cron.sh>
import { readFileSync } from 'node:fs';

const [, , arquivo, chamar] = process.argv;
if (!arquivo || !chamar) {
  console.error('uso: gerar-crontab.mjs <vercel.json> <chamar-cron.sh>');
  process.exit(2);
}
const { crons = [] } = JSON.parse(readFileSync(arquivo, 'utf8'));
const linhas = [
  '# Gerado por deploy/oracle/gerar-crontab.mjs a partir do vercel.json. NÃO editar à mão:',
  '# o deploy regrava. Horários em UTC (igual à Vercel).',
  'SHELL=/bin/bash',
  'MAILTO=""',
  '',
];
for (const { path, schedule } of crons) {
  const campos = String(schedule).trim().split(/\s+/);
  if (campos.length !== 5 || !campos.every((c) => /^[0-9*/,-]+$/.test(c))) {
    throw new Error(`Agenda que o cron do Linux não entende: "${schedule}" (${path})`);
  }
  if (!/^\/api\/[A-Za-z0-9_\-/?=&.]+$/.test(path)) {
    throw new Error(`Caminho de cron inesperado: ${path}`);
  }
  // % é quebra de linha no crontab; aspas simples seguram ? & =.
  linhas.push(`${campos.join(' ')} ${chamar} '${path.replace(/%/g, '\\%')}'`);
}
if (!crons.length) throw new Error('vercel.json sem crons');
process.stdout.write(linhas.join('\n') + '\n');
