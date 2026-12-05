// Cadastro único de funcionário + ponto próprio.
//
// Antes desta tabela havia quatro cadastros de pessoa desconexos:
// `fornecedor`+`fornecedor_folha` (quem recebe folha), `colaborador`
// (cozinheiros, com token de painel), `talento` (candidatos) e
// `usuario_operacao` (login do caixa/comanda/KDS). `funcionario` é o HUB
// novo — referencia os quatro por FK nullable, sem tocar em nenhum deles:
// todos continuam sendo escritos automaticamente por caminhos que já
// existem (sync do Consumer, autocomplete de OP, promoção de talento,
// criação de login local), e uma FK neles ficaria vazia na maioria das
// linhas ou colidiria com esses fluxos.
//
// Ponto: bate na loja (vendas-local) por RECONHECIMENTO FACIAL — botão no
// KDS abre a câmera, compara com os descritores cadastrados (100% no
// navegador, nunca manda foto pra rede) e registra sozinho. Sem PIN: quem
// bate ponto pode não vender nada (ajudante de cozinha), e o tablet da
// porta é compartilhado — a pessoa só toca o próprio nome na primeira vez
// (quando ainda não há descritor dela pra comparar), nunca mais depois.
// `ponto_batida` é append-only; correção manual sempre passa por
// `ponto_batida_ajuste` (justificativa obrigatória). `ponto_dia` é cache
// derivado, sempre reconstruível a partir de `ponto_batida` — nunca fonte
// de verdade.
//
// O total calculado alimenta `folha_horas.origem = 'ponto_proprio'`,
// convivendo com `espelho` (upload manual, ainda ativo durante a transição)
// e `manual` (correção humana, que nunca é sobrescrita — ver
// lib/rh/projetar-horas.ts).

import {
  pgTable,
  uuid,
  varchar,
  integer,
  smallint,
  bigint,
  date,
  timestamp,
  boolean,
  text,
  unique,
  index,
  jsonb,
  numeric,
  customType,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

/** bytea — o drizzle não traz esse tipo pro Postgres. */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea';
  },
});

import { filial, usuarioOperacao } from './tenant';
import { fornecedor } from './financeiro';
import { colaborador } from './estoque';
import { talento } from './talento';

