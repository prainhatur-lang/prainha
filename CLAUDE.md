# Concilia — guia pro Claude

App de gestão do **Prainha** (Prainha Bar / Tabuará, Aracaju-SE): conciliação
financeira, folha de pagamento, reservas, avaliações, compras/cotação, e
integração com o **Consumer** (PDV Firebird on-site, via agente + CDC).

## Stack & estrutura
- Monorepo **pnpm + Turbo**. Next.js 16 (React 19) + Drizzle ORM + Postgres (Supabase).
- `apps/web` — app Next.js (App Router). Páginas em `apps/web/src/app`, libs em `apps/web/src/lib`.
- `packages/db` — schema Drizzle (`src/schema/*.ts`) + scripts de migration (`scripts/migrate-*.ts`).
- `agente-local` — agente Node que roda on-site lendo o Firebird do Consumer.
- Repo: `prainhatur-lang/prainha`. **Vercel publica do `main`** → projeto `prainha-web` → domínio **app.prainhabar.com**.

## ⚠️ Convenções que NÃO se quebra
1. **Commit + push direto no `main`, sem perguntar.** Vercel publica sozinho. Termina msg de commit com a linha `Co-Authored-By`.
2. **Sempre PRODUÇÃO e realidade.** Nada de modo teste/mock como solução final. App Meta publicado, token permanente, envs em Production. Dado de teste em prod → limpar depois.
3. **Migrations são MANUAIS.** NUNCA rode `db:generate`/`db:push` (o journal do drizzle está congelado no 0002). Pra mudar o banco:
   - Edita o schema em `packages/db/src/schema/*.ts`.
   - Cria `packages/db/scripts/migrate-<nome>.ts` (copia o padrão de outro: ALTER ... IF NOT EXISTS, idempotente, usa `DATABASE_URL_DIRECT`).
   - Adiciona o target em `packages/db/package.json` (`"migrate:<nome>": "tsx scripts/migrate-<nome>.ts"`).
   - Roda: `pnpm --filter @concilia/db migrate:<nome>`.
   - **CREATE TABLE nova → SEMPRE terminar com `ALTER TABLE <t> ENABLE ROW LEVEL SECURITY`** (ENABLE, nunca FORCE). Sem isso a anon key do Supabase lê/escreve a tabela via PostgREST (aconteceu 2x: jun + ago/2026 — as tabelas da Nina/eventos vazaram). Conserto rápido: `pnpm --filter @concilia/db migrate:rls` (idempotente, pega todas).
4. **Timezone BRT.** Use os helpers de `@/lib/datas` (`hojeBr()`, `diasAtrasBr(n)`, `dateToBrYmd`) — NUNCA `new Date().toISOString().slice(0,10)` (bug recorrente em prod). `diasAtrasBr(-1)` = amanhã.
5. **Typecheck antes de commitar:** `pnpm --filter @concilia/web typecheck`.
6. **O que já funciona NÃO sai.** Toda mudança é ADITIVA: o jeito antigo continua
   igual (mesmo lugar, mesmo comportamento) e o novo entra ao lado. Nunca remover,
   trocar ou esconder campo, botão, rota, fluxo ou permissão em uso pra "melhorar":
   isso só com pedido explícito do dono. Antes de mexer num fluxo existente, liste o
   que ele faz hoje e confirme no diff que continua fazendo (`git diff` sem linha `-`
   de lógica antiga). Mudança de acesso/permissão confere que quem já entrava e
   lançava continua entrando e lançando. Casos: a 1.10.26 da maquininha trocou o
   campo "Ou digite o valor" por um botão (30/09); acessos por check barraram o
   garçom de lançar (29/09); login pela nuvem da 1.10.24 prendeu a LIO no túnel.
   Release de LIO/vendas-local só sai depois de conferir: lançar, receber inteiro,
   parcial digitado, dividir, TUDO (mesa+comandas), fechar conta e rota local ⚡.
7. **Consultou CPF e o SPC respondeu → vira cadastro de cliente em TODAS as casas.**
   Norma do dono (12/10/2026): o que vem do SPC não fica só em `spc_consulta`.
   Toda consulta passa por `identificarPorCpf` (`@/lib/identificar-cpf`), que chama
   `gravarCadastroDoSpc` (`@/lib/spc-cadastro`): enfileira `criar_cliente` em cada
   casa que ainda não tem aquele CPF. Fluxo novo que consulte CPF usa essa função —
   nunca chamar `consultarCpf` direto e largar o resultado. E quem pede CPF GRAVA o
   CPF no registro que criou (reserva, pedido, inscrição): a reserva do site jogou
   o CPF fora até 10/10/2026 e ficou só com o primeiro nome.

