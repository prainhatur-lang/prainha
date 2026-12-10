# App do Prainha num servidor da Oracle (plano grátis)

Tudo o que precisa pra rodar o `apps/web` fora da Vercel, num servidor próprio.
O banco continua no Supabase; nada muda nele.

**Regra da migração:** a Vercel fica no ar, igual a hoje, até o servidor novo
estar conferido. A troca é só no DNS, no fim, e dá pra voltar em minutos.

## Como funciona

| O que a Vercel fazia | Aqui |
|---|---|
| Publicar a cada push no `main` | O servidor confere o GitHub a cada minuto e publica sozinho (`deploy.sh`) |
| Trocar de versão sem derrubar | A versão nova sobe em outra porta (3000/3001), o Caddy troca, a antiga termina o que estava fazendo e sai |
| HTTPS | Caddy, com certificado automático (Let's Encrypt) |
| 33 tarefas agendadas do `vercel.json` | `cron` do Linux, gerado do **mesmo** `vercel.json` (`gerar-crontab.mjs`) |
| Variáveis de ambiente | Arquivo `/home/prainha/app/env`, copiado da Vercel (`puxar-env.sh`) |
| Corte de 300 s nas funções | Não tem corte: a rota termina o que começou |

O `vercel.json` continua sendo o lugar de cadastrar tarefa agendada. Tarefa nova
entra lá e o deploy regrava o cron do servidor.

## Parte 1 — Oracle (feito por você, no navegador)

1. **Conta:** https://www.oracle.com/br/cloud/free/ → "Comece gratuitamente".
   Região da conta: **Brazil East (Sao Paulo)**. Não dá pra trocar depois.
2. **Upgrade pra "Pay As You Go"** (menu Billing → Upgrade and Manage Payment).
   Continua R$ 0 dentro do limite grátis; sem isso a Oracle pode tomar a
   máquina de volta por "ociosidade" e é mais difícil conseguir vaga.
3. **Criar a máquina** (Compute → Instances → Create instance):
   - Image: **Canonical Ubuntu 24.04**
   - Shape: **Ampere → VM.Standard.A1.Flex**, **4 OCPU e 24 GB**
   - Networking: criar VCN nova, **Assign a public IPv4 address** marcado
   - SSH keys: **Generate a key pair** e **baixar a chave privada** (guarde)
   - Boot volume: **150 GB**
   - Advanced options → Management → **Cloud-init script**: colar/subir o
     arquivo `deploy/oracle/instalar-servidor.sh` (instala tudo no 1º boot)
   - Se aparecer **"Out of host capacity"**: é falta de vaga. Tente outro
     "Availability domain" ou de novo mais tarde.
4. **Abrir as portas** (Networking → Virtual cloud networks → a VCN → Security
   Lists → Default → Add Ingress Rules): origem `0.0.0.0/0`, TCP, portas **80**
   e **443** (uma regra pra cada).
5. **IP fixo:** na página da máquina → Attached VNICs → IPv4 Addresses → editar
   → **Reserved public IP**. Anote o IP.

## Parte 2 — Servidor

Entrar na máquina (Cloud Shell da Oracle, ou qualquer terminal):

```bash
ssh -i CHAVE-PRIVADA.key ubuntu@IP-DO-SERVIDOR
```

1. **Terminar a instalação** (pode repetir à vontade):
   ```bash
   sudo prainha-instalar oracle.prainhabar.com
   ```
   Na primeira vez ele mostra uma **chave pública** e para. Cadastre essa chave
   em https://github.com/prainhatur-lang/prainha/settings/keys/new (título
   "Servidor Oracle", **sem** "Allow write access") e rode o comando de novo.
   Se o comando `prainha-instalar` não existir (cloud-init não rodou), copie o
   `instalar-servidor.sh` pra máquina e rode `sudo bash instalar-servidor.sh oracle.prainhabar.com`.
2. **DNS do endereço de teste:** criar o registro `A` `oracle.prainhabar.com`
   → IP do servidor (no Cloudflare: nuvem cinza, "DNS only").
3. **Variáveis de produção** (pede login na Vercel; escolher o projeto `prainha-web`):
   ```bash
   sudo -iu prainha app/bin/puxar-env.sh
   ```
4. **Primeiro deploy** (uns minutos):
   ```bash
   sudo -iu prainha app/bin/deploy.sh
   sudo -iu prainha app/bin/situacao.sh
   ```
   Abrir https://oracle.prainhabar.com e entrar com o login normal.

As tarefas agendadas ficam **desligadas** nesta fase (a Vercel segue rodando as dela).

