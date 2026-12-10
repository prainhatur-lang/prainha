#!/usr/bin/env bash
# Mostra o estado do servidor: versão no ar, deploy, crons e domínios.
set -uo pipefail
BASE="${PRAINHA_BASE:-/home/prainha/app}"
porta="$(cat "$BASE/porta-ativa" 2>/dev/null || true)"
echo "Versão no ar:  $(cat "$BASE/sha-ativo" 2>/dev/null || echo '(nenhuma)')  porta ${porta:-?}"
[[ -s "$BASE/sha-falhou" ]] && echo "ÚLTIMO DEPLOY FALHOU: $(cat "$BASE/sha-falhou")  (veja $BASE/logs/deploy.log)"
[[ -e "$BASE/pausado" ]] && echo "Deploy automático PAUSADO (apague $BASE/pausado pra voltar)"
if [[ -n "$porta" ]]; then
  echo "App responde:  HTTP $(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "http://127.0.0.1:$porta/login" || echo erro)"
fi
echo "Domínios:"; grep -vE '^\s*(#|$)' "$BASE/dominios.txt" 2>/dev/null | sed 's/^/  - /'
bash "$BASE/bin/crons.sh" status
echo "Últimos deploys:"; grep -E ' (NO AR|FALHOU) ' "$BASE/logs/deploy.log" 2>/dev/null | tail -n 5 | sed 's/^/  /'
echo "Disco: $(df -h /home | awk 'NR==2{print $4" livres de "$2}')   Memória: $(free -h | awk '/^Mem/{print $7" livres de "$2}')"
