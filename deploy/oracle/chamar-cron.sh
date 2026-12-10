#!/usr/bin/env bash
# Dispara uma tarefa agendada do app, do jeito que a Vercel dispara: GET no
# caminho, com "Authorization: Bearer <CRON_SECRET>", pelo domínio principal
# (passando pelo Caddy local, pra rota enxergar o mesmo endereço de produção).
# Chamado pelo crontab que o gerar-crontab.mjs monta.
set -uo pipefail
BASE="${PRAINHA_BASE:-/home/prainha/app}"
caminho="$1"

dominio="$(grep -vE '^\s*(#|$)' "$BASE/dominios.txt" | head -n1 | tr -d '[:space:]')"
segredo="$(grep -E '^CRON_SECRET=' "$BASE/env" | tail -n1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'\$//")"
if [[ -z "$dominio" || -z "$segredo" ]]; then
  echo "$(date -u +%FT%TZ) $caminho ERRO sem dominio ou CRON_SECRET" >> "$BASE/logs/cron.log"
  exit 1
fi

inicio=$(date +%s)
# 900 s de espera: a Vercel cortava em 300 s; aqui a rota termina o que começou.
codigo="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 900 \
  --resolve "$dominio:443:127.0.0.1" \
  -H "Authorization: Bearer $segredo" -H 'User-Agent: vercel-cron/1.0' \
  "https://$dominio$caminho" 2>>"$BASE/logs/cron.log")"
echo "$(date -u +%FT%TZ) $caminho $codigo $(( $(date +%s) - inicio ))s" >> "$BASE/logs/cron.log"
[[ "$codigo" =~ ^2 ]]