## Parte 3 — Conferir no endereço de teste

O servidor de teste usa o **banco de produção**: o que lançar lá é de verdade.
Conferir, antes de virar:

- login, troca de casa, telas do dia a dia (financeiro, RH, reservas, compras);
- reserva pública com pagamento (o link de retorno tem que voltar pro domínio certo);
- delivery: montar pedido e pagar;
- gerar uma OP e abrir o link `/op/...`;
- upload de arquivo grande (nota, extrato) e uma rota demorada (relatório, folha);
- uma tarefa agendada à mão, escolhendo uma que só lê:
  `sudo -iu prainha app/bin/chamar-cron.sh /api/cron/energia-leitura; tail -1 /home/prainha/app/logs/cron.log`

O que **só** dá pra conferir depois da virada, porque depende do domínio oficial:
webhooks (WhatsApp, Cielo, Rede, iFood), LIO, agente local e vendas-local, que
chamam `app.prainhabar.com`.

## Parte 4 — Virada (uns 30 minutos, fora do horário de pico)

1. Na Vercel → projeto → Settings → Domains: anotar **todos** os domínios do
   projeto. Os que o código trata hoje: `app.prainhabar.com`,
   `reservas.prainhabar.com`, `delivery.prainhabar.com`, `tabuara.com.br`,
   `www.tabuara.com.br`, `prainhamar.com.br`, `www.prainhamar.com.br`,
   `conciliabr.app`, `www.conciliabr.app` (este último pode ser de outro projeto).
2. No DNS de cada domínio: trocar o registro pra `A` → IP do servidor.
3. No servidor: editar `/home/prainha/app/dominios.txt` com **`app.prainhabar.com`
   na primeira linha** e os outros abaixo; depois
   `sudo -iu prainha app/bin/aplicar-dominios.sh`.
   (Só entra domínio cujo DNS já aponta pro servidor.)
4. Abrir cada domínio e conferir o cadeado e a página.
5. **Tarefas agendadas — nesta ordem**, pra nada rodar em dobro:
   - Vercel → Settings → Cron Jobs → **Disable**;
   - servidor: `sudo -iu prainha app/bin/crons.sh ligar`.
6. Conferir o que dependia do domínio oficial (lista da Parte 3) e a regra da
   casa: lançar, receber inteiro, parcial digitado, dividir, TUDO, fechar conta
   e rota local ⚡.
7. Deixar o projeto da Vercel **parado mas existindo** por 1 a 2 semanas (é a
   volta rápida). Só depois cancelar o plano.

### Voltar atrás

- **Voltar pra Vercel:** `crons.sh desligar` no servidor, reativar os Cron Jobs
  na Vercel e apontar o DNS de volta (`cname.vercel-dns.com`).
- **Voltar uma versão no servidor:** `sudo -iu prainha app/bin/deploy.sh <commit>`
  e `touch /home/prainha/app/pausado` pra o automático não publicar o `main` por cima.

## Dia a dia

```bash
sudo -iu prainha app/bin/situacao.sh         # versão no ar, crons, últimos deploys
sudo -iu prainha app/bin/crons.sh status     # últimas tarefas agendadas
tail -f /home/prainha/app/logs/deploy.log    # acompanhar um deploy
journalctl -u 'prainha-web@*' -f             # log do app (o "Runtime Logs" da Vercel)
journalctl -u caddy -f                       # log do HTTPS
```

- Variável nova ou alterada: editar `/home/prainha/app/env` e rodar `deploy.sh`
  (o valor de `NEXT_PUBLIC_*` entra na compilação).
- Deploy falhou: a versão no ar não muda. O erro fica em `logs/deploy.log`; o
  servidor só tenta de novo quando chegar commit novo (ou com `deploy.sh` à mão).

## O que muda em relação à Vercel

- **É um servidor só.** Se a máquina cair, tudo para até ela voltar (o app sobe
  sozinho no boot). Não há garantia de disponibilidade no plano grátis.
- **Sem prévia de branch.** Só o `main` é publicado.
- **Endereço do pedido:** fora da Vercel o `request.url` vem com endereço
  interno (`https://localhost:3000`). Link ou redirect que sai do servidor usa
  `origemDoPedido(request)` de `@/lib/origem-pedido` — nunca
  `new URL(request.url).origin`.
- **IP de saída fixo** (o do servidor). Se algum serviço externo (Supabase com
  restrição de rede, SPC, banco) libera por IP, cadastrar esse IP lá.
- **Atualização do sistema:** o Ubuntu aplica as de segurança sozinho; de vez em
  quando pede reinício (`sudo reboot`, fora do horário de pico).