8. **Cadastro nenhum aceita CPF/CNPJ errado, e documento informado é CONSULTADO.**
   Norma do dono (26/11/2026, "já falei mais de 20 vezes"): toda rota que grava
   CPF/CNPJ confere o dígito com `validarCpf`/`validarCnpj`/`validarDocumento` de
   `@/lib/nfce/documento` (só 11/14 dígitos NÃO basta) — na edição, barra só o
   número que MUDOU, pra não travar quem já está errado. Tela que pede documento
   chama `POST /api/documento/consultar` ao sair do campo: nosso cadastro primeiro
   (funcionário, fornecedor, cliente); não tendo, CPF → SPC (`identificarPorCpf`),
   CNPJ → Receita (`buscarCnpjReceita`), e preenche o nome. Nunca perguntar ao
   dono um dado que o cadastro ou o SPC tem. Caso: o Dias (Mar) entrou com CPF
   134.402.999-13 (inválido) e o Pix do adiantamento foi recusado (PIXP57).

## Multi-tenant & permissões
- Hierarquia: `organizacao → filial → dados`. Toda query filtra por `filialId`.
- Permissões: guards `exigirPermPage`/`exigirPermApi`/`negarSemPerm` de `@/lib/exigir-perm` (códigos tipo `reserva.update`, `cotacao.create`). Acesso à filial via `usuario_filial`.
- **Filial ativa:** página NUNCA resolve filial na mão (`filiais[0]`). Use
  `escolherFilial(filiais, sp.filialId)` de `@/lib/filial-ativa` — respeita o
  seletor do menu (cookie `filial_ativa`), com a URL tendo precedência.
  GOTCHA do TS: `const filial = await escolherFilial(...)` perde o narrowing
  dentro de closures; se usar `filial.x` em callback/JSX aninhado, faça o alias
  DEPOIS da guarda (`if (!x) return; const filial = x;`).
- **Filial IDs (numeração 01/02/03 — NÃO inverter, já corrigido várias vezes):**
  **01 Prainha Bar** = `7c5c66ce-cceb-4e89-9c6d-d0785255c4f9` · **02 Tabuará** =
  `fde37b95-7c7e-4b41-a618-2aba1fbc0de7` · **03 Prainha Mar** (e Grill) =
  `e899dae2-38bf-4f3f-9149-7effd059fab8`. Cuidado: no vendas-local (PDV local
  das lojas), o número do servidor **0003 é a Prainha Mar** (filial 03), não a
  Tabuará — a Tabuará não roda vendas-local, só tem Consumer/Firebird próprio.

## Acessar o banco em scripts pontuais
Roda de `packages/db` (tem o driver `postgres`), lendo `../../.env`:
```js
const postgres = require('postgres');
require('dotenv').config({ path: '../../.env' });
const sql = postgres(process.env.DATABASE_URL_DIRECT || process.env.DATABASE_URL, { ssl: 'require' });
```
GOTCHA: ao imprimir `date`/`timestamp` com `String(x)`/JS Date, mostra -1 dia (BRT). Use `::text` no SQL pra ver a data real.

## WhatsApp (Meta Cloud API) — gotchas
- Token lido como `WHATSAPP_TOKEN || WHATSAPP_META` (o user salvou como `WHATSAPP_META`). Tem que ser **permanente** (System User).
- Templates por env: `WHATSAPP_COTACAO_TEMPLATE`, `WHATSAPP_PEDIDO_TEMPLATE`, `WHATSAPP_CONFIRMACAO_TEMPLATE`, `WHATSAPP_LEMBRETE_TEMPLATE`. Funções em `apps/web/src/lib/whatsapp-otp.ts`.
- Template de **AUTENTICAÇÃO** é bloqueado na conta; **UTILIDADE** passa. OTP de reserva foi pro **Twilio**.
- Botão de URL dinâmica da Meta **anexa** a variável (vira `{{1}}token`) → páginas públicas limpam o prefixo `{{N}}`.
- Webhook: `/api/whatsapp/webhook` (GET verify + POST). Verify token default `prainha_zap_2026`. Lembrete usa botões **quick_reply** (`confirmar:<token>`/`cancelar:<token>`).
- Fallback que funciona sem template aprovado: **wa.me** (1 toque).

