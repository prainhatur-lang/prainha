// Junta, por CPF, as horas do mês pra folha calculada pelo sistema
// (lib/rh/folha-mensal.ts): o Stelanto (stelanto_dia) era o relógio oficial
// até a troca (Mar 28/09, Bar e Tabuará 01/10/2026) e vale no dia em que tem
// hora; nos outros dias, o ponto próprio (ponto_batida). No fim de setembro
// os dois rodaram juntos e o ponto novo ainda tinha batida faltando.
// Soma todas as linhas de funcionário com o mesmo CPF (quem trabalha em mais
// de uma casa).

import { db, schema } from '@concilia/db';
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, lte } from 'drizzle-orm';
import { calcularDia, faltaIntervalo, minutosDoDia, minutosNoturnos, type Batida } from './calcular-ponto';
import { COTA_SALARIO_FAMILIA, TETO_SALARIO_FAMILIA, type DiaHoras } from './folha-mensal';
import { cotasDosFilhos } from './salario-familia';
import { batidasPelaEscala, pendenciasEscalaPorChave } from './ponto-escala';

/** Salário mínimo 2026 (base da quebra de caixa do intermitente). */
const SALARIO_MINIMO_2026 = 1621;

export async function horasDoMesPorCpf(cpfs: string[], ini: string, fim: string): Promise<Map<string, DiaHoras[]>> {
  const saida = new Map<string, DiaHoras[]>();
  if (cpfs.length === 0) return saida;

  const funcs = await db
    .select({ id: schema.funcionario.id, cpf: schema.funcionario.cpf, intervaloPre: schema.funcionario.intervaloPreAssinalado })
    .from(schema.funcionario)
    .where(inArray(schema.funcionario.cpf, cpfs));
  const cpfDoFunc = new Map(funcs.map((f) => [f.id, f.cpf as string]));
  // Intervalo pré-assinalado (07/11/2026): desconta 30 min em vez de pendente.
  const preIntervalo = new Set(funcs.filter((f) => f.intervaloPre).map((f) => f.id));

  // Ponto: pareia por funcionário + casa + dia, depois soma no CPF + dia.
  const ponto = new Map<string, { min: number; noturnoMin: number }>();
  if (funcs.length) {
    const batidas = await db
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
          inArray(schema.pontoBatida.funcionarioId, funcs.map((f) => f.id)),
          gte(schema.pontoBatida.diaOperacional, ini),
          lte(schema.pontoBatida.diaOperacional, fim),
          isNull(schema.pontoBatida.excluidaEm),
        ),
      );
    const grupos = new Map<string, Batida[]>();
    for (const b of batidas) {
      const k = `${b.funcionarioId}|${b.filialId}|${b.dia}`;
      const lista = grupos.get(k) ?? [];
      lista.push({ quando: b.quando, tipo: b.tipo === 'saida' ? 'saida' : 'entrada' });
      grupos.set(k, lista);
    }
    // Ponto fora da escala (02/12/2026): sem liberação do gerente, conta pela escala.
    const pendEscala = await pendenciasEscalaPorChave(funcs.map((f) => f.id), ini, fim);
    for (const [k, lista] of grupos) {
      const [funcId, , dia] = k.split('|');
      const calc = calcularDia(batidasPelaEscala(dia, lista, pendEscala.get(k)));
      if (calc.totalMin <= 0) continue;
      // Intervalo obrigatório (03/11/2026): dia > 6h sem intervalo batido fica
      // pendente — não paga até o gestor lançar o intervalo em /rh/ponto.
      const pre = preIntervalo.has(funcId);
      if (faltaIntervalo(dia, calc, pre)) continue;
      const kk = `${cpfDoFunc.get(funcId)}|${dia}`;
      const atual = ponto.get(kk) ?? { min: 0, noturnoMin: 0 };
      atual.min += minutosDoDia(dia, calc, pre);
      atual.noturnoMin += minutosNoturnos(calc.pares).reais;
      ponto.set(kk, atual);
    }
  }

  // Stelanto: horas antes do ponto próprio.
  const stelanto = new Map<string, { min: number; noturnoMin: number }>();
  const dias = await db
    .select({
      cpf: schema.stelantoColaborador.cpf,
      dia: schema.stelantoDia.dia,
      trabalhadoSeg: schema.stelantoDia.trabalhadoSeg,
      noturnoSeg: schema.stelantoDia.noturnoSeg,
    })
    .from(schema.stelantoDia)
    .innerJoin(schema.stelantoColaborador, eq(schema.stelantoColaborador.id, schema.stelantoDia.colaboradorId))
    .where(
      and(
        inArray(schema.stelantoColaborador.cpf, cpfs),
        gte(schema.stelantoDia.dia, ini),
        lte(schema.stelantoDia.dia, fim),
      ),
    );
  for (const d of dias) {
    if (!d.cpf || d.trabalhadoSeg <= 0) continue;
    const kk = `${d.cpf}|${d.dia}`;
    const atual = stelanto.get(kk) ?? { min: 0, noturnoMin: 0 };
    atual.min += d.trabalhadoSeg / 60;
    atual.noturnoMin += d.noturnoSeg / 60;
    stelanto.set(kk, atual);
  }

  const chaves = new Set([...ponto.keys(), ...stelanto.keys()]);
  for (const kk of chaves) {
    const [cpf, dia] = kk.split('|');
    const p = ponto.get(kk);
    const s = stelanto.get(kk);
    const d: DiaHoras = s
      ? { dia, min: s.min, noturnoMin: s.noturnoMin, fonte: 'stelanto' }
      : { dia, min: p!.min, noturnoMin: p!.noturnoMin, fonte: 'ponto' };
    const lista = saida.get(cpf) ?? [];
    lista.push(d);
    saida.set(cpf, lista);
  }
  for (const lista of saida.values()) lista.sort((a, b) => a.dia.localeCompare(b.dia));
  return saida;
}