export const funcionario = pgTable(
  'funcionario',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    /** Lotação principal. Quem trabalha nas duas casas tem 1 linha aqui — o
     *  vínculo de horas por casa se resolve em lib/rh/projetar-horas.ts. */
    filialId: uuid('filial_id').notNull().references(() => filial.id, { onDelete: 'restrict' }),

    /** Só dígitos. Único quando preenchido (UNIQUE padrão do Postgres não
     *  compara NULL com NULL — vários funcionários sem CPF convivem). NULL
     *  na transição: quem veio de `colaborador` não tinha CPF cadastrado. */
    cpf: varchar('cpf', { length: 11 }),
    nome: varchar('nome', { length: 200 }).notNull(),
    dataNascimento: date('data_nascimento'),
    telefone: varchar('telefone', { length: 20 }),
    endereco: text('endereco'),
    /** Path no Supabase Storage (bucket rh-fotos). NULL = sem foto. */
    fotoPath: text('foto_path'),
    /** Descritor facial (128 floats, face-api.js) pro ponto por reconhecimento
     *  — nunca a foto em si, só a "impressão" numérica. Cadastrado sozinho na
     *  loja na primeira vez que a pessoa aparece na câmera do ponto. */
    faceDescriptor: jsonb('face_descriptor'),
    /** Gêmeo(a) — ou parente de rosto igual — que trabalha na casa (10/10/2026,
     *  Ana Laiza × Ana Luiza no Prainha Bar: a câmera do ponto não separa as
     *  duas, uma batia o ponto da outra). Marcado dos DOIS lados em /rh/ponto;
     *  no tablet, reconhecer qualquer um dos dois abre "Quem é você?" com os
     *  nomes em vez de bater direto. A FK fica só no banco (ON DELETE SET
     *  NULL, scripts/migrate-funcionario-gemeo.ts). */
    gemeoDeId: uuid('gemeo_de_id'),
    /** Máximo de dias por semana (seg–dom, dia operacional, somando as casas)
     *  que o tablet do ponto aceita ENTRADA (20/10/2026: quem trabalha sem
     *  registro só 2 vezes na semana). Nulo = sem limite. Marcado em
     *  /rh/horas-regime; a loja recebe no roster do ponto. */
    limiteDiasSemana: smallint('limite_dias_semana'),
    /** Dia que o gerente liberou por fora da trava acima (só aquele dia). */
    limiteLiberadoDia: date('limite_liberado_dia'),
    /** Hora de entrada ("HH:MM") pra trava de ponto antes da hora (24/10/2026):
     *  o tablet recusa a primeira entrada do dia antes dela − 10 min. Nulo =
     *  sem trava. Marcada em /rh/escala-mensal; a loja recebe no roster. */
    pontoHoraEntrada: varchar('ponto_hora_entrada', { length: 5 }),
    /** Entrada flexível (19/11/2026): a hora de entrada acima é só a PREVISTA.
     *  A pessoa pode chegar antes ou depois e a diferença vai pro banco de
     *  horas: não trava o ponto e não conta atraso. Falso = trava de sempre. */
    pontoHoraFlexivel: boolean('ponto_hora_flexivel').notNull().default(false),
    /** Hora de saída ("HH:MM") combinada na escala (19/11/2026). Só informa:
     *  não trava o ponto. Marcada em /rh/escala-mensal, ao lado da entrada. */
    pontoHoraSaida: varchar('ponto_hora_saida', { length: 5 }),
    /** Dia que o gerente autorizou bater antes da hora (só aquele dia). */
    pontoCedoLiberadoDia: date('ponto_cedo_liberado_dia'),
    /** Ponto pelo celular (24/10/2026): token do link pessoal
     *  /op/ponto/<token>, gerado pelo gerente em /rh/ponto. Nulo = a pessoa não
     *  bate pelo celular. Gerar de novo invalida o link antigo. */
    pontoCelularToken: varchar('ponto_celular_token', { length: 64 }).unique(),
    /** 'H' | 'M' — só pra regra de domingo da escala mensal (CCT cl.16:
     *  homem folga 1 domingo a cada 5 trabalhados; mulher a cada 2 semanas,
     *  CLT 386). Marcado na grade de /rh/escala-mensal (19/10/2026). */
    sexo: varchar('sexo', { length: 1 }),
    /** Intervalo pré-assinalado (CCT cl.15/17, dono 07/11/2026 — cozinha do
     *  Prainha Bar): não precisa bater o intervalo; dia > 6h sem intervalo
     *  batido desconta 30 min em vez de ficar pendente. Marcado no cadastro
     *  (/rh/funcionarios). */
    intervaloPreAssinalado: boolean('intervalo_pre_assinalado').notNull().default(false),

    /** Valor de FUNCOES_TALENTO (schema/talento.ts). */
    cargo: varchar('cargo', { length: 60 }),
    /** COZINHA | SALAO | PRODUCAO | ADM — vocabulário de colaborador.tipo. */
    setor: varchar('setor', { length: 20 }),
    dataAdmissao: date('data_admissao'),
    /** Por que a pessoa entrou (31/10/2026): "substitui Fulano", "reforço do verão"…
     *  Pedido nas pendências da escala (/rh/escala-mensal). */
    motivoAdmissao: varchar('motivo_admissao', { length: 200 }),
    dataDesligamento: date('data_desligamento'),
    motivoDesligamento: varchar('motivo_desligamento', { length: 200 }),
    ativo: boolean('ativo').notNull().default(true),

    /** null = não é CLT (ex: comissionado puro via fornecedor_folha). Só um
     *  INDICADOR de custo no fechamento — o pagamento real passa por fora,
     *  via a empresa terceirizada de folha (não gera conta_pagar). */
    regimeSalarial: varchar('regime_salarial', { length: 20 }), // 'clt_mensal' | 'intermitente_hora'
    /** Sentido depende de regimeSalarial: R$/mês (clt_mensal) ou R$/hora
     *  (intermitente_hora — multiplicado pelas horas reais de folha_horas). */
    salarioBase: numeric('salario_base', { precision: 10, scale: 2 }),

    /** Registro em carteira, como está na folha do contador (ver
     *  schema/folha-contador.ts). Quem assina a carteira NÃO é sempre a
     *  mesma empresa: E.B. Serviços, Prainha Turismo ou Lelis. O script
     *  `importar:folha-contador` preenche a partir da folha mais recente;
     *  também dá pra editar em /rh/funcionarios. */
    empresaRegistro: varchar('empresa_registro', { length: 120 }),
    /** Só dígitos. */
    cnpjRegistro: varchar('cnpj_registro', { length: 14 }),
    /** Cargo que está na carteira — texto do contador, não é FUNCOES_TALENTO
     *  (`cargo` continua sendo a função que a pessoa exerce na casa). */
    cargoRegistro: varchar('cargo_registro', { length: 80 }),
    cbo: varchar('cbo', { length: 10 }),
    /** Código do empregado na folha do contador. */
    matriculaFolha: varchar('matricula_folha', { length: 20 }),
    /** Dados do registro pro contrato de trabalho (04/11/2026): RG, CTPS,
     *  PIS, filiação, estado civil… e os termos do último contrato gerado em
     *  /rh/funcionarios/[id]/contrato. Ver lib/rh/contrato-trabalho.ts. */
    dadosRegistro: jsonb('dados_registro'),
    /** Filhos com direito a salário-família, marcados na ficha (dono 04/12/2026):
     *  [{ nome, nascimento: 'AAAA-MM-DD', invalido? }]. Nulo = não marcado: a
     *  folha segue pela rubrica 995 do contador ou pela ficha de admissão.
     *  Preenchido (mesmo vazio) = vale isto: cada filho com menos de 14 anos no
     *  mês (ou inválido, sem limite de idade) é uma cota. Ver
     *  salarioFamiliaPorCpf em lib/rh/folha-mensal-dados.ts. */
    filhosSalarioFamilia: jsonb('filhos_salario_familia').$type<{ nome: string; nascimento: string; invalido?: boolean }[]>(),
    /** Ajuda de custo mensal marcada na ficha (04/12/2026: quem entrou há pouco
     *  não tem folha do contador de onde copiar o valor). Nulo = segue a última
     *  folha do contador; maior que zero = vale isto; zero = sem ajuda de custo.
     *  Ver ajudaCustoPorCpf em lib/rh/folha-mensal-dados.ts. */
    ajudaCusto: numeric('ajuda_custo', { precision: 10, scale: 2 }),

    /** Login do Consumer/usuario_operacao, quando a pessoa também vende —
     *  usado como fallback de PIN no bater ponto (ver PONTO_HTML). */
    loginLocal: varchar('login_local', { length: 60 }),

    /** Quem paga (fornecedor segue dono de nome/CPF pra quem tem vínculo —
     *  write-back pro Consumer continua em folha-equipe/pessoas). */
    fornecedorId: uuid('fornecedor_id').references(() => fornecedor.id, { onDelete: 'set null' }),
    /** Quem tem token de painel /cozinheiro/[token]. */
    colaboradorId: uuid('colaborador_id').references(() => colaborador.id, { onDelete: 'set null' }),
    /** De onde veio no funil de contratação (rastreio, opcional). */
    talentoId: uuid('talento_id').references(() => talento.id, { onDelete: 'set null' }),
    /** Login de caixa/comanda/KDS, quando existir. */
    usuarioOperacaoId: uuid('usuario_operacao_id').references(() => usuarioOperacao.id, { onDelete: 'set null' }),

    /** true = backfill criou sem CPF ou com match fraco de nome — aparece
     *  na worklist "Revisar cadastro" de /rh/funcionarios. */
    precisaRevisao: boolean('precisa_revisao').notNull().default(false),
    observacao: text('observacao'),

    criadoEm: timestamp('criado_em', { withTimezone: true }).notNull().defaultNow(),
    atualizadoEm: timestamp('atualizado_em', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    uniqCpf: unique('uq_funcionario_cpf').on(t.cpf),
    uniqFornecedor: unique('uq_funcionario_fornecedor').on(t.fornecedorId),
    uniqColaborador: unique('uq_funcionario_colaborador').on(t.colaboradorId),
    uniqUsuarioOperacao: unique('uq_funcionario_usuario_operacao').on(t.usuarioOperacaoId),
    filialAtivoIdx: index('idx_funcionario_filial_ativo').on(t.filialId, t.ativo),
    nomeIdx: index('idx_funcionario_nome').on(t.nome),
  }),
);

