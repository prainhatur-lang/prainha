// Conta do banco de horas de uma casa (linhas da tela /rh/banco-horas).
// Saiu de dentro da página em 19/11/2026, sem mudar a conta, pra tela e o
// relatório diário usarem a mesma (aviso do prazo do banco: alerta aos 4 meses, limite 6).
import { db, schema } from '@concilia/db';
import { and, asc, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm';
import { calcularDia, faltaIntervalo, minutosDoDia } from '@/lib/rh/calcular-ponto';
import { idsIntervaloPreAssinalado } from '@/lib/rh/intervalo-pre';
import { pontoProprioDesde } from '@/lib/rh/ponto-vigencia';
import { somarDias } from '@/lib/rh/dia-operacional';
import {
  MIN_DIA_ESCALA_MES,
  idadeDoBanco,
  jornadaNoDia,
  minutosPrevistos,
  type EventoBanco,
  type VigenciaJornada,
} from '@/lib/rh/banco-horas';
import { atestadosNoPeriodo, diasDeAtestado } from '@/lib/rh/atestado';
import { trocasForaDaEscala } from '@/lib/rh/troca-folga';
import { batidasPelaEscala, pendenciasEscalaPorChave } from '@/lib/rh/ponto-escala';
import type { LinhaPessoa, TipoPessoa } from '@/app/rh/banco-horas/manager';

function mesAnterior(ym: string): string {
  const [a, m] = ym.split('-').map(Number);
  return m === 1 ? `${a - 1}-12` : `${a}-${String(m - 1).padStart(2, '0')}`;
}
function ultimoDiaMes(ym: string): string {
  const [a, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(a, m, 0)).getUTCDate();
  return `${ym}-${String(d).padStart(2, '0')}`;
}

/** Tudo que a tela do banco de horas mostra de uma casa. `mesPedido` = 'AAAA-MM' do seletor.
 *  `opts.funcionarioId` (TRCT, 30/11/2026): só essa pessoa, mesmo já desligada
 *  (inativa) — a conta é a mesma. Sem ele, a lista dos ativos da casa, como sempre. */
export async function montarBancoHoras(
  filialId: string,
  hoje: string,
  mesPedido?: string | null,
  opts?: { funcionarioId?: string },
) {
  const virada = pontoProprioDesde(filialId);

  // Banco de horas é do contrato: aparece na casa do cadastro (lotação principal).
  const funcionarios = await db
    .select({
      id: schema.funcionario.id,
      nome: schema.funcionario.nome,
      cargo: schema.funcionario.cargo,
      regime: schema.funcionario.regimeSalarial,
      dataAdmissao: schema.funcionario.dataAdmissao,
      empresaRegistro: schema.funcionario.empresaRegistro,
      cnpjRegistro: schema.funcionario.cnpjRegistro,
      matriculaFolha: schema.funcionario.matriculaFolha,
      fornecedorId: schema.funcionario.fornecedorId,
    })
    .from(schema.funcionario)
    .where(
      opts?.funcionarioId
        ? and(eq(schema.funcionario.filialId, filialId), eq(schema.funcionario.id, opts.funcionarioId))
        : and(eq(schema.funcionario.filialId, filialId), eq(schema.funcionario.ativo, true)),
    )
    .orderBy(asc(schema.funcionario.nome));
  const ids = funcionarios.map((f) => f.id);

  const jornadas = await db
    .select({
      id: schema.rhJornada.id,
      nome: schema.rhJornada.nome,
      tipo: schema.rhJornada.tipo,
      minSeg: schema.rhJornada.minSeg,
      minTer: schema.rhJornada.minTer,
      minQua: schema.rhJornada.minQua,
      minQui: schema.rhJornada.minQui,
      minSex: schema.rhJornada.minSex,
      minSab: schema.rhJornada.minSab,
      minDom: schema.rhJornada.minDom,
      origem: schema.rhJornada.origem,
      // "rh_jornada"."id" por extenso: em select de uma tabela só o drizzle
      // escreve a coluna sem o nome da tabela, e "id" solto é ambíguo aqui dentro.
      pessoas: sql<number>`(SELECT count(DISTINCT fj.funcionario_id)::int FROM funcionario_jornada fj
        JOIN funcionario f ON f.id = fj.funcionario_id AND f.ativo
        WHERE fj.jornada_id = "rh_jornada"."id"
          AND fj.vigente_desde = (SELECT max(x.vigente_desde) FROM funcionario_jornada x
            WHERE x.funcionario_id = fj.funcionario_id AND x.vigente_desde <= ${hoje}::date))`,
    })
    .from(schema.rhJornada)
    .where(eq(schema.rhJornada.ativo, true))
    .orderBy(asc(schema.rhJornada.tipo), asc(schema.rhJornada.nome));
  const jornadaPorId = new Map(jornadas.map((j) => [j.id, j]));

  // Escala do mês (/rh/escala-mensal): dia → folga. Quem não tem jornada usa
  // ela (30/10/2026, pedido do dono): CLT mensal conta 7h20 por dia de trabalho;
  // intermitente só passa a aparecer na lista dos intermitentes.
  const escalaRows = ids.length
    ? await db
        .select({
          funcionarioId: schema.rhEscalaDia.funcionarioId,
          dia: schema.rhEscalaDia.dia,
          folga: schema.rhEscalaDia.folga,
        })
        .from(schema.rhEscalaDia)
        .where(inArray(schema.rhEscalaDia.funcionarioId, ids))
    : [];
  const escalaPorPessoa = new Map<string, Map<string, boolean>>();
  for (const e of escalaRows) {
    const m = escalaPorPessoa.get(e.funcionarioId) ?? new Map<string, boolean>();
    m.set(e.dia, e.folga);
    escalaPorPessoa.set(e.funcionarioId, m);
  }
  // Troca de folga do tablet ainda fora da escala (05/11/2026): vale o dia trocado.
  const trocasFora = await trocasForaDaEscala(ids, '2000-01-01', '2100-12-31').catch((e) => {
    console.error('[banco-horas] trocas de folga:', e);
    return new Map<string, Map<string, boolean>>();
  });
  for (const [fid, dias] of trocasFora) {
    const m = escalaPorPessoa.get(fid) ?? new Map<string, boolean>();
    for (const [dia, folga] of dias) m.set(dia, folga);
    escalaPorPessoa.set(fid, m);
  }

  const [vigRows, lancRows, batidas] = ids.length
    ? await Promise.all([
        db
          .select({
            funcionarioId: schema.funcionarioJornada.funcionarioId,
            jornadaId: schema.funcionarioJornada.jornadaId,
            vigenteDesde: schema.funcionarioJornada.vigenteDesde,
          })
          .from(schema.funcionarioJornada)
          .where(inArray(schema.funcionarioJornada.funcionarioId, ids)),
        db
          .select({
            id: schema.bancoHorasLancamento.id,
            funcionarioId: schema.bancoHorasLancamento.funcionarioId,
            dia: schema.bancoHorasLancamento.dia,
            minutos: schema.bancoHorasLancamento.minutos,
            tipo: schema.bancoHorasLancamento.tipo,
            origem: schema.bancoHorasLancamento.origem,
            descricao: schema.bancoHorasLancamento.descricao,
          })
          .from(schema.bancoHorasLancamento)
          .where(inArray(schema.bancoHorasLancamento.funcionarioId, ids))
          .orderBy(asc(schema.bancoHorasLancamento.dia), asc(schema.bancoHorasLancamento.criadoEm)),
        // Ponto próprio da virada até ONTEM (hoje ainda está em andamento), em
        // qualquer casa: quem circula entre lojas soma as horas de todas.
        db
          .select({
            funcionarioId: schema.pontoBatida.funcionarioId,
            filialId: schema.pontoBatida.filialId,
            dia: schema.pontoBatida.diaOperacional,
            quando: schema.pontoBatida.quando,
            tipo: schema.pontoBatida.tipo,
          })
          .from(schema.pontoBatida)
          .where(
            and(
              inArray(schema.pontoBatida.funcionarioId, ids),
              gte(schema.pontoBatida.diaOperacional, virada),
              lt(schema.pontoBatida.diaOperacional, hoje),
              isNull(schema.pontoBatida.excluidaEm),
            ),
          ),
      ])
    : [[], [], []];

  // funcionario|dia -> { min trabalhados, tem batida incompleta }
  const porCasaDia = new Map<string, { quando: Date; tipo: 'entrada' | 'saida' }[]>();
  for (const b of batidas) {
    const k = `${b.funcionarioId}|${b.dia}|${b.filialId}`;
    const lista = porCasaDia.get(k) ?? [];
    lista.push({ quando: b.quando, tipo: b.tipo as 'entrada' | 'saida' });
    porCasaDia.set(k, lista);
  }
  const trabalhado = new Map<string, { min: number; incompleto: boolean; semIntervalo?: boolean }>();
  // Intervalo pré-assinalado (07/11/2026): desconta 30 min em vez de pendente.
  const preIntervalo = await idsIntervaloPreAssinalado(ids);
  // Ponto fora da escala (02/12/2026): sem liberação do gerente, conta pela escala.
  const pendEscala = await pendenciasEscalaPorChave(ids, virada, hoje);
  for (const [k, lista] of porCasaDia) {
    const [fid, dia, casaId] = k.split('|');
    const calc = calcularDia(batidasPelaEscala(dia, lista, pendEscala.get(`${fid}|${casaId}|${dia}`)));
    const chave = `${fid}|${dia}`;
    const at = trabalhado.get(chave) ?? { min: 0, incompleto: false };
    // Intervalo obrigatório (03/11/2026): dia > 6h sem intervalo fica pendente (0).
    const pre = preIntervalo.has(fid);
    if (faltaIntervalo(dia, calc, pre)) at.semIntervalo = true;
    else at.min += minutosDoDia(dia, calc, pre);
    if (calc.status === 'incompleto' || calc.orfas > 0) at.incompleto = true;
    trabalhado.set(chave, at);
  }

  const ontem = somarDias(hoje, -1);
  // Meses que dá pra ver: da virada até o mês atual (mais novo primeiro).
  const meses: string[] = [];
  for (let m = hoje.slice(0, 7); m >= virada.slice(0, 7); m = mesAnterior(m)) meses.push(m);
  const mesSel = mesPedido && meses.includes(mesPedido) ? mesPedido : null;
  const mesIni = mesSel ? `${mesSel}-01` : null;
  const mesFim = mesSel ? (ultimoDiaMes(mesSel) < ontem ? ultimoDiaMes(mesSel) : ontem) : null;
  // Atestado (21/10/2026): o dia coberto conta como cumprido — abona o que
  // faltou pra jornada. A lista mostra o último ano e os que ainda vão vir.
  const atestados = await atestadosNoPeriodo(ids, somarDias(hoje, -365), somarDias(hoje, 60));
  const diaAtestado = diasDeAtestado(atestados, virada, ontem);
  // Tipo de cada pessoa pro filtro (pedido do dono 05/11/2026). Mesma regra do
  // filtro do /rh/ponto/relatorio: registrado = contracheque na folha do
  // contador ou registro no cadastro; vínculo "Intermitente" separa intermitente
  // de CLT; 12x36 pelo nome da jornada; diarista pelo papel na folha.
  const fornIds = funcionarios.map((f) => f.fornecedorId).filter((x): x is string => !!x);
  const [folhaRows, papelRows] = ids.length
    ? await Promise.all([
        db
          .select({ funcionarioId: schema.folhaContador.funcionarioId, competencia: schema.folhaContador.competencia, vinculo: schema.folhaContador.vinculo })
          .from(schema.folhaContador)
          .where(and(inArray(schema.folhaContador.funcionarioId, ids), isNull(schema.folhaContador.demitidoEm))),
        fornIds.length
          ? db
              .select({ fornecedorId: schema.fornecedorFolha.fornecedorId, papel: schema.fornecedorFolha.papel })
              .from(schema.fornecedorFolha)
              .where(inArray(schema.fornecedorFolha.fornecedorId, fornIds))
          : Promise.resolve([]),
      ])
    : [[], []];
  const vinculoPor = new Map<string, { competencia: string; vinculo: string | null }>();
  for (const r of folhaRows) {
    if (!r.funcionarioId) continue;
    const at = vinculoPor.get(r.funcionarioId);
    if (!at || r.competencia > at.competencia) vinculoPor.set(r.funcionarioId, { competencia: r.competencia, vinculo: r.vinculo });
  }
  const papelPor = new Map(papelRows.map((r) => [r.fornecedorId, r.papel]));

  const linhas: LinhaPessoa[] = funcionarios.map((f) => {
    const vigencias: VigenciaJornada[] = vigRows
      .filter((v) => v.funcionarioId === f.id)
      .flatMap((v) => {
        const j = jornadaPorId.get(v.jornadaId);
        return j ? [{ ...j, jornadaId: j.id, vigenteDesde: v.vigenteDesde }] : [];
      });
    const atual = jornadaNoDia(vigencias, hoje);
    // Sem jornada nenhuma + escala do mês salva → a escala do mês faz o papel dela.
    const escalaMes = vigencias.length === 0 ? (escalaPorPessoa.get(f.id) ?? null) : null;
    const diasEscala = escalaMes ? [...escalaMes.keys()].sort() : [];
    const usaEscalaMes =
      escalaMes != null && diasEscala.length > 0 && (f.regime === 'clt_mensal' || f.regime === 'intermitente_hora');
    const escalaFixa = usaEscalaMes && f.regime === 'clt_mensal';
    const lancamentos = lancRows.filter((l) => l.funcionarioId === f.id);
    const inicial = lancamentos.find((l) => l.tipo === 'saldo_inicial') ?? null;
    const acertosMin = lancamentos.filter((l) => l.tipo !== 'saldo_inicial').reduce((s, l) => s + l.minutos, 0);
    // Saldo NEGATIVO que veio do Stelanto sem o dono conferir e sem ajuste que o
    // zere: não pode custar dinheiro a ninguém (dono 09/12/2026, "não pode haver
    // esse tipo de erro jamais" — o Gabriel, da Mar, perdeu 2 dias e 2 DSR porque o
    // Stelanto contou −23h50 de antes da admissão e de dias sem batida da equipe
    // inteira na troca de ponto). A folha e o TRCT tiram esse valor antes de ver
    // se o banco cobre a falta; a tela avisa.
    const stelantoPendenteMin =
      inicial &&
      inicial.origem === 'stelanto' &&
      inicial.minutos < 0 &&
      !/conferido/i.test(inicial.descricao ?? '') &&
      !lancamentos.some((l) => l.tipo !== 'saldo_inicial' && l.minutos === -inicial.minutos)
        ? inicial.minutos
        : 0;

    // A conta começa na virada, na primeira escala ou na admissão — o que vier por último.
    const primeiraVigencia = vigencias.map((v) => v.vigenteDesde).sort()[0] ?? null;
    let inicio = virada;
    if (primeiraVigencia && primeiraVigencia > inicio) inicio = primeiraVigencia;
    if (usaEscalaMes && diasEscala[0] > inicio) inicio = diasEscala[0];
    if (f.dataAdmissao && f.dataAdmissao > inicio) inicio = f.dataAdmissao;

    let previstoMin = 0;
    let trabalhadoMin = 0;
    // Só o que foi batido DEPOIS que a escala passou a valer entra no banco:
    // hora de antes não tem previsto pra comparar e viraria crédito inteiro.
    let trabalhadoNaContaMin = 0;
    let semBatidaDias = 0;
    let semBatidaMin = 0;
    let incompletos = 0;
    let semIntervaloDias = 0;
    let abonadoMin = 0;
    let atestadoDias = 0;
    // Mês escolhido: o que mexeu no banco antes do mês e dentro dele.
    const m = { antes: 0, prev: 0, trab: 0, trabTotal: 0, abon: 0, semBatidaDias: 0, semBatidaMin: 0 };
    const semBatidaLista: { dia: string; min: number }[] = [];
    const noMes = (dia: string) => mesIni != null && dia >= mesIni && dia <= mesFim!;
    // Norma do banco (19/11/2026, limite 6 meses, alerta aos 4): o que cada dia somou ou tirou.
    const eventos: EventoBanco[] = [];
    for (let dia = virada; dia <= ontem; dia = somarDias(dia, 1)) {
      const t = trabalhado.get(`${f.id}|${dia}`);
      if (t && noMes(dia)) m.trabTotal += t.min;
      if (t) {
        trabalhadoMin += t.min;
        if (t.incompleto) incompletos++;
        if (t.semIntervalo) semIntervaloDias++;
      }
      if (dia < inicio) continue;
      const j = jornadaNoDia(vigencias, dia);
      // Dia em que a jornada era intermitente (ex.: virou CLT no meio do caminho)
      // foi pago por hora: não entra no banco (05/11/2026, caso Antonio Ferreira).
      const trabConta = t && j?.tipo !== 'intermitente' ? t.min : 0;
      trabalhadoNaContaMin += trabConta;
      const prev = j
        ? minutosPrevistos(j, dia)
        : escalaFixa && escalaMes!.get(dia) === false
          ? MIN_DIA_ESCALA_MES
          : 0;
      previstoMin += prev;
      // atestado guardado "sem abonar" (abona=false) segue a conta normal do dia
      const atest = diaAtestado.get(`${f.id}|${dia}`);
      const abonaHoje = atest && atest.abona !== false ? (prev > 0 ? Math.max(prev - (t?.min ?? 0), 0) : 0) : 0;
      if (trabConta + abonaHoje - prev !== 0) eventos.push({ dia, min: trabConta + abonaHoje - prev });
      if (mesIni && dia < mesIni) m.antes += trabConta + abonaHoje - prev;
      else if (noMes(dia)) {
        m.trab += trabConta;
        m.prev += prev;
        m.abon += abonaHoje;
        if (!(atest && atest.abona !== false) && prev > 0 && !t) {
          m.semBatidaDias++;
          m.semBatidaMin += prev;
          semBatidaLista.push({ dia, min: prev });
        }
      }
      if (atest && atest.abona !== false) {
        atestadoDias++;
        abonadoMin += abonaHoje;
        continue;
      }
      if (prev > 0 && !t) {
        semBatidaDias++;
        semBatidaMin += prev;
      }
    }

    const temBanco = atual?.tipo === 'fixa' || escalaFixa;
    const diasTrabEscala = usaEscalaMes ? diasEscala.filter((d) => escalaMes!.get(d) === false).length : 0;
    const movimentoMin = temBanco ? trabalhadoNaContaMin + abonadoMin - previstoMin : 0;
    // Saldo no começo e no fim do mês escolhido: saldo do Stelanto + acertos com
    // data até ali + o que o ponto somou até ali (mesma conta do "Saldo hoje").
    const acertosAte = (lim: string, incluso: boolean) =>
      lancamentos
        .filter((l) => l.tipo !== 'saldo_inicial' && (incluso ? l.dia <= lim : l.dia < lim))
        .reduce((s, l) => s + l.minutos, 0);
    const mes =
      mesIni && mesFim
        ? (() => {
            const ini = inicial?.minutos ?? 0;
            const acertosMes = acertosAte(mesFim, true) - acertosAte(mesIni, false);
            const movMes = temBanco ? m.trab + m.abon - m.prev : 0;
            const saldoAntesMin = ini + acertosAte(mesIni, false) + (temBanco ? m.antes : 0);
            return {
              ini: mesIni,
              fim: mesFim,
              saldoAntesMin,
              acertosMin: acertosMes,
              previstoMin: m.prev,
              trabalhadoMin: temBanco ? m.trab : m.trabTotal,
              abonadoMin: temBanco ? m.abon : 0,
              semBatidaDias: m.semBatidaDias,
              semBatidaMin: m.semBatidaMin,
              ...(opts?.funcionarioId ? { semBatidaLista } : {}),
              movimentoMin: movMes,
              saldoFimMin: saldoAntesMin + acertosMes + movMes,
            };
          })()
        : null;
    const folhaC = vinculoPor.get(f.id);
    const registrado = !!folhaC || !!(f.empresaRegistro || f.cnpjRegistro || f.matriculaFolha);
    const tipoPessoa: TipoPessoa = /12\s*x\s*36/i.test(atual?.nome ?? '')
      ? '12x36'
      : registrado
        ? folhaC
          ? /intermit/i.test(folhaC.vinculo ?? '') ? 'intermitente' : 'clt'
          : atual?.tipo === 'intermitente' || (atual?.tipo !== 'fixa' && f.regime === 'intermitente_hora')
            ? 'intermitente'
            : 'clt'
        : f.fornecedorId && papelPor.get(f.fornecedorId) === 'diarista'
          ? 'diarista'
          : 'outros';
    return {
      id: f.id,
      nome: f.nome,
      cargo: f.cargo,
      regime: f.regime,
      tipoPessoa,
      jornadaId: atual?.jornadaId ?? null,
      jornadaNome: atual?.nome ?? (usaEscalaMes ? 'Escala do mês' : null),
      jornadaTipo: atual?.tipo ?? (usaEscalaMes ? (escalaFixa ? 'fixa' : 'intermitente') : null),
      jornadaDesde: atual?.vigenteDesde ?? (usaEscalaMes ? diasEscala[0] : null),
      escalaMes: usaEscalaMes
        ? { desde: diasEscala[0], ate: diasEscala[diasEscala.length - 1], diasTrabalho: diasTrabEscala, folgas: diasEscala.length - diasTrabEscala }
        : null,
      inicialMin: inicial?.minutos ?? null,
      inicialDia: inicial?.dia ?? null,
      inicialDescricao: inicial?.descricao ?? null,
      stelantoPendenteMin,
      acertosMin,
      contaDesde: inicio,
      previstoMin,
      trabalhadoMin: temBanco ? trabalhadoNaContaMin : trabalhadoMin,
      semBatidaDias,
      semBatidaMin,
      incompletos,
      semIntervaloDias,
      abonadoMin: temBanco ? abonadoMin : 0,
      atestadoDias,
      atestados: atestados
        .filter((a) => a.funcionarioId === f.id)
        .map((a) => ({
          id: a.id,
          dataInicio: a.dataInicio,
          dataFim: a.dataFim,
          descricao: a.descricao,
          arquivoNome: a.arquivoNome,
          temArquivo: a.temArquivo,
          abona: a.abona,
          origem: a.origem,
        })),
      movimentoMin,
      prazo: temBanco
        ? idadeDoBanco(
            [
              ...(inicial ? [{ dia: inicial.dia ?? inicio, min: inicial.minutos }] : []),
              ...lancamentos.filter((l) => l.tipo !== 'saldo_inicial').map((l) => ({ dia: l.dia, min: l.minutos })),
              ...eventos,
            ],
            hoje,
          )
        : null,
      mes,
      saldoMin: (inicial?.minutos ?? 0) + acertosMin + movimentoMin,
      lancamentos: lancamentos.map((l) => ({
        id: l.id,
        dia: l.dia,
        minutos: l.minutos,
        tipo: l.tipo,
        descricao: l.descricao,
      })),
    };
  });

  return { virada, jornadas, linhas, meses, mesSel };
}