/**
 * Salário-família por CPF: cotas e valor da cota da folha do contador mais
 * recente antes da competência (rubrica 995). O sistema não sabe quantos
 * filhos cada um tem; o contador sabe. Quem tem os filhos marcados na ficha
 * (funcionario.filhos_salario_familia) segue pela ficha.
 */
export async function salarioFamiliaPorCpf(
  cpfs: string[],
  comp: string,
): Promise<Map<string, { cotas: number; valorCota: number; origem?: 'ficha' | 'cadastro' }>> {
  const saida = new Map<string, { cotas: number; valorCota: number; origem?: 'ficha' | 'cadastro' }>();
  if (cpfs.length === 0) return saida;
  const linhas = await db
    .select({ cpf: schema.folhaContador.cpf, competencia: schema.folhaContador.competencia, rubricas: schema.folhaContador.rubricas })
    .from(schema.folhaContador)
    .where(and(lt(schema.folhaContador.competencia, comp), inArray(schema.folhaContador.cpf, cpfs)))
    .orderBy(desc(schema.folhaContador.competencia));
  const vistos = new Set<string>();
  const alvo = new Set(cpfs);
  const comFolhaDoContador = new Set<string>();
  for (const l of linhas) {
    const cpf = String(l.cpf ?? '').replace(/\D/g, '');
    if (alvo.has(cpf)) comFolhaDoContador.add(cpf);
    if (!alvo.has(cpf) || vistos.has(cpf)) continue;
    const rubricas = (l.rubricas as { codigo: string; tipo?: string; referencia: number; valor: number }[] | null) ?? [];
    const r = rubricas.find((x) => x.codigo === '995');
    if (r && r.referencia > 0 && r.valor > 0) {
      vistos.add(cpf);
      saida.set(cpf, { cotas: r.referencia, valorCota: Math.round((r.valor / r.referencia) * 100) / 100 });
      continue;
    }
    // Folha sem a rubrica 995: se foi porque a remuneração daquele mês passou do
    // teto, a pessoa continua tendo as cotas e vale a folha anterior (dono
    // 04/12/2026, caso Adenilson Leandro, Tabuará: out/2026 acima do teto, sem
    // 995, e novembro saiu sem salário-família). Abaixo do teto e sem 995, o
    // contador parou de pagar: segue sem cota, como antes.
    const remuneracao = rubricas
      .filter((x) => x.tipo === 'P' && x.codigo !== '995' && x.codigo !== '9441')
      .reduce((t, x) => t + (Number(x.valor) || 0), 0);
    if (remuneracao <= TETO_SALARIO_FAMILIA) vistos.add(cpf);
  }

  // Quem nunca teve folha do contador (admitido no mês) não tem de onde copiar a
  // rubrica 995, e a folha saía sem salário-família (dono 04/12/2026, caso
  // Liliane Santos, Bar: entrou em 09/11/2026 com uma filha de 5 anos na ficha).
  // Pra esses, as cotas vêm dos filhos informados na ficha de admissão: cada
  // nascimento com menos de 14 anos no mês é uma cota. Quem já tem folha do
  // contador segue pela 995, como antes.
  const semFolha = cpfs.filter((c) => !comFolhaDoContador.has(c));
  if (semFolha.length > 0) {
    const fichas = await db
      .select({ cpf: schema.funcionario.cpf, dados: schema.funcionario.dadosRegistro })
      .from(schema.funcionario)
      .where(inArray(schema.funcionario.cpf, semFolha));
    let valorCota = COTA_SALARIO_FAMILIA;
    const ultima = [...saida.values()][0];
    if (ultima) valorCota = ultima.valorCota;
    for (const f of fichas) {
      const cpf = String(f.cpf ?? '').replace(/\D/g, '');
      if (!cpf || saida.has(cpf)) continue;
      const texto = (f.dados as { pessoais?: { dependentes?: string } } | null)?.pessoais?.dependentes ?? '';
      const cotas = filhosAte14NaFicha(texto, comp);
      if (cotas > 0) saida.set(cpf, { cotas, valorCota, origem: 'ficha' });
    }
  }

  // Filhos marcados na ficha do funcionário (dono 04/12/2026): quem tem a lista
  // preenchida segue por ela, tenha ou não a rubrica 995 do contador — cada
  // filho com menos de 14 anos no mês (ou inválido) é uma cota; lista vazia =
  // sem cota. Quem não tem nada marcado (nulo) segue como estava acima.
  const marcados = await db
    .select({ cpf: schema.funcionario.cpf, filhos: schema.funcionario.filhosSalarioFamilia })
    .from(schema.funcionario)
    .where(and(inArray(schema.funcionario.cpf, cpfs), isNotNull(schema.funcionario.filhosSalarioFamilia)));
  if (marcados.length > 0) {
    const cotaConhecida = [...saida.values()].find((v) => v.valorCota > 0)?.valorCota ?? COTA_SALARIO_FAMILIA;
    for (const f of marcados) {
      const cpf = String(f.cpf ?? '').replace(/\D/g, '');
      if (!cpf || !Array.isArray(f.filhos)) continue;
      const cotas = cotasDosFilhos(f.filhos, comp);
      const valorCota = saida.get(cpf)?.valorCota ?? cotaConhecida;
      if (cotas > 0) saida.set(cpf, { cotas, valorCota, origem: 'cadastro' });
      else saida.delete(cpf);
    }
  }
  return saida;
}

