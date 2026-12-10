#!/usr/bin/env bash
# Prepara um servidor Ubuntu (Oracle Cloud, ARM) pra rodar o app do Prainha.
# Roda como root e pode ser repetido quantas vezes precisar (não desfaz nada).
#
# 1ª vez: cole este arquivo no campo "Cloud-init script" ao criar a máquina na
#         Oracle (ela roda sozinha no primeiro boot), ou rode: sudo bash instalar-servidor.sh
# Depois: sudo prainha-instalar [dominio-de-teste]
#
# O passo a passo completo está em deploy/oracle/README.md.
set -Eeuo pipefail
export DEBIAN_FRONTEND=noninteractive

REPO_SSH="git@github.com:prainhatur-lang/prainha.git"
USUARIO=prainha
BASE=/home/$USUARIO/app
NODE_MAJOR=22
PNPM_VERSAO=10.33.0

[[ $EUID -eq 0 ]] || { echo "Rode com sudo."; exit 1; }
dominio_teste="${1:-}"

passo() { echo; echo "==> $*"; }

# guarda uma cópia de si mesmo pra poder repetir depois
install -m 755 "$0" /usr/local/sbin/prainha-instalar 2>/dev/null || true

passo "Relógio em UTC (igual à Vercel; o app trata o fuso de Brasília por conta própria)"
timedatectl set-timezone UTC

passo "Pacotes do sistema"
apt-get update -y
apt-get install -y curl ca-certificates git gnupg cron logrotate iptables-persistent netfilter-persistent

passo "Node $NODE_MAJOR e pnpm $PNPM_VERSAO"
if ! command -v node >/dev/null || [[ "$(node -v)" != v$NODE_MAJOR.* ]]; then
  curl -fsSL "https://deb.nodesource.com/setup_$NODE_MAJOR.x" | bash -
  apt-get install -y nodejs
fi
[[ "$(pnpm -v 2>/dev/null || true)" == "$PNPM_VERSAO" ]] || npm install -g "pnpm@$PNPM_VERSAO"

passo "Caddy (HTTPS automático)"
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -y
  apt-get install -y caddy
fi

passo "Usuário e pastas"
id "$USUARIO" >/dev/null 2>&1 || useradd -m -s /bin/bash "$USUARIO"
install -d -o "$USUARIO" -g "$USUARIO" "$BASE" "$BASE/bin" "$BASE/logs" "$BASE/releases"
install -d -o "$USUARIO" -g "$USUARIO" -m 755 /etc/caddy/prainha
if [[ ! -e "$BASE/dominios.txt" ]]; then
  cat > "$BASE/dominios.txt" <<'TXT'
# Domínios que este servidor atende, um por linha. O PRIMEIRO é o principal
# (é por ele que as tarefas agendadas chamam o app).
# Só coloque aqui domínio cujo DNS JÁ aponta pra este servidor: o certificado
# HTTPS de cada um é pedido na hora.
# Depois de mudar: sudo -iu prainha app/bin/aplicar-dominios.sh
TXT
  chown "$USUARIO:$USUARIO" "$BASE/dominios.txt"
fi
if [[ -n "$dominio_teste" ]] && ! grep -qxF "$dominio_teste" "$BASE/dominios.txt"; then
  echo "$dominio_teste" >> "$BASE/dominios.txt"
fi

passo "Firewall do Ubuntu da Oracle: abre 80 e 443"
for porta in 80 443; do
  if ! iptables -C INPUT -p tcp --dport "$porta" -j ACCEPT 2>/dev/null; then
    # antes da regra que rejeita o resto (se existir); senão no fim
    linha="$(iptables -L INPUT --line-numbers -n | awk '$2=="REJECT"{print $1; exit}')"
    if [[ -n "$linha" ]]; then iptables -I INPUT "$linha" -p tcp --dport "$porta" -j ACCEPT
    else iptables -A INPUT -p tcp --dport "$porta" -j ACCEPT; fi
  fi
done
netfilter-persistent save >/dev/null

passo "Serviços (systemd)"
cat > /etc/systemd/system/prainha-web@.service <<'UNIT'
# App Next.js do Prainha. A instância é a porta: prainha-web@3000 e
# prainha-web@3001 se revezam a cada deploy (a nova sobe, o Caddy troca, a
# antiga termina o que estava fazendo e sai).
[Unit]
Description=Prainha web (Next.js) na porta %i
After=network-online.target
Wants=network-online.target

[Service]
User=prainha
Group=prainha
WorkingDirectory=/home/prainha/app/slot-%i/apps/web
Environment=NODE_ENV=production
# A Vercel roda em UTC e o app conta com isso (o fuso BRT é tratado em @/lib/datas).
Environment=TZ=UTC
ExecStart=/usr/bin/node node_modules/next/dist/bin/next start -H 127.0.0.1 -p %i
Restart=always
RestartSec=2
# Ao parar, o Next termina os pedidos em andamento antes de sair. As rotas mais
# longas declaram 300 s; damos 330 s antes de forçar.
KillSignal=SIGTERM
TimeoutStopSec=330
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/systemd/system/prainha-deploy.service <<'UNIT'
[Unit]
Description=Prainha: publica o main se houver commit novo
After=network-online.target