/** Filial ADICIONAL de quem circula entre lojas (ex: segunda na Prainha Bar,
 *  terça na Prainha Mar) — `funcionario.filialId` continua sendo a lotação
 *  principal (dona do cadastro pra fins de folha/relatório); esta tabela só
 *  soma onde a pessoa TAMBÉM aparece no roster de ponto. Uma pessoa, um
 *  rosto — nunca duplica o cadastro por loja. */
export const funcionarioFilialExtra = pgTable(
  'funcionario_filial_extra',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    funcionarioId: uuid('funcionario_id').notNull().references(() => funcionario.id, { onDelete: 'cascade' }),
    filialId: uuid('filial_id').notNull().references(() => filial.id, { onDelete: 'cascade' }),
    criadoEm: timestamp('criado_em', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    uniq: unique('uq_funcionario_filial_extra').on(t.funcionarioId, t.filialId),
    filialIdx: index('idx_funcionario_filial_extra_filial').on(t.filialId),
  }),
);

/** Mudança de regime/salário com data marcada (dono 20/10/2026: os
 *  intermitentes da escala base da Tabuará viram CLT em 01/11). O cadastro
 *  (funcionario.regime_salarial/salario_base) não tem data — trocar antes
 *  da hora estraga o VT da quinzena e o custo do mês. O cron
 *  /api/cron/regime-agendado aplica no dia `a_partir` e grava `aplicado_em`.
 *  Cancelar = `cancelado_em` antes de aplicar. */