/**
 * Conta os filhos com menos de 14 anos no mês da competência, lendo as datas de
 * nascimento do campo livre "Filhos ou dependentes" da ficha de admissão
 * (ex.: "Melina Santos /25/06/2021"). Sem data não conta: não dá pra saber a idade.
 */
export function filhosAte14NaFicha(texto: string, comp: string): number {
  const inicioMes = `${comp}-01`;
  let n = 0;
  for (const m of String(texto ?? '').matchAll(/(\d{1,2})\s*[\/.\-]\s*(\d{1,2})\s*[\/.\-]\s*(\d{4}|\d{2})/g)) {
    const dia = Number(m[1]);
    const mes = Number(m[2]);
    let ano = Number(m[3]);
    if (m[3].length === 2) ano += 2000;
    if (dia < 1 || dia > 31 || mes < 1 || mes > 12) continue;
    const nasc = `${ano}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
    const faz14 = `${ano + 14}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
    if (nasc <= `${comp}-31` && faz14 > inicioMes) n++;
  }
  return n;
}

/**
 * Ajuda de custo por CPF (rubricas "AJUDA DE CUSTO", ex. 202 e 213) da folha do
 * contador mais recente antes da competência. É valor fixo combinado, faz parte
 * da folha oficial e o ponto não diz quanto é (03/11/2026). Fora do INSS/FGTS.
 */
