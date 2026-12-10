#!/usr/bin/env bash
# Deploy do app (apps/web) no servidor Oracle. Roda como o usuário "prainha".
#
#   deploy.sh --auto     chamado a cada minuto pelo timer: publica o main se mudou
#   deploy.sh            publica o main agora (mesmo que a última tentativa tenha falhado)
#   deploy.sh <commit>   publica um commit específico (voltar versão)
#
# Como a Vercel fazia, sem derrubar nada:
#   1. baixa o commit e compila numa pasta nova (a versão no ar segue atendendo);
#   2. sobe a versão nova na OUTRA porta (3000/3001) e espera responder;
#   3. aponta o Caddy pra porta nova;
#   4. manda a versão antiga terminar o que estava fazendo e sair (até 5min30).
# Se compilar ou subir der erro, a versão no ar não é tocada.
#
# Pausar o deploy automático: criar o arquivo /home/prainha/app/pausado
set -Eeuo pipefail

BASE="${PRAINHA_BASE:-/home/prainha/app}"
SUDO="${PRAINHA_SUDO-sudo}"
REPO="$BASE/repo.git"
RELEASES="$BASE/releases"
ENVF="$BASE/env"
BIN="$BASE/bin"
LOG="$BASE/logs/deploy.log"
PORTAS=(3000 3001)
MANTER=3   # versões antigas guardadas pra voltar rápido

modo="${1:-}"
mkdir -p "$BASE/logs" "$RELEASES"

exec 9>"$BASE/deploy.lock"
if ! flock -n 9; then
  [[ "$modo" == --auto ]] && exit 0
  echo "Já existe um deploy rodando (veja $LOG)."; exit 1
fi

log() { echo "$(date -u +%FT%TZ) $*" | tee -a "$LOG"; }

if [[ ! -s "$ENVF" ]]; then
  [[ "$modo" == --auto ]] && exit 0
  echo "Falta o arquivo de variáveis $ENVF (veja o README)."; exit 1
fi

ativo_sha="$(cat "$BASE/sha-ativo" 2>/dev/null || true)"
falhou_sha="$(cat "$BASE/sha-falhou" 2>/dev/null || true)"

if [[ "$modo" == --auto ]]; then
  [[ -e "$BASE/pausado" ]] && exit 0
  [[ -d "$REPO" ]] || exit 0
  remoto="$(git --git-dir="$REPO" ls-remote origin refs/heads/main | cut -f1)"
  [[ -n "$remoto" ]] || exit 0
  [[ "$remoto" == "$ativo_sha" || "$remoto" == "$falhou_sha" ]] && exit 0
fi

git --git-dir="$REPO" fetch --quiet origin '+refs/heads/main:refs/heads/main'
alvo="main"; [[ -n "$modo" && "$modo" != --auto ]] && alvo="$modo"
sha="$(git --git-dir="$REPO" rev-parse --verify "$alvo^{commit}")"
dir="$RELEASES/$sha"

falhar() {
  log "FALHOU $sha: $*  (a versão no ar não mudou)"
  echo "$sha" > "$BASE/sha-falhou"
  exit 1
}

log "INICIO $sha"

# 1. compila numa pasta nova
if [[ ! -e "$dir/.pronto" ]]; then
  rm -rf "$dir"
  mkdir -p "$dir"
  git --git-dir="$REPO" archive "$sha" | tar -x -C "$dir"
  # as variáveis de produção: o Next lê este arquivo ao compilar e ao rodar
  ln -sfn "$ENVF" "$dir/apps/web/.env.production.local"
  (
    cd "$dir"
    pnpm install --frozen-lockfile
    pnpm --filter '@concilia/web...' build
  ) >> "$LOG" 2>&1 || { rm -rf "$dir"; falhar "erro ao compilar (detalhe em $LOG)"; }
  touch "$dir/.pronto"
fi

# 2. sobe na outra porta
ativa="$(cat "$BASE/porta-ativa" 2>/dev/null || true)"
nova="${PORTAS[0]}"; [[ "$ativa" == "${PORTAS[0]}" ]] && nova="${PORTAS[1]}"
ln -sfn "$dir" "$BASE/slot-$nova"
$SUDO systemctl restart "prainha-web@$nova.service"

ok=""
for _ in $(seq 1 90); do
  codigo="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$nova/login" || true)"
  if [[ "$codigo" =~ ^[23] ]]; then ok=1; break; fi
  sleep 1
done
if [[ -z "$ok" ]]; then
  $SUDO systemctl stop "prainha-web@$nova.service" || true
  falhar "a versão nova não respondeu na porta $nova (journalctl -u prainha-web@$nova)"
fi

# 3. aponta o Caddy pra versão nova
novos_scripts="$dir/deploy/oracle"
[[ -d "$novos_scripts" ]] || novos_scripts="$BIN"
PRAINHA_BASE="$BASE" bash "$novos_scripts/gerar-caddy.sh" "$nova"
caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile >> "$LOG" 2>&1 \
  || { $SUDO systemctl stop "prainha-web@$nova.service" || true; falhar "o Caddy recusou a configuração"; }

echo "$nova" > "$BASE/porta-ativa"
echo "$sha" > "$BASE/sha-ativo"
rm -f "$BASE/sha-falhou"
$SUDO systemctl enable "prainha-web@$nova.service" >/dev/null 2>&1 || true

# 4. a antiga termina o que estava fazendo e sai
if [[ -n "$ativa" && "$ativa" != "$nova" ]]; then
  $SUDO systemctl disable "prainha-web@$ativa.service" >/dev/null 2>&1 || true
  $SUDO systemctl stop --no-block "prainha-web@$ativa.service" || true
fi

# os próprios scripts de deploy acompanham o repositório (cópia + mv: quem
# está rodando segue com o arquivo antigo até terminar)
if [[ -d "$dir/deploy/oracle" ]]; then
  mkdir -p "$BIN"
  for f in "$dir"/deploy/oracle/*.sh "$dir"/deploy/oracle/*.mjs; do
    cp "$f" "$BIN/.novo.$$" && chmod 755 "$BIN/.novo.$$" && mv "$BIN/.novo.$$" "$BIN/$(basename "$f")"
  done
fi

# o vercel.json pode ter ganhado ou perdido tarefa
PRAINHA_BASE="$BASE" bash "$BIN/crons.sh" reinstalar || log "AVISO não consegui regravar o crontab"

# limpeza: guarda as versões em uso + as $MANTER mais recentes
em_uso="$(for p in "${PORTAS[@]}"; do readlink -f "$BASE/slot-$p" 2>/dev/null || true; done)"
n=0
for d in $(ls -1dt "$RELEASES"/*/ 2>/dev/null); do
  d="${d%/}"
  if grep -qxF "$d" <<<"$em_uso"; then continue; fi
  n=$((n + 1))
  [[ $n -gt $MANTER ]] && rm -rf "$d"
done

log "NO AR $sha na porta $nova"