## Outras gotchas importantes
- **Folha fechada = snapshot imutável** (lê de `conta_pagar`, não recalcula). Reabrir pede senha; `fechar` é idempotente. Cuidado: a flag PAGA da baixa em lote ≠ dinheiro saiu (fonte da verdade = arquivo PDF).
- **Sync do Consumer (concilia-mappers.ts):** não sobrescreve email/telefone do fornecedor quando o Consumer manda vazio (`COALESCE(NULLIF(excluded.x,''), atual)`).
- **Reservas:** a **mesa é a unidade** — reservar aloca a mesa inteira; lotação por nº de mesas. `reserva_config` (jsonb na filial) tem `areas[{nome, mesas[{numero,lugares}], horaLimite, ...}]`, `semOtp`, `valorCheio/valorAtual`.
- **CONTACORRENTE Consumer:** pagamento = CREDITO+IMPORTADO=S; saldo = sum(DEBITO) - sum(CREDITO).
- **Endereço do pedido: `origemDoPedido(request)`, nunca `new URL(request.url).origin`.** Fora da
  Vercel (servidor da Oracle, `deploy/oracle/`) o `request.url` vem com o endereço interno
  (`https://localhost:3000`): link de pagamento, de OP, retorno de OAuth e redirect sairiam
  apontando pra localhost. `@/lib/origem-pedido` lê o cabeçalho Host e dá o mesmo resultado nos
  dois ambientes. Vale também pra base de `new URL('/caminho', ...)` em `NextResponse.redirect`.
- **Tarefa agendada continua no `apps/web/vercel.json`** — o cron do servidor da Oracle é gerado
  desse mesmo arquivo a cada deploy (`deploy/oracle/gerar-crontab.mjs`). Horário em UTC.

## Normas trabalhistas (o que a folha do sistema segue)
- **Salário-família tem teto:** remuneração do mês acima de **R$ 1.980,38** NÃO recebe
  salário-família (dono 19/11/2026; valor do contador, 10/11/2026). Vale a soma dos
  proventos do mês, sem o 13º do intermitente. Constante `TETO_SALARIO_FAMILIA` em
  `apps/web/src/lib/rh/folha-mensal.ts` — cálculo novo que pague salário-família
  (folha, rescisão, conferência) usa essa constante, nunca o valor solto. Mudou o
  teto no ano → troca só ali.
- **Hora noturna NÃO tem 60 minutos:** entre 22:00 e 05:00 a hora vale **52min30s**
  (CLT art. 73) — 7h de relógio = 8h noturnas. Minutos de relógio × 60/52,5.
  `minutosNoturnos()` em `lib/rh/calcular-ponto.ts` devolve `reais` (relógio) e
  `fictos` (reduzida); o que se paga é a reduzida. Na folha mensal: rubrica 25
  (20% sobre a hora de relógio) + 219 (a diferença da hora reduzida). Nunca
  calcular noturno dividindo minuto de relógio por 60 e parando aí.
- **Reflexo no DSR = valor das horas ÷ dias úteis × dias não úteis:** hora extra e
  noturno do CLT mensal levam reflexo no descanso (rubricas 250 e 854; campo 59 do
  TRCT): valor das horas calculadas ÷ dias úteis × domingos e feriados (dono
  02/12/2026). Na rescisão só contam os dias **até a saída** (Cauã Pablo, saída
  27/11/2026: 6 ÷ 21, não 7 ÷ 23 do mês cheio). `diasDsr`/`fatorDsr` em
  `lib/rh/folha-mensal.ts` — nunca fração fixa. A hora extra do banco (56.1) leva o
  reflexo no termo. O intermitente segue com o DSR de 1/6 (rubrica 9438), como o contador.