export async function ajudaCustoPorCpf(
  cpfs: string[],
  comp: string,
): Promise<Map<string, { codigo: string; descricao: string; valor: number }[]>> {
  const saida = new Map<string, { codigo: string; descricao: string; valor: number }[]>();
  if (cpfs.length === 0) return saida;
  const linhas = await db
    .select({ cpf: schema.folhaContador.cpf, rubricas: schema.folhaContador.rubricas })
    .from(schema.folhaContador)
    .where(and(lt(schema.folhaContador.competencia, comp), inArray(schema.folhaContador.cpf, cpfs)))
    .orderBy(desc(schema.folhaContador.competencia));
  const vistos = new Set<string>();
  const alvo = new Set(cpfs);
  for (const l of linhas) {
    const cpf = String(l.cpf ?? '').replace(/\D/g, '');
    if (!alvo.has(cpf) || vistos.has(cpf)) continue;
    vistos.add(cpf);
    const rs = ((l.rubricas as { codigo: string; descricao: string; tipo: string; valor: number }[] | null) ?? []).filter(
      (x) => x.tipo === 'P' && x.valor > 0 && /AJUDA\s+DE\s+CUSTO/i.test(x.descricao ?? ''),
    );
    if (rs.length) saida.set(cpf, rs.map((x) => ({ codigo: x.codigo, descricao: x.descricao, valor: x.valor })));
  }
  // Valor marcado na ficha (funcionario.ajuda_custo) vale no lugar do contador:
  // quem entrou há pouco não tem folha anterior de onde copiar (04/12/2026).
  // Zero = sem ajuda de custo; nulo = segue o contador, como sempre foi.
  const daFicha = await db
    .select({ cpf: schema.funcionario.cpf, valor: schema.funcionario.ajudaCusto })
    .from(schema.funcionario)
    .where(and(inArray(schema.funcionario.cpf, cpfs), isNotNull(schema.funcionario.ajudaCusto)));
  for (const l of daFicha) {
    if (!l.cpf) continue;
    const v = Number(l.valor);
    if (!(v > 0)) {
      saida.delete(l.cpf);
      continue;
    }
    const antes = saida.get(l.cpf)?.[0];
    saida.set(l.cpf, [{ codigo: antes?.codigo ?? '202', descricao: antes?.descricao ?? 'AJUDA DE CUSTO', valor: v }]);
  }
  return saida;
}

/**
 * Plano de saúde por CPF (desconto "PLANO DE SAUDE", ex. 8111) da última folha
 * do contador antes da competência. Valor fixo do mês (dono 09/11/2026: Yago e
 * Márcia saíam sem o desconto na nossa folha).
 */
