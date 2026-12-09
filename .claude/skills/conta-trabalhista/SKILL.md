---
name: conta-trabalhista
description: Use ANTES de qualquer conta trabalhista do Prainha — 13º, folha mensal ou semanal, férias, rescisão/TRCT, banco de horas, vale-transporte, salário-família, conferência com o contracheque do contador, lançamento ou Pix de folha. Lê o histórico de vínculo de cada pessoa (intermitente → CLT, diarista, afastamento, desligamento, mudança de salário, outra casa) e valida antes de calcular. Gatilhos - "calcula o 13º", "quanto fulano recebe", "confere a folha", "rescisão de", "férias de", "por que o contador mandou diferente", "lança os pagamentos".
---

# Conta trabalhista: primeiro o histórico, depois a conta

Norma do dono (30/11/2026): *"Se é intermitente é um cálculo, se for CLT é outro
cálculo. Sempre que for fazer essa conta, observe as mudanças que houveram. Ler
esse histórico, organizar isso aí para não dar erro."*

O cadastro (`funcionario`) só guarda o regime e o salário de **hoje**. Quem calcula
olhando só o cadastro trata o período inteiro como se a pessoa sempre tivesse sido
o que é agora. Caso que gerou a norma: seis da Tabuará viraram CLT mensal em
01/11/2026 e o contador não mandou recibo de 13º (na folha dele ainda eram
intermitentes); a pergunta "por que esses nove vieram sem recibo?" só se responde
com o histórico.

## Passo 1 — rodar o histórico (só leitura, obrigatório)

De `apps/web`:

```bash
../../packages/db/node_modules/.bin/tsx --env-file=../../.env scripts/historico-vinculo.ts <bar|tabuara|mar|todas> [inicio] [fim] [trecho do nome]
```

- Período = o período da conta (13º: o ano; folha: o mês; rescisão: da admissão à
  saída; férias: o período aquisitivo). Sem período, usa o ano corrente.
- Sai, por pessoa: em que regime esteve e desde quando, cada evento no período
  (admissão, "diarista até", troca de regime/salário com o motivo, atestado,
  afastamento pelo INSS, desligamento) e os alertas `⚠`.
- Em código: `historicoVinculo(ids, hoje)` / `historicoVinculoDaCasa(filialId, hoje, desde)`
  de `@/lib/rh/historico-vinculo` (`regimeEm(h, dia)`, `mudancasNoPeriodo`, `resumoRegime`).
  Tela ou cálculo novo usa essa lib — nunca `funcionario.regimeSalarial` solto pra
  um período que não seja hoje.

Fontes que a lib junta: `funcionario` (admissão, desligamento), `funcionario_regime_agenda`
(trocas com data — é a ÚNICA fonte de quando o regime mudou), `fornecedor_folha.diarista_ate`,
`funcionario_atestado` (origem `inss`), e cadastros do mesmo CPF em outra casa.

## Passo 2 — resolver cada alerta antes de calcular

| Alerta | O que fazer |
|---|---|
| Cadastro diz um regime, última troca registrada deixou outro | Alguém mexeu no cadastro sem data. NÃO calcular essa pessoa: descobrir quando mudou (ponto, folha paga, memória) e perguntar ao dono se não achar. |
| Troca vencida e não aplicada | O cadastro está atrasado; a conta vale pelo que a agenda diz. Avisar. |
| Trocou no meio do mês | O mês se divide: parte num regime, parte no outro (motivo com "proporcional"). |
| Foi diarista até X | Dias até X já foram pagos por diária na folha semanal: não entram na mensal (trava do pagamento em dobro). |
| Outro cadastro em outra casa | Decidir se soma ou separa; uma casa não paga conta de outra. |
| Sem admissão / sem CPF / CLT sem salário | Completar o cadastro (consultar, não perguntar o que o sistema tem) antes de pagar. |

## Passo 3 — a regra de cada regime

- **Intermitente (`intermitente_hora`)**: recebe por hora; 13º e férias + 1/3 saem
  proporcionais **todo mês** na folha. Mês como intermitente NÃO conta avo de 13º
  nem período de férias a pagar depois.
- **CLT mensal (`clt_mensal`)**: salário fixo; 13º em duas parcelas (30/11 e 20/12);
  avo = mês com 15 dias ou mais **como CLT mensal**. Só conta a partir da troca.
- **Diarista**: fora da folha; sem 13º pela folha.
- **Afastado pelo INSS**: sem salário e sem avo nos dias com o INSS.
- **Quem saiu**: 13º e férias vão dentro da rescisão (TRCT). Nunca pagar separado.
- **TRCT = contracheque do mês da saída + verbas rescisórias** (dono 09/12/2026,
  obrigatório): antes de dar qualquer valor de termo, calcular o contracheque do mês
  da saída (`contrachequeDaPessoa` de `@/lib/rh/contracheque-mes`, passando a data
  da saída) e conferir com `conferirComContracheque` (`@/lib/rh/trct-contracheque`).
  O mês do termo tem que ser igual ao do contracheque; no intermitente, o líquido
  inteiro. Diferença = achar a causa antes de responder, lançar ou pagar.
- **Rescisão de intermitente**: não é contrato de experiência e não tem prazo —
  art. 479/480 NÃO se aplicam (nada de "metade dos dias que faltavam"). Convocação
  aceita e descumprida sem justo motivo = multa de 50% daquela convocação
  (art. 452-A §4º).
- Demais normas (salário-família com teto, hora noturna de 52min30, banco de horas
  6 meses, art. 480 só com prazo): seção "Normas trabalhistas" do `CLAUDE.md`.

## Passo 4 — mostrar a validação junto com o resultado

Toda resposta com conta trabalhista traz, antes dos valores:

1. Quem mudou no período e como isso entrou na conta ("intermitente até 31/10,
   CLT desde 01/11 → 2/12").
2. Quem ficou de fora por alerta não resolvido, e o que falta.
3. Se comparar com o contador: lembrar que a folha dele pode estar atrasada em
   relação ao nosso cadastro (aditivo ainda não feito). Responde-se pelo NOSSO sistema.

Antes de lançar ou pagar: conferir se já foi pago, Pix só na chave autorizada, e
escrita em produção só com pedido explícito do dono.