- **Média de hora extra e noturno entra no 13º, nas férias + 1/3 e no aviso:** o que
  é pago com habitualidade (hora extra, adicional noturno, hora reduzida e os reflexos
  no DSR) integra essas verbas (Lei 4.090, CLT art. 142 §§5º/6º e art. 487 §5º;
  Súmulas 60 e 347 — dono 02/12/2026: "as verbas rescisórias têm que calcular todas,
  como manda a lei"). Valor de cada mês: o contracheque; sem ele, as horas noturnas do
  ponto no salário de HOJE — só mês em que a pessoa era CLT mensal. Vem de
  `lib/rh/medias-variaveis-dados.ts` (`variaveisDosMeses`/`variaveisDosMesesEmLote`,
  sempre em lote pra lista de pessoas); o TRCT recebe em `variaveis` e mostra em
  `medias`; no 13º a média cai na 2ª parcela (a 1ª segue metade do salário). Conta
  nova de 13º, férias ou rescisão usa essa lib, nunca só o salário-base. NÃO entram
  (dono 02/12/2026): **gorjeta** (paga à parte, fora do 13º e das férias) e o **saldo
  do banco de horas pago na saída** (56.1 e o reflexo dele: é acerto de uma vez, não
  hora extra habitual). Ainda em aberto: noturno do intermitente e IR do 13º.
- **Banco de horas: limite de 6 meses, alerta aos 4:** hora de banco não pode passar
  de **6 meses** sem ser compensada; com **4 meses** já entra em alerta (dono
  19/11/2026). Saldo positivo em alerta tem que virar folga antes de vencer; passou
  dos 6 meses, é hora extra a pagar. A hora mais antiga sai primeiro. Constantes
  `BANCO_HORAS_PRAZO_MESES` e `BANCO_HORAS_ALERTA_MESES` em `lib/rh/banco-horas.ts`
  (`idadeDoBanco`); a tela /rh/banco-horas e o relatório diário avisam. Tela ou
  cálculo novo de banco de horas usa essas constantes.
- **Art. 480 só vale pra contrato com prazo; intermitente tem multa própria:** a
  indenização do art. 480 (empregado que sai antes do prazo paga metade dos dias que
  faltavam) e a do art. 479 (lado da empresa) exigem "termo estipulado" — só contrato
  por prazo determinado, como o de experiência. O **intermitente** (CLT art. 443 §3º)
  não tem data de término: NUNCA descontar art. 480 nem tratar como experiência, mesmo
  saindo com menos de 90 dias (dono 02/12/2026; caso Carlos Viana Neto, garçom, 28/10
  a 24/11/2026, pedido de demissão sem desconto). O que cabe ao intermitente que
  aceitou a convocação e faltou sem justo motivo é a **multa de 50% da remuneração
  daquela convocação**, em até 30 dias, permitida a compensação (art. 452-A §4º) —
  vale pros dois lados. No TRCT (`lib/rh/trct.ts`, `intermitente`) o sistema não
  sugere experiência nem lança 479/480 pra `intermitente_hora`.
- **Empréstimo consignado (Crédito do Trabalhador) desconta na folha:** durante o
  contrato a empresa desconta a parcela no contracheque e paga junto com a guia do
  FGTS; no desligamento, a quitação é do funcionário com a financeira (contador,
  04/12/2026). Os contratos ficam na ficha (bloco "Empréstimo consignado", tabela
  `funcionario_consignado`: contrato, parcela, primeiro e último mês) e entram na
  folha por `consignadoPorCpf` (`lib/rh/folha-mensal-dados.ts`) → `consignado` do
  `calcularFolhaMensal`. No mês da saída a folha não desconta, só avisa. Folha nova
  (tela, impressão, lançamento) passa o `consignado`; o líquido sem ele paga a mais.
- **Feriado trabalhado: folga em 60 dias ou dobro na folha:** quem é CLT mensal e
  trabalhou no feriado ganha 1 folga até 60 dias depois; sem folga no prazo, a folha
  mensal seguinte paga as horas do feriado em dobro (salário/220 × 2). Intermitente
  recebe o adicional de 100% direto na folha (dono 08/12/2026; CCT). O regime é o do
  DIA do feriado. Tabela `feriado_trabalhado`, detectada do ponto; constantes
  (`FERIADO_PRAZO_DIAS`, `FERIADO_AVISO_DIAS`) em `lib/rh/feriado-trabalhado.ts`; tela
  /rh/feriados (gerente marca a folga, vai pra escala); relatório diário avisa com 10
  dias. Folha nova passa o `feriadoTrabalhado` (`feriadosAPagarPorCpf`).
- **TRCT se faz pelo contracheque do mês da saída:** o mês da saída não tem recibo
  próprio, vai inteiro no termo — então o que o termo paga pelo mês trabalhado tem que
  ser o que o contracheque daquele mês daria (ponto, faltas, noturno, feriado,
  salário-família, ajuda de custo...). Não é trava: é como se faz a conta (dono
  09/12/2026: "Para fazer o TRCT, é obrigatório você verificar o contra-cheque").
  `contrachequeDaPessoa` (`lib/rh/contracheque-mes.ts`) calcula com as mesmas entradas
  do recibo; `conferirComContracheque` (`lib/rh/trct-contracheque.ts`) compara, e a tela
  da rescisão mostra os dois lado a lado (intermitente: líquido igual). Caso: Nicollas
  (Mar) — termo 6,54, contracheque 1.843,40. Termo que não bate não se assina nem paga.
- **Antes de qualquer conta, ler o histórico de vínculo:** intermitente é uma conta,
  CLT mensal é outra, e o cadastro só guarda o regime de HOJE (dono 30/11/2026: "sempre
  que for fazer essa conta, observe as mudanças que houveram"). 13º, folha, férias,
  rescisão, conferência com o contador: primeiro a skill `conta-trabalhista`
  (`.claude/skills/conta-trabalhista`), que roda `apps/web/scripts/historico-vinculo.ts`
  e resolve os alertas. Em código, o regime de um dia que não é hoje vem de
  `@/lib/rh/historico-vinculo` (`regimeEm`), nunca de `funcionario.regimeSalarial` solto.
  As trocas com data ficam só em `funcionario_regime_agenda` — mudar o regime direto
  no cadastro apaga a data e a conta sai errada.

## Memória detalhada
Há memória do projeto com detalhes por feature/episódio (folha, reservas, WhatsApp,
CDC v2, Consumer, etc.) — consulte quando precisar de contexto histórico.