export async function planoSaudePorCpf(
  cpfs: string[],
  comp: string,
): Promise<Map<string, { codigo: string; descricao: string; valor: number }[]>> {
  const saida = new Map<string, { codigo: string; descricao: string; valor: number }[]>();
  if (cpfs.length === 0) return saida;
  const linhas = await db
    .select({ cpf: schema.folhaContador.cpf, rubricas: schema.folhaContador.rubricas })
    .from(schema.folhaContador)
    .where(and(lt(schema.folhaContador.competencia, comp), inArray(schema.folhaContador.cpf, cpfs)))
    .orderBy(desc(schema.folhaContador.competencia));
  const vistos = new Set<string>();
  const alvo = new Set(cpfs);
  for (const l of linhas) {
    const cpf = String(l.cpf ?? '').replace(/\D/g, '');
    if (!alvo.has(cpf) || vistos.has(cpf)) continue;
    vistos.add(cpf);
    const rs = ((l.rubricas as { codigo: string; descricao: string; tipo: string; valor: number }[] | null) ?? []).filter(
      (x) => x.tipo === 'D' && x.valor > 0 && /PLANO\s+(DE\s+)?SA[UÚ]DE/i.test(x.descricao ?? ''),
    );
    if (rs.length) saida.set(cpf, rs.map((x) => ({ codigo: x.codigo, descricao: x.descricao, valor: x.valor })));
  }
  return saida;
}

/**
 * Empréstimo consignado (Crédito do Trabalhador) por CPF: as parcelas do mês
 * vêm do NOSSO cadastro (funcionario_consignado, lançado na ficha), não da folha
 * do contador — a do mês ainda não chegou quando a nossa folha é paga (Mar,
 * 11/2026: dois contratos descontados só no contracheque do contador). Vale da
 * primeira à última competência do contrato (sem última = até encerrar). Mesmo
 * contrato em dois cadastros do mesmo CPF conta uma vez.
 */
export async function consignadoPorCpf(
  cpfs: string[],
  comp: string,
): Promise<Map<string, { codigo: string; descricao: string; valor: number }[]>> {
  const saida = new Map<string, { codigo: string; descricao: string; valor: number }[]>();
  if (cpfs.length === 0) return saida;
  const C = schema.funcionarioConsignado;
  const linhas = await db
    .select({
      cpf: schema.funcionario.cpf,
      contrato: C.contrato,
      valor: C.valorParcela,
      codigo: C.codigo,
      primeira: C.primeiraCompetencia,
      ultima: C.ultimaCompetencia,
    })
    .from(C)
    .innerJoin(schema.funcionario, eq(schema.funcionario.id, C.funcionarioId))
    .where(inArray(schema.funcionario.cpf, cpfs))
    .orderBy(C.criadoEm);
  const vistos = new Set<string>();
  for (const l of linhas) {
    const cpf = String(l.cpf ?? '').replace(/\D/g, '');
    const valor = Number(l.valor);
    if (!cpf || !(valor > 0)) continue;
    if (l.primeira > comp || (l.ultima && l.ultima < comp)) continue;
    const chave = `${cpf}|${l.contrato}`;
    if (vistos.has(chave)) continue;
    vistos.add(chave);
    const lista = saida.get(cpf) ?? [];
    lista.push({ codigo: l.codigo || '244', descricao: `DESC. EMP. CRED. TRAB Nº ${l.contrato}`, valor });
    saida.set(cpf, lista);
  }
  return saida;
}

/**
 * Quebra de caixa por CPF (rubrica "QUEBRA DE CAIXA", ex. 221 CLT e 8907
 * intermitente) da última folha do contador antes da competência. Referência
 * é o % (6); no intermitente o contador paga valor fixo (6% do mínimo).
 */
