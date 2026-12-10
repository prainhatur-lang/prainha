#!/usr/bin/env bash
# Liga, desliga ou mostra as tarefas agendadas do app neste servidor.
#
#   crons.sh status     mostra se estão ligadas e as últimas execuções
#   crons.sh ligar      instala o crontab (a partir do vercel.json da versão no ar)
#   crons.sh desligar   remove o crontab
#
# ATENÇÃO: só ligar DEPOIS de desligar os crons na Vercel. Com os dois ligados,
# cada tarefa roda em dobro (lembrete de reserva e resumo no WhatsApp saem 2x).
set -euo pipefail
BASE="${PRAINHA_BASE:-/home/prainha/app}"
BIN="$BASE/bin"

instalar() {
  local porta; porta="$(cat "$BASE/porta-ativa")"
  node "$BIN/gerar-crontab.mjs" "$BASE/slot-$porta/apps/web/vercel.json" "$BIN/chamar-cron.sh" | crontab -
}

case "${1:-status}" in
  ligar)
    [[ -s "$BASE/porta-ativa" ]] || { echo "Ainda não há versão no ar. Rode o deploy primeiro."; exit 1; }
    instalar
    touch "$BASE/crons-ligados"
    echo "Crons LIGADOS: $(crontab -l | grep -c '/api/') tarefas."
    ;;
  desligar)
    rm -f "$BASE/crons-ligados"
    crontab -r 2>/dev/null || true
    echo "Crons DESLIGADOS."
    ;;
  reinstalar) # usado pelo deploy: o vercel.json pode ter mudado
    if [[ -e "$BASE/crons-ligados" ]]; then instalar; fi
    ;;
  status)
    if [[ -e "$BASE/crons-ligados" ]]; then
      echo "Crons LIGADOS: $(crontab -l 2>/dev/null | grep -c '/api/') tarefas."
    else
      echo "Crons DESLIGADOS."
    fi
    echo "Últimas execuções:"; tail -n 15 "$BASE/logs/cron.log" 2>/dev/null || echo "  (nenhuma)"
    ;;
  *) echo "uso: crons.sh status|ligar|desligar"; exit 2 ;;
esac
