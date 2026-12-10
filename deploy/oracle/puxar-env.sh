#!/usr/bin/env bash
# Traz as variáveis de PRODUÇÃO da Vercel direto pra este servidor, sem passar
# por e-mail, chat ou pelo seu computador. Roda como o usuário prainha.
# Vai pedir login na Vercel (mostra um link e um código pra abrir no navegador).
set -euo pipefail
BASE="${PRAINHA_BASE:-/home/prainha/app}"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
cd "$tmp"

npx --yes vercel@latest login
echo; echo "Escolha o time e o projeto do Prainha (prainha-web) nas perguntas abaixo."
npx --yes vercel@latest link
npx --yes vercel@latest env pull --environment=production --yes "$tmp/env.bruto"

# fora o que é da própria Vercel (não vale neste servidor)
grep -vE '^(VERCEL|TURBO_|NX_DAEMON)' "$tmp/env.bruto" > "$tmp/env"
install -m 600 "$tmp/env" "$BASE/env"

echo; echo "Gravado em $BASE/env: $(grep -cE '^[A-Z0-9_]+=' "$BASE/env") variáveis."
for nome in DATABASE_URL NEXT_PUBLIC_SUPABASE_URL NEXT_PUBLIC_SUPABASE_ANON_KEY SUPABASE_SERVICE_ROLE_KEY CRON_SECRET; do
  valor="$(grep -E "^$nome=" "$BASE/env" | cut -d= -f2- | tr -d '"' || true)"
  [[ -n "$valor" ]] || echo "ATENÇÃO: $nome veio vazia (variável marcada como 'Sensitive' na Vercel não sai pelo pull: copie o valor à mão pra $BASE/env)."
done
vazias="$(grep -E '^[A-Z0-9_]+=("")?$' "$BASE/env" | cut -d= -f1 | tr '\n' ' ' || true)"
[[ -z "$vazias" ]] || echo "Variáveis que vieram vazias: $vazias"