// Parcela da diferença de salários da CCT (rubrica 8294 "PARCELA DIFERENCA DE
// SALARIOS"): o contador paga em parcelas mês a mês. Lê só da folha do contador
// do MESMO mês — assim não repete no mês seguinte (10/11/2026, caso Cláudio na
// Lelis: a parcela de out/2026 ficou fora da nossa folha).
export async function diferencaSalarialPorCpf(
  cpfs: string[],
  comp: string,
): Promise<Map<string, { codigo: string; descricao: string; valor: number }[]>> {
  const saida = new Map<string, { codigo: string; descricao: string; valor: number }[]>();
  if (cpfs.length === 0) return saida;
  const linhas = await db
    .select({ cpf: schema.folhaContador.cpf, rubricas: schema.folhaContador.rubricas })
    .from(schema.folhaContador)
    .where(and(eq(schema.folhaContador.competencia, comp), inArray(schema.folhaContador.cpf, cpfs)));
  for (const l of linhas) {
    const cpf = String(l.cpf ?? '').replace(/\D/g, '');
    if (!cpf || saida.has(cpf)) continue;
    const rs = ((l.rubricas as { codigo: string; descricao: string; tipo: string; valor: number }[] | null) ?? [])
      .filter((x) => x.tipo === 'P' && Number(x.valor) > 0 && /PARCELA\s+DIFEREN/i.test(x.descricao ?? ''))
      .map((x) => ({ codigo: x.codigo, descricao: x.descricao, valor: Number(x.valor) }));
    if (rs.length > 0) saida.set(cpf, rs);
  }
  return saida;
}

export async function quebraCaixaPorCpf(
  cpfs: string[],
  comp: string,
): Promise<Map<string, { codigo: string; descricao: string; referencia: number; valor: number }>> {
  const saida = new Map<string, { codigo: string; descricao: string; referencia: number; valor: number }>();
  if (cpfs.length === 0) return saida;
  const linhas = await db
    .select({ cpf: schema.folhaContador.cpf, rubricas: schema.folhaContador.rubricas })
    .from(schema.folhaContador)
    .where(and(lt(schema.folhaContador.competencia, comp), inArray(schema.folhaContador.cpf, cpfs)))
    .orderBy(desc(schema.folhaContador.competencia));
  const vistos = new Set<string>();
  const alvo = new Set(cpfs);
  for (const l of linhas) {
    const cpf = String(l.cpf ?? '').replace(/\D/g, '');
    if (!alvo.has(cpf) || vistos.has(cpf)) continue;
    vistos.add(cpf);
    const r = ((l.rubricas as { codigo: string; descricao: string; referencia?: number; tipo: string; valor: number }[] | null) ?? []).find(
      (x) => x.tipo === 'P' && x.valor > 0 && /QUEBRA\s+DE\s+CAIXA/i.test(x.descricao ?? ''),
    );
    if (r) saida.set(cpf, { codigo: r.codigo, descricao: r.descricao, referencia: Number(r.referencia) || 0, valor: Number(r.valor) });
  }
  // Sem folha do contador (dono 06/11/2026: "esquece o contador ... tem que ter
  // a quebra de caixa, quem for de caixa"): quem tem "caixa" no cargo do
  // cadastro recebe 6% — CLT sobre os dias pagos, intermitente 6% do salário
  // mínimo (o mesmo que o contador pagava: Arleide 100,20, Matheus 97,26).
  const faltam = cpfs.filter((c) => !saida.has(c));
  if (faltam.length > 0) {
    const caixas = await db
      .select({ cpf: schema.funcionario.cpf, cargo: schema.funcionario.cargo, cargoRegistro: schema.funcionario.cargoRegistro })
      .from(schema.funcionario)
      .where(inArray(schema.funcionario.cpf, faltam));
    for (const f of caixas) {
      const cpf = f.cpf ?? '';
      if (!cpf || saida.has(cpf)) continue;
      if (!/caixa/i.test(`${f.cargo ?? ''} ${f.cargoRegistro ?? ''}`)) continue;
      saida.set(cpf, { codigo: '221', descricao: 'QUEBRA DE CAIXA', referencia: 6, valor: Math.round(SALARIO_MINIMO_2026 * 6) / 100 });
    }
  }
  return saida;
}