[Service]
Type=oneshot
User=prainha
Group=prainha
Environment=HOME=/home/prainha
ExecStart=/home/prainha/app/bin/deploy.sh --auto
TimeoutStartSec=1800
UNIT
cat > /etc/systemd/system/prainha-deploy.timer <<'UNIT'
[Unit]
Description=Prainha: confere o GitHub a cada minuto

[Timer]
OnBootSec=1min
OnUnitInactiveSec=1min
AccuracySec=5s

[Install]
WantedBy=timers.target
UNIT

# o usuário prainha só pode mexer nos dois serviços do app, e mais nada
S=/usr/bin/systemctl
{
  for p in 3000 3001; do
    u="prainha-web@$p.service"
    echo "$USUARIO ALL=(root) NOPASSWD: $S restart $u, $S stop $u, $S stop --no-block $u, $S enable $u, $S disable $u, $S status $u"
  done
} > /etc/sudoers.d/prainha-web.novo
visudo -cf /etc/sudoers.d/prainha-web.novo >/dev/null
chmod 440 /etc/sudoers.d/prainha-web.novo
mv /etc/sudoers.d/prainha-web.novo /etc/sudoers.d/prainha-web

cat > /etc/logrotate.d/prainha <<'ROT'
/home/prainha/app/logs/*.log {
	su prainha prainha
	weekly
	rotate 8
	compress
	missingok
	notifempty
	copytruncate
}
ROT

passo "Caddy"
[[ -e /etc/caddy/prainha/site.caddy ]] || {
  printf ':80 {\n\trespond "Prainha: servidor pronto, aguardando o primeiro deploy." 503\n}\n' > /etc/caddy/prainha/site.caddy
  chown "$USUARIO:$USUARIO" /etc/caddy/prainha/site.caddy
}
echo 'import /etc/caddy/prainha/site.caddy' > /etc/caddy/Caddyfile
systemctl daemon-reload
systemctl enable --now caddy >/dev/null
systemctl reload caddy || systemctl restart caddy

passo "Chave de leitura do repositório (deploy key)"
SSH_DIR=/home/$USUARIO/.ssh
install -d -o "$USUARIO" -g "$USUARIO" -m 700 "$SSH_DIR"
[[ -e "$SSH_DIR/github_deploy" ]] || sudo -u "$USUARIO" ssh-keygen -q -t ed25519 -N '' -C "prainha-oracle-deploy" -f "$SSH_DIR/github_deploy"
cat > "$SSH_DIR/config" <<'CFG'
Host github.com
	User git
	IdentityFile ~/.ssh/github_deploy
	IdentitiesOnly yes
CFG
# chave pública oficial do GitHub (https://docs.github.com/pt/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints)
echo 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' > "$SSH_DIR/known_hosts"
chown "$USUARIO:$USUARIO" "$SSH_DIR/config" "$SSH_DIR/known_hosts"
chmod 600 "$SSH_DIR/config"

if ! sudo -u "$USUARIO" git ls-remote "$REPO_SSH" refs/heads/main >/dev/null 2>&1; then
  cat <<MSG

======================================================================
 FALTA 1 PASSO NO GITHUB: autorizar este servidor a LER o repositório.

 1. Abra: https://github.com/prainhatur-lang/prainha/settings/keys/new
 2. Title: Servidor Oracle
 3. Key: cole a linha abaixo, inteira
 4. NÃO marque "Allow write access". Clique em "Add key".

$(cat "$SSH_DIR/github_deploy.pub")

 Depois rode de novo:  sudo prainha-instalar ${dominio_teste:-SEU-DOMINIO-DE-TESTE}
======================================================================
MSG
  exit 0
fi

passo "Repositório e scripts de deploy"
[[ -d "$BASE/repo.git" ]] || sudo -u "$USUARIO" git clone --quiet --bare --single-branch --branch main "$REPO_SSH" "$BASE/repo.git"
sudo -u "$USUARIO" git --git-dir="$BASE/repo.git" fetch --quiet origin '+refs/heads/main:refs/heads/main'
for f in $(sudo -u "$USUARIO" git --git-dir="$BASE/repo.git" ls-tree --name-only main deploy/oracle/ | grep -E '\.(sh|mjs)$'); do
  sudo -u "$USUARIO" git --git-dir="$BASE/repo.git" show "main:$f" > "$BASE/bin/$(basename "$f")"
  chown "$USUARIO:$USUARIO" "$BASE/bin/$(basename "$f")"
  chmod 755 "$BASE/bin/$(basename "$f")"
done
systemctl enable --now prainha-deploy.timer >/dev/null

cat <<MSG

======================================================================
 Servidor pronto. O que falta (detalhe em deploy/oracle/README.md):

 1. Variáveis de produção:   sudo -iu prainha app/bin/puxar-env.sh
 2. Primeiro deploy:         sudo -iu prainha app/bin/deploy.sh
    (leva uns minutos; depois disso cada push no main publica sozinho)
 3. Conferir:                sudo -iu prainha app/bin/situacao.sh

 Domínios hoje em $BASE/dominios.txt:
$(grep -vE '^\s*(#|$)' "$BASE/dominios.txt" | sed 's/^/   - /' || true)
======================================================================
MSG