export const funcionarioRegimeAgenda = pgTable(
  'funcionario_regime_agenda',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    funcionarioId: uuid('funcionario_id').notNull().references(() => funcionario.id, { onDelete: 'cascade' }),
    aPartir: date('a_partir').notNull(),
    /** 'clt_mensal' | 'intermitente_hora' */
    regimeSalarial: varchar('regime_salarial', { length: 20 }).notNull(),
    salarioBase: numeric('salario_base', { precision: 10, scale: 2 }),
    /** Como estava quando agendou (pra mostrar "de → para"). */
    regimeAnterior: varchar('regime_anterior', { length: 20 }),
    salarioAnterior: numeric('salario_anterior', { precision: 10, scale: 2 }),
    motivo: varchar('motivo', { length: 200 }),
    criadoEm: timestamp('criado_em', { withTimezone: true }).notNull().defaultNow(),
    criadoPor: varchar('criado_por', { length: 120 }),
    aplicadoEm: timestamp('aplicado_em', { withTimezone: true }),
    canceladoEm: timestamp('cancelado_em', { withTimezone: true }),
  },
  (t) => ({
    funcIdx: index('idx_funcionario_regime_agenda_func').on(t.funcionarioId),
  }),
);

/** Empréstimo consignado (Crédito do Trabalhador) do funcionário: a empresa
 *  desconta a parcela no contracheque e paga junto com a guia do FGTS (contador,
 *  04/12/2026). Uma linha por contrato. A folha do sistema desconta a parcela de
 *  `primeira_competencia` até `ultima_competencia` (vazia = até encerrar). Saiu
 *  da empresa: a quitação é do funcionário com a financeira. */