/**
 * Minutos do mês por CPF e por casa — pra dividir o custo de quem trabalha em
 * mais de uma casa (rateio da E.B. pelas horas). Mesma regra de
 * horasDoMesPorCpf: no dia em que o Stelanto tem hora vale ele (casa = equipe
 * do Stelanto); nos outros, o ponto próprio. Conta o dia mesmo sem intervalo
 * batido: aqui importa ONDE a pessoa trabalhou, não se o dia já está liberado.
 */
export async function minutosPorCasaDoMes(cpfs: string[], ini: string, fim: string): Promise<Map<string, Map<string, number>>> {
  const saida = new Map<string, Map<string, number>>();
  if (cpfs.length === 0) return saida;
  // chave cpf|dia → casa → minutos
  const doPonto = new Map<string, Map<string, number>>();
  const doStelanto = new Map<string, Map<string, number>>();
  const somar = (m: Map<string, Map<string, number>>, k: string, filialId: string, min: number) => {
    const c = m.get(k) ?? new Map<string, number>();
    c.set(filialId, (c.get(filialId) ?? 0) + min);
    m.set(k, c);
  };

  const funcs = await db
    .select({ id: schema.funcionario.id, cpf: schema.funcionario.cpf })
    .from(schema.funcionario)
    .where(inArray(schema.funcionario.cpf, cpfs));
  if (funcs.length) {
    const cpfDoFunc = new Map(funcs.map((f) => [f.id, f.cpf as string]));
    const batidas = await db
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
          inArray(schema.pontoBatida.funcionarioId, funcs.map((f) => f.id)),
          gte(schema.pontoBatida.diaOperacional, ini),
          lte(schema.pontoBatida.diaOperacional, fim),
          isNull(schema.pontoBatida.excluidaEm),
        ),
      );
    const grupos = new Map<string, Batida[]>();
    for (const b of batidas) {
      const k = `${b.funcionarioId}|${b.filialId}|${b.dia}`;
      const lista = grupos.get(k) ?? [];
      lista.push({ quando: b.quando, tipo: b.tipo === 'saida' ? 'saida' : 'entrada' });
      grupos.set(k, lista);
    }
    for (const [k, lista] of grupos) {
      const [funcId, filialId, dia] = k.split('|') as [string, string, string];
      const min = calcularDia(lista).totalMin;
      const cpf = cpfDoFunc.get(funcId);
      if (min > 0 && cpf) somar(doPonto, `${cpf}|${dia}`, filialId, min);
    }
  }

  const dias = await db
    .select({
      cpf: schema.stelantoColaborador.cpf,
      filialId: schema.stelantoColaborador.filialId,
      dia: schema.stelantoDia.dia,
      trabalhadoSeg: schema.stelantoDia.trabalhadoSeg,
    })
    .from(schema.stelantoDia)
    .innerJoin(schema.stelantoColaborador, eq(schema.stelantoColaborador.id, schema.stelantoDia.colaboradorId))
    .where(
      and(
        inArray(schema.stelantoColaborador.cpf, cpfs),
        gte(schema.stelantoDia.dia, ini),
        lte(schema.stelantoDia.dia, fim),
      ),
    );
  for (const d of dias) {
    if (!d.cpf || !d.filialId || d.trabalhadoSeg <= 0) continue;
    somar(doStelanto, `${d.cpf}|${d.dia}`, d.filialId, d.trabalhadoSeg / 60);
  }

  for (const k of new Set([...doPonto.keys(), ...doStelanto.keys()])) {
    const cpf = k.split('|')[0]!;
    const casas = doStelanto.get(k) ?? doPonto.get(k)!;
    const porCasa = saida.get(cpf) ?? new Map<string, number>();
    for (const [filialId, min] of casas) porCasa.set(filialId, (porCasa.get(filialId) ?? 0) + min);
    saida.set(cpf, porCasa);
  }
  return saida;
}

