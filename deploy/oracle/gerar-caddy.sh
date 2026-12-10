#!/usr/bin/env bash
# Monta a configuração do Caddy (HTTPS + proxy pro app) a partir da lista de
# domínios e da porta em que a versão no ar está rodando.
#
# uso: gerar-caddy.sh <porta>   (escreve em /etc/caddy/prainha/site.caddy)
set -euo pipefail
BASE="${PRAINHA_BASE:-/home/prainha/app}"
DESTINO="${PRAINHA_CADDY_DIR:-/etc/caddy/prainha}/site.caddy"
porta="$1"

mapfile -t dominios < <(grep -vE '^\s*(#|$)' "$BASE/dominios.txt" | tr -d ' \t\r')
[[ ${#dominios[@]} -gt 0 ]] || { echo "dominios.txt vazio"; exit 1; }
for d in "${dominios[@]}"; do
  [[ "$d" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] || { echo "Domínio inválido em dominios.txt: $d"; exit 1; }
done
lista="$(IFS=,; echo "${dominios[*]}" | sed 's/,/, /g')"

tmp="$(mktemp "$DESTINO.XXXXXX")"
cat > "$tmp" <<CADDY
# Gerado por deploy/oracle/gerar-caddy.sh. NÃO editar à mão: o deploy regrava.
# Domínios: $BASE/dominios.txt
$lista {
	encode zstd gzip
	reverse_proxy 127.0.0.1:$porta {
		# na troca de versão o app novo já está de pé; isto cobre um reinício avulso
		lb_try_duration 20s
		lb_try_interval 250ms
		header_up X-Real-IP {remote_host}
		# O Next NÃO pode receber "X-Forwarded-Proto: https": com ele, as
		# reescritas do proxy.ts (tabuara.com.br, reservas, delivery...) viram
		# chamada HTTPS pra ele mesmo e a página dá erro 500. O app assume
		# https pelo domínio (@/lib/origem-pedido).
		header_up -X-Forwarded-Proto
	}
}
CADDY
chmod 644 "$tmp"
mv "$tmp" "$DESTINO"