export const funcionarioConsignado = pgTable(
  'funcionario_consignado',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    funcionarioId: uuid('funcionario_id').notNull().references(() => funcionario.id, { onDelete: 'cascade' }),
    /** Número do contrato na financeira (aparece na rubrica do contracheque). */
    contrato: varchar('contrato', { length: 40 }).notNull(),
    valorParcela: numeric('valor_parcela', { precision: 10, scale: 2 }).notNull(),
    /** Rubrica que o contador usa (244, 9750...). */
    codigo: varchar('codigo', { length: 10 }),
    /** 'AAAA-MM' — primeiro e último mês de folha com desconto. */
    primeiraCompetencia: varchar('primeira_competencia', { length: 7 }).notNull(),
    ultimaCompetencia: varchar('ultima_competencia', { length: 7 }),
    observacao: varchar('observacao', { length: 200 }),
    criadoEm: timestamp('criado_em', { withTimezone: true }).notNull().defaultNow(),
    criadoPor: varchar('criado_por', { length: 120 }),
    encerradoEm: timestamp('encerrado_em', { withTimezone: true }),
    encerradoPor: varchar('encerrado_por', { length: 120 }),
  },
  (t) => ({
    funcIdx: index('idx_funcionario_consignado_func').on(t.funcionarioId),
  }),
);

/** Uma batida. APPEND-ONLY — toda mudança gera linha em
 *  ponto_batida_ajuste; exclusão é soft (excluida_em/excluida_por). */
export const pontoBatida = pgTable(
  'ponto_batida',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    filialId: uuid('filial_id').notNull().references(() => filial.id, { onDelete: 'cascade' }),
    funcionarioId: uuid('funcionario_id').notNull().references(() => funcionario.id, { onDelete: 'cascade' }),
    /** Instante real da batida. */
    quando: timestamp('quando', { withTimezone: true }).notNull(),
    /** Dia contábil BRT com virada configurável (default 05:00) — o bar
     *  fecha de madrugada, então uma batida de sábado 02h30 é de SEXTA. */
    diaOperacional: date('dia_operacional').notNull(),
    /** entrada | saida */
    tipo: varchar('tipo', { length: 10 }).notNull(),
    /** vendas_local | web | correcao */
    origem: varchar('origem', { length: 20 }).notNull().default('vendas_local'),
    /** id da linha na tabela local da loja — dedupe de reenvio. NULL em
     *  batidas criadas por correção manual na nuvem. */
    idLocal: bigint('id_local', { mode: 'number' }),
    dispositivo: varchar('dispositivo', { length: 120 }),
    loginLocal: varchar('login_local', { length: 60 }),
    excluidaEm: timestamp('excluida_em', { withTimezone: true }),
    excluidaPor: uuid('excluida_por'),
    recebidoEm: timestamp('recebido_em', { withTimezone: true }).notNull().defaultNow(),
    /** Só na batida pelo celular (origem 'celular', 24/10/2026): onde o GPS
     *  do aparelho disse que a pessoa estava, a precisão que ele informou e a
     *  distância até o ponto da casa (filial.ponto_lat/lng). */
    geoLat: numeric('geo_lat', { precision: 10, scale: 7 }),
    geoLng: numeric('geo_lng', { precision: 10, scale: 7 }),
    geoPrecisaoM: integer('geo_precisao_m'),
    geoDistanciaM: integer('geo_distancia_m'),
    /** Distância facial (face-api, x1000) da selfie pro rosto cadastrado. */
    faceDist: integer('face_dist'),
    /** Cerca geográfica (ponto_cerca) onde a batida do celular caiu; NULL =
     *  valeu pelo raio da casa. */
    geoCercaId: uuid('geo_cerca_id'),
  },
  (t) => ({
    /** Reenvio do lote da loja não duplica (mesma régua de cancelamento_item). */
    uniqLoja: unique('uq_ponto_batida_filial_local').on(t.filialId, t.idLocal),
    porDia: index('idx_ponto_batida_dia').on(t.filialId, t.diaOperacional),
    porPessoa: index('idx_ponto_batida_pessoa').on(t.funcionarioId, t.diaOperacional),
  }),
);

/** Ponto fora da escala (dono, 02/12/2026: "chegar antes ou depois, ele pode
 *  chegar, bate o ponto, mas o gerente tem que receber uma informação para
 *  poder liberar ou não"). Uma linha por pessoa/casa/dia operacional, criada
 *  quando a PRIMEIRA entrada do dia sai da escala: antes da hora ('cedo'),
 *  depois da hora ('atraso') ou em dia de folga ('folga'). A batida fica
 *  gravada; o gerente da casa recebe no WhatsApp e libera ou recusa.
 *  Enquanto pendente/recusado: cedo conta da hora da escala; folga conta 0;
 *  atraso só avisa (conta da chegada). status: pendente | liberado |
 *  recusado | troca (virou troca de turno no tablet). */
