#!/usr/bin/env bash
# Depois de editar /home/prainha/app/dominios.txt: regrava a configuração do
# Caddy e recarrega (o certificado HTTPS de domínio novo é pedido na hora).
set -euo pipefail
BASE="${PRAINHA_BASE:-/home/prainha/app}"
porta="$(cat "$BASE/porta-ativa" 2>/dev/null || echo 3000)"
bash "$BASE/bin/gerar-caddy.sh" "$porta"
caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
echo "Caddy atendendo:"; grep -vE '^\s*(#|$)' "$BASE/dominios.txt" | sed 's/^/  - /'