/**
 * Atestados (funcionario_atestado, não cancelados) por CPF que tocam o mês — busca
 * desde 60 dias antes pra saber em que dia do afastamento o mês começa (16º dia em
 * diante = INSS). Soma as casas do mesmo CPF.
 */
export async function afastamentosPorCpf(
  cpfs: string[],
  ini: string,
  fim: string,
): Promise<Map<string, { inicio: string; fim: string; inss?: boolean }[]>> {
  const saida = new Map<string, { inicio: string; fim: string; inss?: boolean }[]>();
  if (cpfs.length === 0) return saida;
  const [a, m, d] = ini.split('-').map(Number);
  const desde = new Date(Date.UTC(a!, m! - 1, d! - 60)).toISOString().slice(0, 10);
  const linhas = await db
    .select({ cpf: schema.funcionario.cpf, inicio: schema.funcionarioAtestado.dataInicio, fim: schema.funcionarioAtestado.dataFim, origem: schema.funcionarioAtestado.origem })
    .from(schema.funcionarioAtestado)
    .innerJoin(schema.funcionario, eq(schema.funcionario.id, schema.funcionarioAtestado.funcionarioId))
    .where(
      and(
        inArray(schema.funcionario.cpf, cpfs),
        isNull(schema.funcionarioAtestado.canceladoEm),
        lte(schema.funcionarioAtestado.dataInicio, fim),
        gte(schema.funcionarioAtestado.dataFim, desde),
      ),
    );
  for (const l of linhas) {
    if (!l.cpf) continue;
    const lista = saida.get(l.cpf) ?? [];
    // origem 'inss' = benefício do INSS informado pelo dono: conta como INSS desde o 1º dia.
    lista.push(l.origem === 'inss' ? { inicio: l.inicio, fim: l.fim, inss: true } : { inicio: l.inicio, fim: l.fim });
    saida.set(l.cpf, lista);
  }
  return saida;
}

// Trava do pagamento em dobro (dono 10/11/2026): quem foi registrado com "diária
// até" (fornecedor_folha.diarista_ate, papel funcionário) recebe DIÁRIA na folha
// semanal pelos dias até essa data. A folha mensal começava na admissão do
// cadastro e pagava os mesmos dias de novo (out/2026 na Mar: José Santos Alves
// 474,69, Manuel Luiz 437,87, Nicollas 127,82). Aqui sai, por CPF, o primeiro
// dia que a folha mensal pode pagar: o dia seguinte à maior "diária até" entre
// os cadastros de folha semanal daquele CPF (todas as casas).
export async function inicioAposDiariaPorCpf(cpfs: string[]): Promise<Map<string, string>> {
  const saida = new Map<string, string>();
  if (cpfs.length === 0) return saida;
  const linhas = await db
    .select({ cpf: schema.fornecedor.cnpjOuCpf, ate: schema.fornecedorFolha.diaristaAte })
    .from(schema.fornecedorFolha)
    .innerJoin(schema.fornecedor, eq(schema.fornecedor.id, schema.fornecedorFolha.fornecedorId))
    .where(and(inArray(schema.fornecedor.cnpjOuCpf, cpfs), eq(schema.fornecedorFolha.papel, 'funcionario')));
  for (const l of linhas) {
    if (!l.cpf || !l.ate) continue;
    const d = new Date(`${l.ate}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 1);
    const seguinte = d.toISOString().slice(0, 10);
    const atual = saida.get(l.cpf);
    if (!atual || seguinte > atual) saida.set(l.cpf, seguinte);
  }
  return saida;
}

/** Admissão que vale pra folha mensal: a do cadastro ou o dia seguinte à "diária até", o que for mais tarde. */
export function admissaoNaFolha(admissao: string | null, aposDiaria: string | null | undefined): string | null {
  if (!aposDiaria) return admissao;
  return !admissao || aposDiaria > admissao ? aposDiaria : admissao;
}