export const pontoPendenciaEscala = pgTable(
  'ponto_pendencia_escala',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    filialId: uuid('filial_id').notNull().references(() => filial.id, { onDelete: 'cascade' }),
    funcionarioId: uuid('funcionario_id').notNull().references(() => funcionario.id, { onDelete: 'cascade' }),
    dia: date('dia').notNull(),
    /** batida que gerou (a 1ª entrada do dia) */
    batidaId: uuid('batida_id'),
    quando: timestamp('quando', { withTimezone: true }).notNull(),
    /** cedo | atraso | folga */
    motivo: varchar('motivo', { length: 10 }).notNull(),
    /** hora de entrada da escala (HH:MM); NULL na folga */
    horaEscala: varchar('hora_escala', { length: 5 }),
    /** minutos antes (cedo) ou depois (atraso) da hora da escala */
    minutos: integer('minutos'),
    /** vendas_local | celular */
    origem: varchar('origem', { length: 20 }).notNull(),
    status: varchar('status', { length: 12 }).notNull().default('pendente'),
    /** link público /op/ponto-liberar/<token> e botão do WhatsApp */
    token: varchar('token', { length: 40 }).notNull(),
    decididoNome: varchar('decidido_nome', { length: 120 }),
    decididoPor: uuid('decidido_por'),
    decididoTelefone: varchar('decidido_telefone', { length: 20 }),
    decididoEm: timestamp('decidido_em', { withTimezone: true }),
    /** whatsapp | link | painel | troca */
    decididoVia: varchar('decidido_via', { length: 20 }),
    observacao: text('observacao'),
    notificadoEm: timestamp('notificado_em', { withTimezone: true }),
    notificacaoErro: text('notificacao_erro'),
    criadoEm: timestamp('criado_em', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    uniqDia: unique('uq_ponto_pendencia_escala_dia').on(t.funcionarioId, t.filialId, t.dia),
    uniqToken: unique('uq_ponto_pendencia_escala_token').on(t.token),
    porCasa: index('idx_ponto_pendencia_escala_casa').on(t.filialId, t.dia),
  }),
);

/** Ponto pelo celular (24/10/2026): TODA tentativa, aceita ou recusada —
 *  quem tentou de casa aparece pro gerente no /rh/ponto com a distância.
 *  resultado: aceita | fora_do_raio | gps_fraco | rosto | trava_semana |
 *  antes_da_hora | intervalo | sem_casa. */
export const pontoCelularTentativa = pgTable(
  'ponto_celular_tentativa',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    funcionarioId: uuid('funcionario_id').notNull().references(() => funcionario.id, { onDelete: 'cascade' }),
    /** Casa mais perto entre as da pessoa (NULL se nenhuma tem local marcado). */
    filialId: uuid('filial_id').references(() => filial.id, { onDelete: 'cascade' }),
    quando: timestamp('quando', { withTimezone: true }).notNull().defaultNow(),
    diaOperacional: date('dia_operacional').notNull(),
    tipo: varchar('tipo', { length: 10 }),
    resultado: varchar('resultado', { length: 20 }).notNull(),
    motivo: text('motivo'),
    lat: numeric('lat', { precision: 10, scale: 7 }),
    lng: numeric('lng', { precision: 10, scale: 7 }),
    precisaoM: integer('precisao_m'),
    distanciaM: integer('distancia_m'),
    faceDist: integer('face_dist'),
    batidaId: uuid('batida_id').references(() => pontoBatida.id, { onDelete: 'set null' }),
    userAgent: varchar('user_agent', { length: 300 }),
    /** Cerca onde caiu (aceita) ou a área mais perto (recusada). */
    cercaId: uuid('cerca_id'),
    /** Selfie da tentativa (25/10/2026): JPEG pequeno (~320px) tirado do
     *  vídeo na hora de bater — o gerente vê no /rh/ponto quem estava na
     *  câmera. NULL nas batidas de antes disso. */
    selfie: bytea('selfie'),
    selfieMime: varchar('selfie_mime', { length: 40 }),
  },
  (t) => ({
    porDia: index('idx_ponto_celular_tent_dia').on(t.filialId, t.diaOperacional),
    porPessoa: index('idx_ponto_celular_tent_pessoa').on(t.funcionarioId, t.quando),
  }),
);

/** Cerca geográfica do ponto pelo celular (24/10/2026): polígono desenhado
 *  no mapa em /rh/ponto. A batida vale se o GPS cai dentro do raio da casa OU
 *  dentro de uma cerca da casa que vale pra pessoa. funcionario_ids vazio/NULL
 *  = vale pra todos da casa; com ids = só pra eles (ex.: motoristas no
 *  estacionamento). folga_m = tolerância do GPS pra fora da linha.
 *  ativa=false em vez de apagar (as batidas guardam o geo_cerca_id). */
export const pontoCerca = pgTable(
  'ponto_cerca',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    filialId: uuid('filial_id').notNull().references(() => filial.id, { onDelete: 'cascade' }),
    nome: varchar('nome', { length: 80 }).notNull(),
    /** [[lat, lng], ...] — 3 vértices ou mais, na ordem do desenho. */
    pontos: jsonb('pontos').$type<[number, number][]>().notNull(),
    folgaM: integer('folga_m').notNull().default(20),
    funcionarioIds: uuid('funcionario_ids').array(),
    ativa: boolean('ativa').notNull().default(true),
    criadoPor: uuid('criado_por'),
    criadoEm: timestamp('criado_em', { withTimezone: true }).notNull().defaultNow(),
    atualizadoEm: timestamp('atualizado_em', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    porFilial: index('idx_ponto_cerca_filial').on(t.filialId),
  }),
);

/** Trilha de auditoria: 1 linha por inclusão/alteração/exclusão manual.
 *  justificativa é NOT NULL de propósito — RH sempre vai precisar disso. */
export const pontoBatidaAjuste = pgTable(
  'ponto_batida_ajuste',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    filialId: uuid('filial_id').notNull().references(() => filial.id, { onDelete: 'cascade' }),
    funcionarioId: uuid('funcionario_id').notNull().references(() => funcionario.id, { onDelete: 'cascade' }),
    /** NULL quando acao='inclusao' e a batida ainda não existia. */
    batidaId: uuid('batida_id').references(() => pontoBatida.id, { onDelete: 'set null' }),
    dia: date('dia').notNull(),
    /** inclusao | alteracao | exclusao */
    acao: varchar('acao', { length: 12 }).notNull(),
    valorAntes: jsonb('valor_antes'),
    valorDepois: jsonb('valor_depois'),
    justificativa: text('justificativa').notNull(),
    usuarioId: uuid('usuario_id').notNull(),
    criadoEm: timestamp('criado_em', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ porDia: index('idx_ponto_ajuste_dia').on(t.filialId, t.dia) }),
);

/** Rollup DERIVADO do dia — cache reconstruível a partir de ponto_batida,
 *  nunca fonte de verdade. Existe pra a tela de gestão ler rápido e pra a
 *  projeção em folha_horas ser um passo idempotente e re-executável. */
export const pontoDia = pgTable(
  'ponto_dia',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    filialId: uuid('filial_id').notNull().references(() => filial.id, { onDelete: 'cascade' }),
    funcionarioId: uuid('funcionario_id').notNull().references(() => funcionario.id, { onDelete: 'cascade' }),
    dia: date('dia').notNull(),
    totalMin: integer('total_min').notNull().default(0),
    /** ok | incompleto (bateu entrada sem saída) | ajustado */
    status: varchar('status', { length: 12 }).notNull().default('ok'),
    /** [{ entrada, saida, min }] — pares fechados, pro tooltip da tela. */
    pares: jsonb('pares'),
    calculadoEm: timestamp('calculado_em', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ uniq: unique('uq_ponto_dia').on(t.filialId, t.funcionarioId, t.dia) }),
);
