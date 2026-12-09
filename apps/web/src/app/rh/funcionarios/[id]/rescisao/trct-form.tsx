'use client';

import { useEffect, useMemo, useRef, useState, Fragment } from 'react';
import {
  AVISO_LABEL,
  CAUSA_AFASTAMENTO,
  CODIGO_AFASTAMENTO,
  TIPO_LABEL,
  calcularTrct,
  somarDiasYmd,
  tipoEhExperiencia,
  tipoTemAviso,
  type AvisoPrevio,
  type ExtraTrct,
  type MesIntermitenteTrct,
  type TipoRescisao,
} from '@/lib/rh/trct';
import type { FaltasDoPonto } from '@/lib/rh/trct-faltas';
import { TETO_SALARIO_FAMILIA, diasDsr, type FolhaCalc } from '@/lib/rh/folha-mensal';
import { conferirComContracheque } from '@/lib/rh/trct-contracheque';
import { abaterFaltasNoBanco, valorHoraExtra50, type BancoTrct } from '@/lib/rh/trct-banco-conta';
import { fmtHoras, fmtSaldo } from '@/lib/rh/banco-horas';

interface Pessoa {
  nascimento: string | null;
  nome: string;
  cpf: string | null;
  endereco: string | null;
  cargo: string | null;
  cbo: string | null;
  matricula: string | null;
  empresa: string;
  cnpj: string | null;
  casa: string;
  regime: string | null;
  motivo: string | null;
}

const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const fmtData = (iso: string | null | undefined) => (iso ? iso.split('-').reverse().join('/') : '—');
const fmtCpf = (c: string | null) => {
  const d = (c ?? '').replace(/\D/g, '');
  return d.length === 11 ? `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}` : c || '—';
};
const fmtCnpj = (c: string | null) => {
  const d = (c ?? '').replace(/\D/g, '');
  return d.length === 14 ? `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12)}` : c || '—';
};
const fmtCep = (c: string) => {
  const d = (c ?? '').replace(/\D/g, '');
  return d.length === 8 ? `${d.slice(0, 2)}.${d.slice(2, 5)}-${d.slice(5)}` : c;
};
const fmtValor = (v: number) => v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

interface Empregador {
  endereco: string;
  bairro: string;
  municipio: string;
  uf: string;
  cep: string;
  cnae: string;
}

/** Campos do TRCT oficial que o cadastro não tem (PIS, CTPS, mãe...). Ficam
 *  guardados neste navegador por funcionário. Vazio = o sistema preenche. */
interface DadosTermo {
  pis: string;
  ctps: string;
  mae: string;
  nascimento: string;
  endereco: string;
  bairro: string;
  municipio: string;
  uf: string;
  cep: string;
  empEndereco: string;
  empBairro: string;
  empMunicipio: string;
  empUf: string;
  empCep: string;
  cnae: string;
  tomador: string;
  codSindical: string;
  entidadeSindical: string;
  categoria: string;
  pensaoTrct: string;
  pensaoFgts: string;
  tipoContrato: string;
  dataAviso: string;
  remAnterior: string;
  salFamilia: string;
  pagamento: string;
  preposto: string;
  prepostoCargo: string;
}

const CONTRATO_INDETERMINADO = '1. Contrato de trabalho por prazo indeterminado';
const CONTRATO_EXPERIENCIA =
  '3. Contrato de trabalho por prazo determinado sem cláusula assecuratória de direito recíproco de rescisão antecipada';
const num = (s: string) => {
  const n = Number(String(s).replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
};

function diasEntre(a: string, b: string) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}

// Intermitente não tem prazo estipulado (CLT art. 443 §3º): não é contrato de
// experiência e os arts. 479/480 não valem pra ele. Ver "Normas trabalhistas".
function tipoSugerido(
  admissao: string,
  afastamento: string,
  motivo: string | null,
  temCarta = false,
  intermitente = false,
): TipoRescisao {
  const m = (motivo ?? '').toLowerCase();
  const dias = admissao && afastamento ? diasEntre(admissao, afastamento) + 1 : 999;
  const pedido = temCarta || m.includes('pedido') || m.includes('pediu');
  if (dias <= 90 && !intermitente) return pedido ? 'experiencia_empregado' : 'experiencia_empregador';
  if (m.includes('justa')) return 'justa_causa';
  if (m.includes('acordo')) return 'acordo';
  return pedido ? 'pedido_demissao' : 'sem_justa_causa';
}

export function TrctForm(props: {
  funcionarioId: string;
  empregador: Empregador;
  pessoa: Pessoa;
  inicial: {
    salario: number;
    admissao: string;
    /** Virou CLT mensal depois de intermitente: 13º e férias contam daqui. null = da admissão. */
    inicioAvos?: string | null;
    afastamento: string;
    noturno: number;
    /** O mesmo noturno aberto em adicional (25), hora reduzida (219) e reflexos no DSR (250+854). */
    noturnoPartes?: { adicional: number; reduzida: number; dsr: number } | null;
    /** Feriados do mês da saída (pro reflexo das horas extras no DSR). */
    feriadosMes?: string[];
    /** CLT mensal: a hora extra do 56.1 leva reflexo no DSR (campo 59). */
    reflexoDsrExtras?: boolean;
    /** Hora extra e noturno de cada mês anterior ao da saída (pra média do 13º, férias e aviso). null = não se aplica. */
    variaveisMeses?: { comp: string; valor: number; fonte: 'contracheque' | 'ponto'; detalhe: string }[] | null;
    /** Intermitente: o mês da saída pela folha (horas do ponto). null = conta antiga pelo salário. */
    mesIntermitente?: MesIntermitenteTrct | null;
    /** Outros proventos do mês na folha do intermitente (feriado, ajuda de custo...): lançar à mão. */
    mesIntermitenteOutros?: string[];
    /** Contracheque do mês da saída (mesmas entradas do recibo). Obrigatório conferir o termo com ele (dono 09/12/2026). */
    contrachequeSaida?: FolhaCalc | null;
    salFamilia: { cotas: number; valorCota: number } | null;
    faltasPonto: FaltasDoPonto | null;
    /** 13º do ano da saída em contas a pagar: o pago abate no termo; o aberto vira aviso. */
    decimo?: { pago: number; aberto: number } | null;
    /** Banco de horas até a saída; null = a pessoa não tem banco. */
    bancoHoras?: BancoTrct | null;
    /** Carta de pedido de demissão subida na ficha. */
    cartaPedido?: { nome: string } | null;
  };
}) {
  const { pessoa, inicial, empregador } = props;
  const chave = `trct-dados:${props.funcionarioId}`;
  const [dados, setDados] = useState<DadosTermo>({
    pis: '',
    ctps: '',
    mae: '',
    nascimento: pessoa.nascimento ?? '',
    endereco: pessoa.endereco ?? '',
    bairro: '',
    municipio: 'ARACAJU',
    uf: 'SE',
    cep: '',
    empEndereco: empregador.endereco,
    empBairro: empregador.bairro,
    empMunicipio: empregador.municipio,
    empUf: empregador.uf,
    empCep: empregador.cep,
    cnae: empregador.cnae,
    tomador: '',
    codSindical: '',
    entidadeSindical: '',
    categoria: '01 - Empregado',
    pensaoTrct: '0,00',
    pensaoFgts: '0,00',
    tipoContrato: '',
    dataAviso: '',
    remAnterior: '',
    salFamilia: '',
    pagamento: '',
    preposto: 'ELISON VIEIRA SANTOS DO BOMFIM',
    prepostoCargo: 'SOCIO',
  });
  const [carregou, setCarregou] = useState(false);
  useEffect(() => {
    try {
      const salvo = window.localStorage.getItem(chave);
      if (salvo) setDados((d) => ({ ...d, ...(JSON.parse(salvo) as Partial<DadosTermo>) }));
    } catch {
      /* sem armazenamento: segue com o padrão */
    }
    setCarregou(true);
  }, [chave]);
  useEffect(() => {
    if (!carregou) return;
    try {
      window.localStorage.setItem(chave, JSON.stringify(dados));
    } catch {
      /* ignora */
    }
  }, [carregou, chave, dados]);
  const setD = (k: keyof DadosTermo) => (e: { target: { value: string } }) => setDados((d) => ({ ...d, [k]: e.target.value }));
  // Com vírgula: o campo lê o ponto como milhar (1799.78 virava 179.978).
  const [salario, setSalario] = useState(String(inicial.salario || '').replace('.', ','));
  const [admissao, setAdmissao] = useState(inicial.admissao);
  const [inicioAvos, setInicioAvos] = useState(inicial.inicioAvos ?? '');
  const [afastamento, setAfastamento] = useState(inicial.afastamento);
  const intermitente = pessoa.regime === 'intermitente_hora';
  const [tipo, setTipo] = useState<TipoRescisao>(
    tipoSugerido(inicial.admissao, inicial.afastamento, pessoa.motivo, !!inicial.cartaPedido, intermitente),
  );
  const [aviso, setAviso] = useState<AvisoPrevio>('indenizado');
  // Contrato de experiência de 45 dias (o padrão da E.B.): fim = admissão + 44.
  const [fimExp, setFimExp] = useState(inicial.admissao ? somarDiasYmd(inicial.admissao, 44) : '');
  // Com a carta de pedido na ficha já vem marcado (é como o contador faz); dá pra desmarcar.
  const [art480, setArt480] = useState(!!inicial.cartaPedido && !intermitente);
  const [feriasVenc, setFeriasVenc] = useState('0');
  const [adiant13, setAdiant13] = useState(inicial.decimo && inicial.decimo.pago > 0 ? inicial.decimo.pago.toFixed(2).replace('.', ',') : '');
  const [dependentes, setDependentes] = useState('0');
  const [saldoFgts, setSaldoFgts] = useState('');
  // Faltas: já vêm do ponto (dias sem batida fora da folga e sem atestado).
  const [fp, setFp] = useState<FaltasDoPonto | null>(inicial.faltasPonto);
  // Banco de horas (dono 30/11/2026): quem tem banco abate as faltas nele e leva
  // o saldo que sobra pro 56.1. Liga sozinho (menos 12x36) e dá pra desligar;
  // quem não tem banco fica com as faltas do ponto, como sempre.
  const [banco, setBanco] = useState<BancoTrct | null>(inicial.bancoHoras ?? null);
  const [usarBanco, setUsarBanco] = useState<boolean | null>(null);
  const usarBancoRef = useRef<boolean | null>(null);
  const [valor561, setValor561] = useState('');
  const bancoVale = (b: BancoTrct | null, escolha: boolean | null) => !!b && (escolha ?? !b.doze36);
  const [abatimentoInicial] = useState(() => {
    const b = inicial.bancoHoras ?? null;
    return b && bancoVale(b, null) ? abaterFaltasNoBanco(inicial.faltasPonto, b) : null;
  });
  const [faltas, setFaltas] = useState(String((abatimentoInicial ?? inicial.faltasPonto)?.faltas ?? 0));
  const [dsrPerdidos, setDsrPerdidos] = useState(String((abatimentoInicial ?? inicial.faltasPonto)?.dsr ?? 0));
  const [buscandoFaltas, setBuscandoFaltas] = useState(false);
  // Mudou a data de saída na tela: busca as faltas do ponto de novo (o
  // servidor só calculou pra data do cadastro, ou hoje se ainda está ativo).
  useEffect(() => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(afastamento) || afastamento === (inicial.faltasPonto?.ate ?? inicial.afastamento)) return;
    let vivo = true;
    const t = setTimeout(async () => {
      setBuscandoFaltas(true);
      try {
        const r = await fetch(`/api/rh/funcionario/${props.funcionarioId}/trct-faltas?afastamento=${afastamento}`);
        const j = (await r.json()) as { faltas?: FaltasDoPonto | null; banco?: BancoTrct | null };
        if (!vivo || !r.ok) return;
        const novo = j.faltas ?? null;
        setFp(novo);
        const b = j.banco ?? null;
        setBanco(b);
        const ab = b && bancoVale(b, usarBancoRef.current) ? abaterFaltasNoBanco(novo, b) : null;
        setFaltas(String((ab ?? novo)?.faltas ?? 0));
        setDsrPerdidos(String((ab ?? novo)?.dsr ?? 0));
      } catch {
        /* sem rede: fica o que está na tela */
      } finally {
        if (vivo) setBuscandoFaltas(false);
      }
    }, 400);
    return () => {
      vivo = false;
      clearTimeout(t);
    };
  }, [afastamento, props.funcionarioId, inicial.afastamento, inicial.faltasPonto]);
  const bancoLigado = bancoVale(banco, usarBanco);
  const abatimento = useMemo(() => (banco ? abaterFaltasNoBanco(fp, banco) : null), [fp, banco]);
  // Ligar/desligar repõe as faltas: ligado = só as que o banco não cobre.
  function alternarBanco(ligar: boolean) {
    setUsarBanco(ligar);
    usarBancoRef.current = ligar;
    const base = ligar && abatimento ? abatimento : fp;
    setFaltas(String(base?.faltas ?? 0));
    setDsrPerdidos(String(base?.dsr ?? 0));
  }
  const [faltasFerias, setFaltasFerias] = useState('');
  // Médias de hora extra e noturno no 13º, férias, 1/3 e aviso: ligadas por padrão.
  const [mediasLigadas, setMediasLigadas] = useState(true);
  const [extras, setExtras] = useState<{ descricao: string; valor: string; tipo: 'P' | 'D'; tributavel: boolean; codigo?: string }[]>(
    inicial.noturnoPartes && inicial.noturno > 0
      ? [
          { descricao: 'Adicional noturno 20% do mês (ponto)', valor: inicial.noturnoPartes.adicional, codigo: '55' as string | undefined },
          { descricao: 'Hora noturna reduzida — 7min30 por hora (ponto)', valor: inicial.noturnoPartes.reduzida, codigo: undefined },
          { descricao: 'Reflexo do noturno no DSR (ponto)', valor: inicial.noturnoPartes.dsr, codigo: '59' },
        ]
          .filter((x) => x.valor > 0)
          .map((x) => ({ descricao: x.descricao, valor: x.valor.toFixed(2).replace('.', ','), tipo: 'P' as const, tributavel: true, codigo: x.codigo }))
      : inicial.noturno > 0
      ? [{ descricao: 'Adicional noturno e reflexos do mês (ponto)', valor: inicial.noturno.toFixed(2).replace('.', ','), tipo: 'P', tributavel: true, codigo: '55' }]
      : [],
  );

  // Salário-família automático: cotas da folha do contador, proporcional aos dias do mês.
  const diasMesSaida = useMemo(() => {
    if (!admissao || !afastamento) return 30;
    const [a, m, d] = afastamento.split('-').map(Number);
    const ini = `${a}-${String(m).padStart(2, '0')}-01`;
    const de = admissao > ini ? admissao : ini;
    const ultimo = new Date(Date.UTC(a, m, 0)).getUTCDate();
    if (de === ini && d === ultimo) return 30;
    return Math.max(0, Math.min(30, diasEntre(de, afastamento) + 1));
  }, [admissao, afastamento]);
  // 56.1 pelo banco: automático, ou o valor digitado na caixa.
  const valor561Auto = bancoLigado && abatimento ? valorHoraExtra50(num(salario) || 0, abatimento.extraMin) : 0;
  const valor561Banco = bancoLigado ? (valor561.trim() ? num(valor561) || 0 : valor561Auto) : 0;
  const horas561 = bancoLigado && abatimento && abatimento.extraMin > 0 ? fmtHoras(abatimento.extraMin) : '';
  // Reflexo da hora extra no DSR (dono 02/12/2026): valor das horas ÷ dias úteis ×
  // dias não úteis (domingos e feriados), contados só até o dia da saída.
  const dsrSaida = useMemo(
    () => (inicial.reflexoDsrExtras && afastamento ? diasDsr(afastamento.slice(0, 7), inicial.feriadosMes ?? [], afastamento) : null),
    [inicial.reflexoDsrExtras, inicial.feriadosMes, afastamento],
  );
  const reflexoDsr561 =
    dsrSaida && dsrSaida.uteis > 0 && valor561Banco > 0
      ? Math.round(((valor561Banco * dsrSaida.descanso) / dsrSaida.uteis) * 100) / 100
      : 0;
  const outro561 = extras.some((e) => e.tipo === 'P' && e.codigo === '56.1' && num(e.valor) > 0);
  // Teto do salário-família (norma trabalhista, dono 19/11/2026): remuneração
  // mensal acima de TETO_SALARIO_FAMILIA não recebe. Aqui a remuneração é o
  // salário do mês cheio + os proventos tributáveis lançados (noturno etc.).
  // Só zera o valor AUTOMÁTICO; o que for digitado no campo 62 continua valendo.
  const remuneracaoSalFamilia =
    num(salario) + extras.reduce((t, e) => t + (e.tipo === 'P' && e.tributavel ? num(e.valor) || 0 : 0), 0) + valor561Banco + reflexoDsr561;
  const salFamiliaPassaTeto = remuneracaoSalFamilia > TETO_SALARIO_FAMILIA;
  const salFamiliaAuto = inicial.salFamilia && !salFamiliaPassaTeto
    ? Math.round(inicial.salFamilia.cotas * inicial.salFamilia.valorCota * (diasMesSaida / 30) * 100) / 100
    : 0;
  const salFamiliaValor = dados.salFamilia.trim() ? num(dados.salFamilia) : salFamiliaAuto;

  // Médias de hora extra e noturno (dono 02/12/2026: "as verbas rescisórias têm
  // que calcular todas, como manda a lei"). Mês da saída = o noturno e a hora
  // extra lançados aqui na tela; meses anteriores = contracheque ou ponto.
  // O saldo do banco de horas pago na saída (56.1 e o reflexo dele) NÃO entra na
  // média (dono 02/12/2026): quem é banco de horas não tem hora extra habitual,
  // o que sai no termo é o acerto do saldo, de uma vez só. Gorjeta também não
  // (paga à parte). Entram o noturno e a hora extra lançada à mão.
  const variavelMesSaida =
    Math.round(
      (extras.reduce(
        (t, e) =>
          t +
          (e.tipo === 'P' && e.tributavel && (['55', '56.1', '59'].includes(e.codigo ?? '') || /notur|hora extra|reduzida|dsr/i.test(e.descricao))
            ? num(e.valor) || 0
            : 0),
        0,
      )) *
        100,
    ) / 100;
  const variaveis = useMemo(() => {
    if (!inicial.variaveisMeses || !mediasLigadas || !afastamento) return undefined;
    const compSaida = afastamento.slice(0, 7);
    const lista = inicial.variaveisMeses.filter((v) => v.comp < compSaida).map((v) => ({ comp: v.comp, valor: v.valor }));
    if (variavelMesSaida > 0) lista.push({ comp: compSaida, valor: variavelMesSaida });
    return lista;
  }, [inicial.variaveisMeses, mediasLigadas, afastamento, variavelMesSaida]);

  const calc = useMemo(() => {
    if (!admissao || !afastamento || !(num(salario) > 0) || afastamento < admissao) return null;
    const ex: ExtraTrct[] = extras
      .map((e) => ({ descricao: e.descricao, valor: num(e.valor), tipo: e.tipo, tributavel: e.tributavel, codigo: e.codigo }))
      .filter((e) => e.valor > 0);
    if (valor561Banco > 0) {
      ex.push({
        descricao: `Horas extras a 50% — banco de horas${horas561 ? ` ${horas561}` : ''}`,
        valor: valor561Banco,
        tipo: 'P',
        tributavel: true,
        codigo: '56.1',
      });
    }
    if (reflexoDsr561 > 0 && dsrSaida) {
      ex.push({
        descricao: `Reflexo das horas extras no DSR (${dsrSaida.descanso} dias não úteis ÷ ${dsrSaida.uteis} úteis)`,
        valor: reflexoDsr561,
        tipo: 'P',
        tributavel: true,
        codigo: '59',
      });
    }
    return calcularTrct({
      salario: num(salario),
      admissao,
      afastamento,
      tipo,
      aviso,
      fimExperiencia: fimExp || null,
      descontarArt480: art480,
      intermitente,
      mesIntermitente: intermitente ? inicial.mesIntermitente ?? null : null,
      inicioAvos: inicioAvos || null,
      feriasVencidas: Number(feriasVenc) || 0,
      adiantamento13: num(adiant13),
      dependentesIr: Number(dependentes) || 0,
      saldoFgts: saldoFgts ? num(saldoFgts) : null,
      extras: ex,
      salarioFamilia: salFamiliaValor,
      faltas: Number(faltas) || 0,
      dsrPerdidos: Number(dsrPerdidos) || 0,
      faltasFerias: faltasFerias.trim() ? Number(faltasFerias) || 0 : undefined,
      variaveis,
    });
  }, [inicial.mesIntermitente, variaveis, salario, admissao, inicioAvos, afastamento, tipo, aviso, fimExp, art480, intermitente, feriasVenc, adiant13, dependentes, saldoFgts, extras, salFamiliaValor, faltas, dsrPerdidos, faltasFerias, valor561Banco, horas561, reflexoDsr561, dsrSaida]);

  // Dono 09/12/2026: o TRCT se faz vendo o contracheque do mês da saída.
  const conferenciaCc = useMemo(() => {
    if (!calc || !inicial.contrachequeSaida) return null;
    return conferirComContracheque(calc, inicial.contrachequeSaida, intermitente);
  }, [calc, inicial.contrachequeSaida, intermitente]);

  // Campo 23: remuneração do mês anterior ao afastamento (proporcional se entrou nele).
  const remAnteriorAuto = useMemo(() => {
    if (!admissao || !afastamento) return 0;
    const [a, m] = afastamento.split('-').map(Number);
    const pa = m === 1 ? a - 1 : a;
    const pm = m === 1 ? 12 : m - 1;
    const ini = `${pa}-${String(pm).padStart(2, '0')}-01`;
    const ultimo = new Date(Date.UTC(pa, pm, 0)).getUTCDate();
    const fim = `${pa}-${String(pm).padStart(2, '0')}-${String(ultimo).padStart(2, '0')}`;
    if (admissao > fim) return 0;
    if (admissao <= ini) return num(salario);
    return Math.round((num(salario) / 30) * (diasEntre(admissao, fim) + 1) * 100) / 100;
  }, [admissao, afastamento, salario]);

  // Enviar pra assinar pelo WhatsApp (04/11/2026): guarda o termo como está na
  // tela, gera o link de assinatura e, quando a pessoa assina, a conta da
  // rescisão entra sozinha no contas a pagar (Pix a pagar).
  const termoRef = useRef<HTMLDivElement>(null);
  const [envio, setEnvio] = useState<
    { fase: 'idle' } | { fase: 'enviando' } | { fase: 'ok'; link: string; whatsapp: string; semCpf: boolean } | { fase: 'erro'; msg: string }
  >({ fase: 'idle' });

  async function enviarPraAssinar() {
    if (!calc || !termoRef.current) return;
    const vencimento = dados.pagamento || calc.dataLimite;
    if (!(calc.liquido > 0)) {
      setEnvio({ fase: 'erro', msg: 'O líquido está zerado: não tem o que pagar pela assinatura.' });
      return;
    }
    if (
      !window.confirm(
        `Enviar o termo pra ${pessoa.nome} assinar?\n\nQuando a pessoa assinar, entra sozinha a conta a pagar de ` +
          `${calc.liquido.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })} (vence ${fmtData(vencimento)}) ` +
          `e ela aparece no Pix a pagar.`,
      )
    )
      return;
    const janela = window.open('', '_blank');
    setEnvio({ fase: 'enviando' });
    try {
      let css = '';
      for (const folha of Array.from(document.styleSheets)) {
        try {
          for (const r of Array.from(folha.cssRules)) css += r.cssText + '\n';
        } catch {
          /* folha de outro domínio: ignora */
        }
      }
      const html =
        '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=800">' +
        `<title>TRCT — ${pessoa.nome.replace(/[<>&]/g, '')}</title>` +
        `<style>${css.replace(/<\/style/gi, '')}\n` +
        'html,body{background:#fff;margin:0}body{padding:12px}' +
        '@media screen and (max-width:760px){body{zoom:.9}}@media screen and (max-width:640px){body{zoom:.78}}' +
        '@media screen and (max-width:540px){body{zoom:.64}}@media screen and (max-width:440px){body{zoom:.52}}' +
        '@media screen and (max-width:360px){body{zoom:.44}}</style></head><body>' +
        termoRef.current.innerHTML +
        '</body></html>';
      const r1 = await fetch('/api/rh/rescisao/termo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          funcionarioId: props.funcionarioId,
          html,
          liquido: calc.liquido,
          bruto: calc.proventos,
          descontos: calc.descontos,
          afastamento,
          vencimento,
          causa: CAUSA_AFASTAMENTO[tipo],
        }),
      });
      const j1 = await r1.json().catch(() => ({}));
      if (!r1.ok || !j1.documentoId) throw new Error(j1.error ?? 'não consegui guardar o termo');
      const r2 = await fetch('/api/rh/assinatura', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ acao: 'criar', documentoId: j1.documentoId }),
      });
      const j2 = await r2.json().catch(() => ({}));
      if (!r2.ok || !j2.link) throw new Error(j2.error ?? 'não consegui gerar o link de assinatura');
      setEnvio({ fase: 'ok', link: j2.link, whatsapp: j2.whatsapp, semCpf: !!j2.semCpf });
      if (janela) janela.location.href = j2.whatsapp;
    } catch (e) {
      janela?.close();
      setEnvio({ fase: 'erro', msg: (e as Error).message });
    }
  }

  const avisosPedido: AvisoPrevio[] = ['nao_cumprido', 'dispensado', 'trabalhado'];
  const avisosEmpresa: AvisoPrevio[] = ['indenizado', 'trabalhado'];
  const opcoesAviso = tipo === 'pedido_demissao' ? avisosPedido : avisosEmpresa;
  const avisoValido = opcoesAviso.includes(aviso) ? aviso : opcoesAviso[0];
  if (avisoValido !== aviso && tipoTemAviso(tipo)) setTimeout(() => setAviso(avisoValido), 0);

  const proventos = calc?.verbas.filter((v) => v.tipo === 'P') ?? [];
  const descontos = calc?.verbas.filter((v) => v.tipo === 'D') ?? [];
  const input = 'mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm';
  const rotulo = 'block text-xs font-medium text-slate-600';

  return (
    <div className="space-y-6">
      {/* Formulário — some na impressão */}
      <div className="space-y-4 rounded-xl border border-slate-200 bg-white p-4 sm:p-5 print:hidden">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <label className={rotulo}>
            Salário mensal (R$)
            <input className={input} value={salario} onChange={(e) => setSalario(e.target.value)} inputMode="decimal" />
          </label>
          <label className={rotulo}>
            Admissão
            <input type="date" className={input} value={admissao} onChange={(e) => setAdmissao(e.target.value)} />
          </label>
          {inicial.inicioAvos && (
            <label className={rotulo}>
              CLT mensal desde (13º e férias)
              <input type="date" className={input} value={inicioAvos} onChange={(e) => setInicioAvos(e.target.value)} />
            </label>
          )}
          <label className={rotulo}>
            Afastamento (último dia)
            <input type="date" className={input} value={afastamento} onChange={(e) => setAfastamento(e.target.value)} />
          </label>
          <label className={rotulo}>
            Dependentes (IR)
            <input className={input} value={dependentes} onChange={(e) => setDependentes(e.target.value)} inputMode="numeric" />
          </label>
        </div>
        {intermitente && inicial.mesIntermitente && (
          <p className="rounded border border-sky-300 bg-sky-50 px-3 py-2 text-sm text-sky-800">
            Intermitente: o “salário” acima é o valor da HORA. O mês da saída entra pelas horas do ponto, como na folha:{' '}
            {inicial.mesIntermitente.horas.toLocaleString('pt-BR')} h ={' '}
            R$ {inicial.mesIntermitente.valorHoras.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            {' '}+ DSR, férias + 1/3 e 13º do mês.
            {(inicial.mesIntermitenteOutros ?? []).length > 0 && (
              <> Lance à mão em “outros proventos” o que mais a folha do mês tem: {(inicial.mesIntermitenteOutros ?? []).join('; ')}.</>
            )}
          </p>
        )}
        {intermitente && !inicial.mesIntermitente && (
          <p className="rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800">
            ⚠️ Intermitente sem as horas do mês (sem CPF ou sem ponto): o termo está tratando o valor da hora como salário
            mensal. Não pague por este termo sem conferir as horas do mês na folha.
          </p>
        )}
        {admissao && afastamento && afastamento < admissao && (
          <p className="rounded border border-rose-300 bg-rose-50 px-3 py-2 text-sm font-medium text-rose-700">
            ⚠️ Afastamento ({fmtData(afastamento)}) antes da admissão ({fmtData(admissao)}): a data de saída está errada,
            corrija aqui ou no cadastro.
          </p>
        )}

        <label className={rotulo}>
          Tipo de saída
          <select className={input} value={tipo} onChange={(e) => setTipo(e.target.value as TipoRescisao)}>
            {(Object.keys(TIPO_LABEL) as TipoRescisao[]).map((t) => (
              <option key={t} value={t}>
                {TIPO_LABEL[t]}
              </option>
            ))}
          </select>
        </label>
        {pessoa.motivo && <p className="text-xs text-slate-500">Motivo na ficha: {pessoa.motivo}</p>}
        {inicial.cartaPedido && (
          <p className="text-xs text-emerald-700">
            📄 Carta de pedido de demissão na ficha ({inicial.cartaPedido.nome}): tipo sugerido como saída pela pessoa.
          </p>
        )}

        {tipoTemAviso(tipo) && (
          <label className={rotulo}>
            Aviso prévio
            <select className={input} value={avisoValido} onChange={(e) => setAviso(e.target.value as AvisoPrevio)}>
              {opcoesAviso.map((a) => (
                <option key={a} value={a}>
                  {AVISO_LABEL[a]}
                </option>
              ))}
            </select>
          </label>
        )}

        {intermitente && tipoEhExperiencia(tipo) && (
          <p className="rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800">
            ⚠️ Contrato intermitente não tem prazo estipulado: não é experiência e os arts. 479 e 480 não se aplicam
            (nada de indenização pela metade dos dias). Use &quot;Pedido de demissão&quot; ou &quot;Dispensa sem justa
            causa&quot;. Se a pessoa aceitou a convocação e faltou sem justo motivo, o que cabe é a multa de 50% da
            remuneração daquela convocação (art. 452-A, § 4º), lançada como desconto.
          </p>
        )}
        {tipoEhExperiencia(tipo) && (
          <div className="grid gap-4 sm:grid-cols-2">
            <label className={rotulo}>
              Fim previsto do contrato de experiência
              <input type="date" className={input} value={fimExp} onChange={(e) => setFimExp(e.target.value)} />
            </label>
            {tipo === 'experiencia_empregado' && (
              <label className="flex items-start gap-2 pt-5 text-sm text-slate-700">
                <input type="checkbox" className="mt-0.5" checked={art480} onChange={(e) => setArt480(e.target.checked)} />
                <span>
                  Descontar a indenização do art. 480 (metade dos dias que faltavam). É opcional: a empresa pode não cobrar.
                </span>
              </label>
            )}
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-3">
          <label className={rotulo}>
            Férias vencidas não gozadas (períodos)
            <select className={input} value={feriasVenc} onChange={(e) => setFeriasVenc(e.target.value)}>
              <option value="0">0</option>
              <option value="1">1</option>
              <option value="2">2</option>
            </select>
          </label>
          <label className={rotulo}>
            13º já adiantado (R$)
            <input className={input} value={adiant13} onChange={(e) => setAdiant13(e.target.value)} inputMode="decimal" placeholder="0,00" />
            {inicial.decimo && inicial.decimo.pago > 0 && (
              <span className="mt-1 block text-[11px] font-normal text-emerald-800">
                Veio do sistema: {inicial.decimo.pago.toFixed(2).replace('.', ',')} de 13º já pago este ano. Sai como desconto no termo.
              </span>
            )}
            {inicial.decimo && inicial.decimo.aberto > 0 && (
              <span className="mt-1 block text-[11px] font-medium text-red-700">
                Tem 13º de {inicial.decimo.aberto.toFixed(2).replace('.', ',')} lançado e ainda NÃO pago. Quem saiu recebe o 13º aqui na
                rescisão: excluir essa conta em 13º → Pagamentos e não pagar separado.
              </span>
            )}
          </label>
          <label className={rotulo}>
            Saldo do FGTS pra multa (R$)
            <input className={input} value={saldoFgts} onChange={(e) => setSaldoFgts(e.target.value)} inputMode="decimal" placeholder="em branco = estimado" />
          </label>
        </div>

        <div className="rounded-lg border border-amber-200 bg-amber-50/50 p-3">
          <div className="grid gap-4 sm:grid-cols-3">
            <label className={rotulo}>
              Faltas sem atestado no mês (dias)
              <input className={input} value={faltas} onChange={(e) => setFaltas(e.target.value)} inputMode="numeric" />
            </label>
            <label className={rotulo}>
              DSR perdido (dias, 1 por semana com falta)
              <input className={input} value={dsrPerdidos} onChange={(e) => setDsrPerdidos(e.target.value)} inputMode="numeric" />
            </label>
            <label className={rotulo}>
              Faltas no período das férias (art. 130)
              <input className={input} value={faltasFerias} onChange={(e) => setFaltasFerias(e.target.value)} inputMode="numeric" placeholder={`em branco = ${Number(faltas) || 0} (as do mês)`} />
            </label>
          </div>
          {buscandoFaltas ? (
            <p className="mt-2 text-xs text-slate-500">Lendo o ponto até {fmtData(afastamento)}…</p>
          ) : fp ? (
            <details className="mt-2 text-xs text-slate-700">
              <summary className="cursor-pointer">
                Pelo ponto de {fmtData(fp.de)} a {fmtData(fp.ate)}: {fp.diasComPonto} dia(s) com batida, {fp.faltas} falta(s) e {fp.dsr} DSR perdido(s)
                {fp.ate !== afastamento && ' — a data de saída mudou, confira'}
              </summary>
              <ul className="mt-1 space-y-0.5 pl-4">
                {fp.semanas.map((w) => (
                  <li key={w.de}>
                    {fmtData(w.de).slice(0, 5)}–{fmtData(w.ate).slice(0, 5)}:{' '}
                    {w.semPonto.length === 0
                      ? 'bateu todos os dias'
                      : `sem ponto ${w.semPonto.map((d) => d.slice(8)).join(', ')}`}
                    {w.folgas.length > 0 && ` · folga na escala ${w.folgas.map((d) => d.slice(8)).join(', ')}`}
                    {w.folgaSuposta && ' · sem escala: 1 folga suposta'}
                    {' → '}
                    <b>{w.faltas} falta(s){w.dsr ? ' + DSR' : ''}</b>
                  </li>
                ))}
              </ul>
              <p className="mt-1 text-slate-500">
                Atestado lançado abona o dia. Folga combinada fora da escala: corrija os números acima antes de imprimir.
              </p>
            </details>
          ) : (
            <p className="mt-2 text-xs text-slate-500">Sem batida de ponto no mês da saída: faltas não calculadas, preencha se houver.</p>
          )}
        </div>

        {banco && abatimento && (
          <div className="rounded-lg border border-sky-200 bg-sky-50/60 p-3">
            <label className="flex items-start gap-2 text-sm font-medium text-slate-800">
              <input type="checkbox" className="mt-0.5" checked={bancoLigado} onChange={(e) => alternarBanco(e.target.checked)} />
              <span>
                Usar o banco de horas: {fmtSaldo(banco.saldoMin)} até {fmtData(banco.ate)}
                <span className="block text-xs font-normal text-slate-600">
                  As faltas saem do banco (sem descontar salário nem DSR) e o que sobra entra no 56.1, hora extra a 50%.
                </span>
              </span>
            </label>
            {reflexoDsr561 > 0 && dsrSaida && (
              <p className="mt-2 text-xs text-slate-600">
                Reflexo das horas extras no DSR (campo 59): R$ {fmtValor(valor561Banco)} ÷ {dsrSaida.uteis} dias úteis × {dsrSaida.descanso} não úteis ={' '}
                <b>R$ {fmtValor(reflexoDsr561)}</b>, contando até o dia da saída.
              </p>
            )}
            {bancoLigado && (
              <div className="mt-2 grid gap-4 sm:grid-cols-3">
                <label className={rotulo}>
                  56.1 Horas extras do banco (R$)
                  <input
                    className={input}
                    value={valor561}
                    onChange={(e) => setValor561(e.target.value)}
                    inputMode="decimal"
                    placeholder={`${fmtValor(valor561Auto)} (automático)`}
                  />
                </label>
                <p className="text-xs text-slate-700 sm:col-span-2 sm:pt-5">
                  {abatimento.extraMin > 0
                    ? `${fmtHoras(abatimento.extraMin)} × (salário ÷ 220) × 1,5 = R$ ${fmtValor(valor561Auto)}, com INSS, FGTS e IR.`
                    : 'Não sobra hora pra pagar.'}
                  {abatimento.cobertas + abatimento.faltas > 0 &&
                    ` O banco cobre ${abatimento.cobertas} de ${abatimento.cobertas + abatimento.faltas} falta(s)${abatimento.gastoMin > 0 ? ` (${fmtHoras(abatimento.gastoMin)})` : ''}.`}
                  {abatimento.folgaJornada > 0 &&
                    ` ${abatimento.folgaJornada} dia(s) que o ponto contou como falta são folga na jornada: não descontam.`}
                  {abatimento.faltas > 0 && ` ${abatimento.faltas} falta(s) e ${abatimento.dsr} DSR seguem descontando.`}
                </p>
              </div>
            )}
            <ul className="mt-2 space-y-0.5 text-xs text-slate-600">
              <li>
                {banco.jornadaNome ? `${banco.jornadaNome} · ` : ''}
                {banco.inicialMin != null ? `saldo inicial ${fmtSaldo(banco.inicialMin)}` : 'sem saldo inicial'}
                {(banco.stelantoPendenteMin ?? 0) < 0
                  ? ` (do Stelanto, não conferido: ${fmtSaldo(banco.stelantoPendenteMin ?? 0)} fica fora da conta)`
                  : ''}
                {banco.acertosMin !== 0 ? ` · acertos e pagamentos ${fmtSaldo(banco.acertosMin)}` : ''}
                {banco.contaDesde ? ` · conta o ponto desde ${fmtData(banco.contaDesde)}` : ''}
              </li>
              {banco.semBatida.length > 0 && (
                <li>
                  {banco.semBatida.length} dia(s) sem batida no mês da saída já saíram do saldo (−
                  {fmtHoras(banco.semBatida.reduce((t, x) => t + x.min, 0))}).
                </li>
              )}
              {banco.saldoMin < 0 && abatimento.extraMin > 0 && (
                <li>
                  O banco só está negativo pelas faltas: elas descontam acima e, sem elas, o saldo é {fmtSaldo(abatimento.extraMin)}.
                </li>
              )}
              {banco.saldoMin < 0 && abatimento.extraMin === 0 && (
                <li className="text-amber-700">
                  ⚠️ Banco negativo: o sistema não desconta sozinho. Se for descontar, lance em outros descontos
                  {abatimento.faltas > 0 ? ' — as faltas que descontam acima já estão dentro dele, tire-as antes' : ''}.
                </li>
              )}
              {banco.ate !== afastamento && (
                <li className="text-amber-700">⚠️ O saldo vai só até {fmtData(banco.ate)} e a saída é {fmtData(afastamento)}: confira.</li>
              )}
              {banco.doze36 && (
                <li className="text-amber-700">⚠️ Jornada 12x36: o previsto do banco não segue a escala. Confira o saldo antes de usar.</li>
              )}
              {banco.incompletos > 0 && (
                <li className="text-amber-700">⚠️ {banco.incompletos} dia(s) com batida incompleta fora da conta: acerte o ponto antes de fechar.</li>
              )}
              {banco.semIntervaloDias > 0 && (
                <li className="text-amber-700">⚠️ {banco.semIntervaloDias} dia(s) sem intervalo batido, sem movimento até acertar o ponto.</li>
              )}
              {bancoLigado && (Number(faltas) || 0) > abatimento.faltas && (
                <li className="text-amber-700">
                  ⚠️ Falta no campo acima que já saiu do banco: descontar aqui conta duas vezes.
                </li>
              )}
              {bancoLigado && valor561Banco > 0 && outro561 && (
                <li className="text-amber-700">⚠️ Já há um 56.1 lançado em outros proventos: confira se não é o mesmo banco de horas.</li>
              )}
            </ul>
          </div>
        )}

        <div
          className={`rounded-md border p-3 text-sm ${
            !inicial.contrachequeSaida
              ? 'border-amber-300 bg-amber-50 text-amber-900'
              : conferenciaCc?.bate
                ? 'border-emerald-300 bg-emerald-50 text-emerald-950'
                : 'border-rose-300 bg-rose-50 text-rose-950'
          }`}
        >
          <p className="font-medium">
            Contracheque do mês da saída{afastamento ? ` (${afastamento.slice(5, 7)}/${afastamento.slice(0, 4)})` : ''} × termo
          </p>
          {!inicial.contrachequeSaida ? (
            <p className="mt-1 text-xs">
              ⚠️ Sem contracheque do mês (sem CPF, sem salário ou regime fora da folha mensal). O termo não pode ser pago
              sem a conta do mês: confira na folha mensal antes.
            </p>
          ) : (
            <>
              <p className="mt-1 text-xs">
                O mês da saída não tem recibo próprio: vai inteiro no termo. O que o termo paga pelo mês trabalhado tem que ser
                o que o contracheque do mês daria (ponto, faltas, noturno, feriado, salário-família, ajuda de custo...).
              </p>
              <div className="mt-2 grid gap-3 md:grid-cols-2">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left">
                      <th colSpan={3} className="pb-1">Contracheque</th>
                    </tr>
                  </thead>
                  <tbody>
                    {inicial.contrachequeSaida.rubricas.map((r, i) => (
                      <tr key={`cc-${i}`} className="border-t border-black/10">
                        <td className="py-0.5 pr-2 font-mono">{r.codigo}</td>
                        <td className="py-0.5 pr-2">{r.descricao}</td>
                        <td className={`py-0.5 text-right font-mono ${r.tipo === 'D' ? 'text-rose-700' : ''}`}>
                          {r.tipo === 'D' ? '−' : ''}
                          {brl(r.valor)}
                        </td>
                      </tr>
                    ))}
                    <tr className="border-t border-black/20 font-medium">
                      <td colSpan={2} className="py-0.5">Líquido do contracheque</td>
                      <td className="py-0.5 text-right font-mono">{brl(inicial.contrachequeSaida.liquido)}</td>
                    </tr>
                  </tbody>
                </table>
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left">
                      <th colSpan={3} className="pb-1">Termo — verbas do mês</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(conferenciaCc?.linhasTermo ?? []).map((v, i) => (
                      <tr key={`tr-${i}`} className="border-t border-black/10">
                        <td className="py-0.5 pr-2 font-mono">{v.codigo}</td>
                        <td className="py-0.5 pr-2">{v.descricao}</td>
                        <td className="py-0.5 text-right font-mono">{brl(v.valor)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {conferenciaCc && (
                <ul className="mt-2 space-y-0.5 text-xs">
                  <li>
                    Mês pelo contracheque (proventos − faltas): <b>{brl(conferenciaCc.mesContracheque)}</b> · mês pelo termo:{' '}
                    <b>{brl(conferenciaCc.mesTermo)}</b>
                    {Math.abs(conferenciaCc.diferencaMes) >= 0.05 && (
                      <b className="text-rose-700"> → diferença {brl(conferenciaCc.diferencaMes)}</b>
                    )}
                  </li>
                  <li>
                    INSS do contracheque: {brl(conferenciaCc.inssContracheque)} · INSS do termo (mês + 13º):{' '}
                    {brl(conferenciaCc.inssTermo)}
                  </li>
                  {conferenciaCc.diferencaLiquido != null && (
                    <li>
                      Intermitente — líquido do contracheque <b>{brl(conferenciaCc.liquidoContracheque)}</b> · líquido do termo{' '}
                      <b>{brl(conferenciaCc.liquidoTermo)}</b>
                      {Math.abs(conferenciaCc.diferencaLiquido) >= 0.05 && (
                        <b className="text-rose-700"> → diferença {brl(conferenciaCc.diferencaLiquido)}</b>
                      )}
                    </li>
                  )}
                  <li className="font-medium">
                    {conferenciaCc.bate
                      ? '✓ O termo bate com o contracheque do mês.'
                      : '⚠️ O termo NÃO bate com o contracheque do mês: ache a diferença antes de assinar ou pagar.'}
                  </li>
                </ul>
              )}
            </>
          )}
        </div>

        {inicial.variaveisMeses && (
          <div className="rounded-md border border-sky-200 bg-sky-50 p-3 text-sm text-sky-950">
            <label className="flex items-center gap-2 font-medium">
              <input type="checkbox" checked={mediasLigadas} onChange={(e) => setMediasLigadas(e.target.checked)} />
              Incluir as médias de hora extra e noturno no 13º, nas férias + 1/3 e no aviso
            </label>
            <p className="mt-1 text-xs text-sky-900">
              A lei manda: o que a pessoa recebeu de hora extra e noturno entra, pela média dos meses, no 13º, nas férias e
              no aviso indenizado. Mês com contracheque usa o valor pago; mês sem contracheque usa as horas do ponto no
              salário de hoje. O saldo do banco de horas pago na saída e a gorjeta não entram na média.
            </p>
            {mediasLigadas && (
              <>
                <table className="mt-2 w-full text-xs">
                  <tbody>
                    {inicial.variaveisMeses
                      .filter((v) => !afastamento || v.comp < afastamento.slice(0, 7))
                      .map((v) => (
                        <tr key={v.comp} className="border-t border-sky-200">
                          <td className="py-0.5 pr-2 font-mono">{v.comp.slice(5)}/{v.comp.slice(0, 4)}</td>
                          <td className="py-0.5 pr-2">{v.fonte === 'contracheque' ? 'contracheque' : 'ponto'} — {v.detalhe}</td>
                          <td className="py-0.5 text-right font-mono">{v.valor.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}</td>
                        </tr>
                      ))}
                    {variavelMesSaida > 0 && afastamento && (
                      <tr className="border-t border-sky-200">
                        <td className="py-0.5 pr-2 font-mono">{afastamento.slice(5, 7)}/{afastamento.slice(0, 4)}</td>
                        <td className="py-0.5 pr-2">mês da saída — noturno lançado neste termo</td>
                        <td className="py-0.5 text-right font-mono">{variavelMesSaida.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}</td>
                      </tr>
                    )}
                  </tbody>
                </table>
                {calc?.medias ? (
                  <ul className="mt-2 space-y-0.5 text-xs">
                    <li>13º: total do ano {calc.medias.total13.toLocaleString('pt-BR', { minimumFractionDigits: 2 })} → média {calc.medias.media13.toLocaleString('pt-BR', { minimumFractionDigits: 2 })} por mês → entra <b>{calc.medias.valor13.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}</b></li>
                    <li>Férias: total do período {calc.medias.totalFerias.toLocaleString('pt-BR', { minimumFractionDigits: 2 })} → média {calc.medias.mediaFerias.toLocaleString('pt-BR', { minimumFractionDigits: 2 })} → entra <b>{calc.medias.valorFerias.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}</b> + 1/3 de <b>{calc.medias.valorTerco.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}</b></li>
                    {calc.medias.valorAviso > 0 && (
                      <li>Aviso indenizado: média dos últimos 12 meses {calc.medias.mediaAviso.toLocaleString('pt-BR', { minimumFractionDigits: 2 })} → entra <b>{calc.medias.valorAviso.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}</b></li>
                    )}
                    <li className="font-medium">Total das médias neste termo: {calc.medias.total.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}</li>
                  </ul>
                ) : (
                  <p className="mt-2 text-xs">Nenhuma hora extra ou noturno no período: as médias ficam em zero.</p>
                )}
              </>
            )}
          </div>
        )}

        <div>
          <p className={rotulo}>Outros proventos e descontos (vale, adiantamento, noturno…)</p>
          <div className="mt-1 space-y-2">
            {extras.map((e, i) => (
              <div key={i} className="flex flex-wrap items-center gap-2">
                <select
                  className="rounded-md border border-slate-300 px-2 py-1.5 text-sm"
                  value={e.tipo}
                  onChange={(ev) => setExtras(extras.map((x, j) => (j === i ? { ...x, tipo: ev.target.value as 'P' | 'D' } : x)))}
                >
                  <option value="P">+ Provento</option>
                  <option value="D">− Desconto</option>
                </select>
                <input
                  className="min-w-0 flex-1 rounded-md border border-slate-300 px-2 py-1.5 text-sm"
                  value={e.descricao}
                  placeholder="Descrição"
                  onChange={(ev) => setExtras(extras.map((x, j) => (j === i ? { ...x, descricao: ev.target.value } : x)))}
                />
                <input
                  className="w-28 rounded-md border border-slate-300 px-2 py-1.5 text-sm"
                  value={e.valor}
                  placeholder="0,00"
                  inputMode="decimal"
                  onChange={(ev) => setExtras(extras.map((x, j) => (j === i ? { ...x, valor: ev.target.value } : x)))}
                />
                {e.tipo === 'P' && (
                  <label className="flex items-center gap-1 text-xs text-slate-600">
                    <input
                      type="checkbox"
                      checked={e.tributavel}
                      onChange={(ev) => setExtras(extras.map((x, j) => (j === i ? { ...x, tributavel: ev.target.checked } : x)))}
                    />
                    entra no INSS/FGTS
                  </label>
                )}
                {e.tipo === 'P' && (
                  <select
                    className="rounded-md border border-slate-300 px-1.5 py-1.5 text-xs"
                    title="Campo do TRCT"
                    value={e.codigo ?? ''}
                    onChange={(ev) => setExtras(extras.map((x, j) => (j === i ? { ...x, codigo: ev.target.value || undefined } : x)))}
                  >
                    <option value="">outros</option>
                    <option value="51">51 Comissões</option>
                    <option value="52">52 Gratificação</option>
                    <option value="55">55 Adic. noturno</option>
                    <option value="56.1">56.1 Horas extras</option>
                    <option value="57">57 Gorjetas</option>
                    <option value="58">58 DSR</option>
                    <option value="59">59 Reflexo DSR</option>
                  </select>
                )}
                {e.tipo === 'D' && (
                  <select
                    className="rounded-md border border-slate-300 px-1.5 py-1.5 text-xs"
                    title="Campo do TRCT"
                    value={e.codigo ?? ''}
                    onChange={(ev) => setExtras(extras.map((x, j) => (j === i ? { ...x, codigo: ev.target.value || undefined } : x)))}
                  >
                    <option value="">outros</option>
                    <option value="100">100 Pensão</option>
                    <option value="101">101 Adiant. salarial</option>
                  </select>
                )}
                <button type="button" className="text-xs text-red-600 hover:underline" onClick={() => setExtras(extras.filter((_, j) => j !== i))}>
                  remover
                </button>
              </div>
            ))}
            <button
              type="button"
              className="text-xs font-medium text-blue-700 hover:underline"
              onClick={() => setExtras([...extras, { descricao: '', valor: '', tipo: 'D', tributavel: false }])}
            >
              + adicionar linha
            </button>
          </div>
        </div>

        <details className="rounded-lg border border-slate-200 p-3" open={!dados.pis || !dados.ctps || !dados.mae}>
          <summary className="cursor-pointer text-sm font-medium text-slate-800">
            Dados do termo (PIS, CTPS, mãe, endereço, empregador…) — ficam guardados neste navegador
          </summary>
          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <label className={rotulo}>10 PIS/PASEP<input className={input} value={dados.pis} onChange={setD('pis')} /></label>
            <label className={rotulo}>17 CTPS (nº, série, UF)<input className={input} value={dados.ctps} onChange={setD('ctps')} placeholder="4728391 - 0010 / SE" /></label>
            <label className={rotulo}>19 Nascimento<input type="date" className={input} value={dados.nascimento} onChange={setD('nascimento')} /></label>
            <label className={rotulo}>20 Nome da mãe<input className={input} value={dados.mae} onChange={setD('mae')} /></label>
            <label className={`${rotulo} sm:col-span-2`}>12 Endereço do trabalhador<input className={input} value={dados.endereco} onChange={setD('endereco')} /></label>
            <label className={rotulo}>13 Bairro<input className={input} value={dados.bairro} onChange={setD('bairro')} /></label>
            <label className={rotulo}>16 CEP<input className={input} value={dados.cep} onChange={setD('cep')} /></label>
            <label className={rotulo}>14 Município<input className={input} value={dados.municipio} onChange={setD('municipio')} /></label>
            <label className={rotulo}>15 UF<input className={input} value={dados.uf} onChange={setD('uf')} /></label>
            <label className={rotulo}>30 Categoria<input className={input} value={dados.categoria} onChange={setD('categoria')} /></label>
            <label className={rotulo}>28 / 29 Pensão (%) TRCT · FGTS
              <span className="flex gap-2">
                <input className={input} value={dados.pensaoTrct} onChange={setD('pensaoTrct')} />
                <input className={input} value={dados.pensaoFgts} onChange={setD('pensaoFgts')} />
              </span>
            </label>
            <label className={`${rotulo} sm:col-span-2`}>03 Endereço do empregador<input className={input} value={dados.empEndereco} onChange={setD('empEndereco')} /></label>
            <label className={rotulo}>04 Bairro<input className={input} value={dados.empBairro} onChange={setD('empBairro')} /></label>
            <label className={rotulo}>07 CEP<input className={input} value={dados.empCep} onChange={setD('empCep')} /></label>
            <label className={rotulo}>05 Município<input className={input} value={dados.empMunicipio} onChange={setD('empMunicipio')} /></label>
            <label className={rotulo}>06 UF<input className={input} value={dados.empUf} onChange={setD('empUf')} /></label>
            <label className={rotulo}>08 CNAE<input className={input} value={dados.cnae} onChange={setD('cnae')} /></label>
            <label className={rotulo}>09 CNPJ/CEI tomador/obra<input className={input} value={dados.tomador} onChange={setD('tomador')} /></label>
            <label className={rotulo}>31 Código sindical<input className={input} value={dados.codSindical} onChange={setD('codSindical')} /></label>
            <label className={`${rotulo} sm:col-span-3`}>32 CNPJ e nome da entidade sindical<input className={input} value={dados.entidadeSindical} onChange={setD('entidadeSindical')} /></label>
            <label className={`${rotulo} sm:col-span-4`}>21 Tipo de contrato
              <input className={input} value={dados.tipoContrato} onChange={setD('tipoContrato')} placeholder={tipoEhExperiencia(tipo) ? CONTRATO_EXPERIENCIA : CONTRATO_INDETERMINADO} />
            </label>
            <label className={rotulo}>23 Remuneração mês anterior
              <input className={input} value={dados.remAnterior} onChange={setD('remAnterior')} placeholder={fmtValor(remAnteriorAuto)} inputMode="decimal" />
            </label>
            <label className={rotulo}>25 Data do aviso prévio<input type="date" className={input} value={dados.dataAviso || afastamento} onChange={setD('dataAviso')} /></label>
            <label className={rotulo}>62 Salário-família (R$)
              <input
                className={input}
                value={dados.salFamilia}
                onChange={setD('salFamilia')}
                inputMode="decimal"
                placeholder={inicial.salFamilia ? `${fmtValor(salFamiliaAuto)} (${inicial.salFamilia.cotas} cota(s))` : '0,00'}
              />
              {salFamiliaPassaTeto && (inicial.salFamilia || dados.salFamilia.trim()) && (
                <span className="mt-0.5 block text-[10px] font-normal normal-case text-amber-700">
                  Sem salário-família: remuneração de R$ {fmtValor(remuneracaoSalFamilia)} passa do teto de R$ {fmtValor(TETO_SALARIO_FAMILIA)}.
                  {dados.salFamilia.trim() ? ' O valor digitado está entrando mesmo assim.' : ''}
                </span>
              )}
            </label>
            <label className={rotulo}>Data do pagamento (quitação)
              <input type="date" className={input} value={dados.pagamento || (calc?.dataLimite ?? '')} onChange={setD('pagamento')} />
            </label>
            <label className={`${rotulo} sm:col-span-2`}>150 Preposto (quem assina pela empresa)<input className={input} value={dados.preposto} onChange={setD('preposto')} /></label>
            <label className={rotulo}>Cargo do preposto<input className={input} value={dados.prepostoCargo} onChange={setD('prepostoCargo')} /></label>
          </div>
          <p className="mt-2 text-xs text-slate-500">Em branco = o sistema preenche (o valor cinza dentro do campo).</p>
        </details>

        {calc && calc.avisos.length > 0 && (
          <ul className="space-y-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
            {calc.avisos.map((a) => (
              <li key={a}>⚠️ {a}</li>
            ))}
          </ul>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            disabled={!calc}
            onClick={() => window.print()}
            className="rounded-md bg-slate-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-slate-800 disabled:opacity-40"
          >
            🖨 Imprimir / Salvar PDF
          </button>
          <button
            type="button"
            disabled={!calc || envio.fase === 'enviando'}
            onClick={enviarPraAssinar}
            className="rounded-md bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-40"
          >
            {envio.fase === 'enviando' ? 'Enviando…' : '✍️ Enviar pra assinar (WhatsApp)'}
          </button>
          <span className="text-xs text-slate-500">
            Confira com o contador antes de pagar. As médias de hora extra e noturno já entram sozinhas (CLT mensal). Gorjeta não entra (é paga à parte).
          </span>
        </div>
        {envio.fase === 'ok' && (
          <div className="rounded-md border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-900">
            ✅ Termo guardado na ficha (Documentos de saída) e link de assinatura gerado. Quando {pessoa.nome.split(' ')[0]} assinar
            (CPF + selfie + rubrica), a conta a pagar de {calc ? calc.liquido.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) : ''}{' '}
            entra sozinha e aparece em Financeiro → Pedidos Pix.
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <a href={envio.whatsapp} target="_blank" rel="noreferrer" className="rounded bg-emerald-600 px-2 py-1 text-xs font-medium text-white">
                Abrir o WhatsApp de novo
              </a>
              <button type="button" onClick={() => navigator.clipboard?.writeText(envio.link)} className="rounded border border-emerald-400 px-2 py-1 text-xs">
                Copiar link
              </button>
              <span className="break-all text-xs text-emerald-800">{envio.link}</span>
            </div>
            {envio.semCpf && <p className="mt-1 text-xs text-amber-700">⚠️ Cadastro sem CPF: a pessoa vai digitar o CPF na hora de assinar.</p>}
            <p className="mt-1 text-xs text-emerald-800">Mudou alguma coisa no termo? Envie de novo: sai um termo novo (cancele o antigo na ficha).</p>
          </div>
        )}
        {envio.fase === 'erro' && <p className="text-sm text-red-700">⚠️ {envio.msg}</p>}
      </div>

      {/* Termo — o que sai na impressão. Mesmo modelo do TRCT oficial que o
          contador usa (Portaria 1.621/2010): 2 páginas, campos numerados. */}
      {!calc ? (
        <p className="text-sm text-slate-500 print:hidden">Preencha salário, admissão e afastamento pra calcular.</p>
      ) : (
        <div ref={termoRef}>
        <TermoOficial
          pessoa={pessoa}
          dados={dados}
          calc={calc}
          tipo={tipo}
          admissao={admissao}
          afastamento={afastamento}
          tipoContrato={dados.tipoContrato.trim() || (tipoEhExperiencia(tipo) ? CONTRATO_EXPERIENCIA : CONTRATO_INDETERMINADO)}
          remAnterior={dados.remAnterior.trim() ? num(dados.remAnterior) : remAnteriorAuto}
          dataAviso={dados.dataAviso || afastamento}
          pagamento={dados.pagamento || calc.dataLimite}
          horas561={valor561Banco > 0 && !valor561.trim() && !outro561 ? horas561 : null}
        />
        </div>
      )}
    </div>
  );
}

type Calc = NonNullable<ReturnType<typeof calcularTrct>>;

const CAB = 'bg-[#d9d9d9] text-center text-[10px] font-bold uppercase';

/** Uma célula com rótulo pequeno em cima e o valor embaixo, como no TRCT. */
function C(props: { n: string; r: string; v?: React.ReactNode; span?: number; alto?: boolean }) {
  return (
    <td colSpan={props.span ?? 1} className={`border border-black px-1 align-top ${props.alto ? 'h-[11mm]' : ''}`}>
      <div className="text-[8px] leading-tight">
        {props.n} {props.r}
      </div>
      <div className="min-h-[13px] text-[11px] leading-tight">{props.v}</div>
    </td>
  );
}

function Barra({ t, span = 12, esquerda }: { t: string; span?: number; esquerda?: boolean }) {
  return (
    <tr>
      <td colSpan={span} className={`border border-black ${CAB} ${esquerda ? '!text-left px-1' : ''}`}>
        {t}
      </td>
    </tr>
  );
}

function Cols({ n }: { n: number }) {
  return (
    <colgroup>
      {Array.from({ length: n }, (_, i) => (
        <col key={i} style={{ width: `${100 / n}%` }} />
      ))}
    </colgroup>
  );
}

interface Celula {
  rotulo: React.ReactNode;
  valor: number | null;
  destaque?: boolean;
}

function GradeVerbas({ titulo, cab, celulas }: { titulo: string; cab: string; celulas: (Celula | null)[] }) {
  const linhas: (Celula | null)[][] = [];
  for (let i = 0; i < celulas.length; i += 3) linhas.push(celulas.slice(i, i + 3));
  return (
    <table className="w-full table-fixed border-collapse">
      <colgroup>
        {[0, 1, 2].map((i) => (
          <Fragment key={i}>
            <col style={{ width: '19.33%' }} />
            <col style={{ width: '14%' }} />
          </Fragment>
        ))}
      </colgroup>
      <tbody>
        <tr>
          <td colSpan={6} className="border-x border-black px-1 text-[10px] font-bold uppercase">
            {titulo}
          </td>
        </tr>
        <tr className="text-[10px] font-bold">
          {[0, 1, 2].map((i) => (
            <Fragment key={i}>
              <td className="border border-black px-1">{cab}</td>
              <td className="border border-black px-1">Valor</td>
            </Fragment>
          ))}
        </tr>
        {linhas.map((l, i) => (
          <tr key={i} className="h-[7.5mm]">
            {l.map((c, j) =>
              c ? (
                <Fragment key={j}>
                  <td className={`border border-black px-1 align-top text-[8.5px] leading-tight ${c.destaque ? 'bg-[#d9d9d9] align-middle text-[10px] font-bold uppercase' : ''}`}>
                    {c.rotulo}
                  </td>
                  <td className={`border border-black px-1 text-right text-[11px] ${c.destaque ? 'bg-[#d9d9d9] font-bold' : ''}`}>
                    {c.valor === null ? '' : `R$ ${fmtValor(c.valor)}`}
                  </td>
                </Fragment>
              ) : (
                <Fragment key={j}>
                  <td className="border border-black" />
                  <td className="border border-black" />
                </Fragment>
              ),
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function TermoOficial(props: {
  pessoa: Pessoa;
  dados: DadosTermo;
  calc: Calc;
  tipo: TipoRescisao;
  admissao: string;
  afastamento: string;
  tipoContrato: string;
  remAnterior: number;
  dataAviso: string;
  pagamento: string;
  /** Horas do banco pagas no 56.1; sem isso o rótulo sai em branco como sempre. */
  horas561?: string | null;
}) {
  const { pessoa, dados, calc, tipo } = props;
  const cod = CODIGO_AFASTAMENTO[tipo];
  const causa = CAUSA_AFASTAMENTO[tipo];

  // Soma por campo do TRCT; o que não tem campo próprio vai nas linhas em branco.
  const MAPA: Record<string, string> = { '66': '66.1' };
  const P_FIXOS = new Set(['50', '51', '52', '53', '54', '55', '56.1', '57', '58', '59', '60', '61', '62', '63', '64.1', '65', '66.1', '68', '69', '70', '71', '99']);
  const D_FIXOS = new Set(['100', '101', '102', '103', '104', '112.1', '112.2', '114.1', '114.2']);
  const porCodigo = new Map<string, number>();
  const ref = new Map<string, string>();
  const outrosP: Celula[] = [];
  const outrosD: Celula[] = [];
  for (const v of calc.verbas) {
    const c = MAPA[v.codigo] ?? v.codigo;
    const fixos = v.tipo === 'P' ? P_FIXOS : D_FIXOS;
    if (fixos.has(c)) {
      porCodigo.set(c, (porCodigo.get(c) ?? 0) + v.valor);
      if (v.referencia) ref.set(c, v.referencia);
    } else {
      (v.tipo === 'P' ? outrosP : outrosD).push({ rotulo: `${v.codigo} ${v.descricao}`, valor: v.valor });
    }
  }
  const val = (c: string) => Math.round((porCodigo.get(c) ?? 0) * 100) / 100;
  const avos = (c: string) => ref.get(c)?.match(/^(\d+)\/12/)?.[1] ?? '__';
  const diasAvisoInd = ref.get('69')?.match(/^(\d+)/)?.[1] ?? '___';
  const diasAvisoDesc = ref.get('103')?.match(/^(\d+)/)?.[1] ?? '___';
  const cel = (rotulo: React.ReactNode, c: string): Celula => ({ rotulo, valor: val(c) });

  const vazios = (lista: Celula[], n: number) => {
    const saida: (Celula | null)[] = lista.slice(0, n);
    while (saida.length < n) saida.push(null);
    return saida;
  };
  // Mais "outros" do que linhas: junta o resto na última.
  const juntar = (lista: Celula[], n: number): Celula[] => {
    if (lista.length <= n) return lista;
    const resto = lista.slice(n - 1);
    return [...lista.slice(0, n - 1), { rotulo: resto.map((r) => r.rotulo).join(' + '), valor: resto.reduce((s, r) => s + (r.valor ?? 0), 0) }];
  };
  const extrasP = vazios(juntar(outrosP, 7), 7);
  const extrasD = vazios(juntar(outrosD, 8), 8);

  const verbas: (Celula | null)[] = [
    cel(<>50 Saldo de {calc.diasSaldo}/dias Salário (líquido de {calc.faltasDsr}/faltas e DSR)</>, '50'),
    cel('51 Comissões', '51'),
    cel('52 Gratificação', '52'),
    cel(<>53 Adic. de Insalubridade ___%</>, '53'),
    cel(<>54 Adic. de Periculosidade ___%</>, '54'),
    cel(<>55 Adic. Noturno ___ horas ___%</>, '55'),
    cel(props.horas561 ? <>56.1 Horas Extras {props.horas561} horas a 50%</> : <>56.1 Horas Extras ___ horas a ___%</>, '56.1'),
    cel('57 Gorjetas', '57'),
    cel('58 Descanso Semanal Remunerado (DSR)', '58'),
    cel('59 Reflexo do DSR sobre Salário Variável', '59'),
    cel('60 Multa Art. 477 § 8º/CLT', '60'),
    cel('61 Multa Art. 479/CLT', '61'),
    cel('62 Salário-Família', '62'),
    cel(<>63 13º Salário Proporcional {avos('63')}/12 avos</>, '63'),
    cel(<>64.1 13º Salário-Exerc. ____ - __/12 avos</>, '64.1'),
    cel(<>65 Férias Proporc {avos('65')}/12 avos</>, '65'),
    cel(<>66.1 Férias Venc. Per. Aquis. / / a / /</>, '66.1'),
    cel('68 Terço Constituc. de Férias', '68'),
    cel(<>69 - Aviso-Prévio Indenizado {diasAvisoInd}/dias</>, '69'),
    cel('70 13º Salário (Aviso Prévio Indenizado)', '70'),
    cel('71 Férias (Aviso-Prévio Indenizado)', '71'),
    ...extrasP,
    cel('99 Ajuste de Saldo Devedor', '99'),
    { rotulo: 'Total bruto', valor: calc.proventos, destaque: true },
  ];
  const deducoes: (Celula | null)[] = [
    cel('100 Pensão Alimentícia', '100'),
    cel('101 Adiantamento Salarial', '101'),
    cel('102 Adiantamento 13º Salário', '102'),
    cel(<>103 Aviso-Prévio Indenizado{diasAvisoDesc}/dias</>, '103'),
    cel('104 Indenização Art. 480 CLT', '104'),
    cel('112.1 Previdência Social', '112.1'),
    cel(<>112.2 Prev. Social - 13º Salário</>, '112.2'),
    cel('114.1 IRRF', '114.1'),
    cel('114.2 IRRF sobre 13º Salário', '114.2'),
    ...extrasD.slice(0, 6),
    extrasD[6],
    extrasD[7],
    { rotulo: 'Total deduções', valor: calc.descontos, destaque: true },
    null,
    null,
    { rotulo: 'Valor líquido', valor: calc.liquido, destaque: true },
  ];

  const empCnpj = fmtCnpj(pessoa.cnpj);
  const cpf = fmtCpf(pessoa.cpf);
  const nasc = dados.nascimento ? fmtData(dados.nascimento) : '';

  return (
    <div className="mx-auto w-full max-w-[190mm] bg-white font-[Arial,Helvetica,sans-serif] text-black print:max-w-none">
      <style>{'@media print{@page{size:A4;margin:9mm 10mm}}'}</style>

      {/* Página 1 — TRCT */}
      <div className="border border-slate-300 p-3 print:border-0 print:p-0">
        <div className={`border border-black py-0.5 text-[15px] ${CAB}`}>Termo de Rescisão do Contrato de Trabalho</div>
        <table className="mt-3 w-full table-fixed border-collapse">
          <Cols n={12} />
          <tbody>
            <Barra t="Identificação do Empregador" />
            <tr>
              <C n="01" r="CNPJ/CEI" v={empCnpj} span={3} />
              <C n="02" r="Razão Social/Nome" v={pessoa.empresa} span={9} />
            </tr>
            <tr>
              <C n="03" r="Endereço (logradouro, nº, andar, apartamento)" v={dados.empEndereco} span={9} />
              <C n="04" r="Bairro" v={dados.empBairro} span={3} />
            </tr>
            <tr>
              <C n="05" r="Município" v={dados.empMunicipio} span={4} />
              <C n="06" r="UF" v={dados.empUf} span={1} />
              <C n="07" r="CEP" v={fmtCep(dados.empCep)} span={2} />
              <C n="08" r="CNAE" v={dados.cnae} span={2} />
              <C n="09" r="CNPJ/CEI Tomador/Obra" v={dados.tomador} span={3} />
            </tr>
            <Barra t="Identificação do Trabalhador" />
            <tr>
              <C n="10" r="PIS/PASEP" v={dados.pis} span={3} />
              <C n="11" r="Nome" v={pessoa.nome} span={9} />
            </tr>
            <tr>
              <C n="12" r="Endereço (logradouro, nº, andar, apartamento)" v={dados.endereco} span={9} />
              <C n="13" r="Bairro" v={dados.bairro} span={3} />
            </tr>
            <tr>
              <C n="14" r="Município" v={dados.municipio} span={3} />
              <C n="15" r="UF" v={dados.uf} span={1} />
              <C n="16" r="CEP" v={fmtCep(dados.cep)} span={2} />
              <C n="17" r="CTPS (nº, série, UF)" v={dados.ctps} span={4} />
              <C n="18" r="CPF" v={cpf} span={2} />
            </tr>
            <tr>
              <C n="19" r="Data de Nascimento" v={nasc} span={3} />
              <C n="20" r="Nome da Mãe" v={dados.mae} span={9} />
            </tr>
            <Barra t="Dados do Contrato" />
            <tr>
              <C n="21" r="Tipo de Contrato" v={props.tipoContrato} span={12} alto />
            </tr>
            <tr>
              <C n="22" r="Causa do Afastamento" v={causa} span={12} alto />
            </tr>
            <tr>
              <C n="23" r="Remuneração Mês Ant." v={fmtValor(props.remAnterior)} span={3} />
              <C n="24" r="Data de Admissão" v={fmtData(props.admissao)} span={2} />
              <C n="25" r="Data do Aviso Prévio" v={fmtData(props.dataAviso)} span={2} />
              <C n="26" r="Data de Afastamento" v={fmtData(props.afastamento)} span={3} />
              <C n="27" r="Cod. Afastamento" v={cod} span={2} />
            </tr>
            <tr>
              <C n="28" r="Pensão Alim. (%) TRCT" v={dados.pensaoTrct} span={3} />
              <C n="29" r="Pensão Alim. (%) FGTS" v={dados.pensaoFgts} span={3} />
              <C n="30" r="Categoria do Trabalhador" v={dados.categoria} span={6} />
            </tr>
            <tr>
              <C n="31" r="Código Sindical" v={dados.codSindical} span={3} />
              <C n="32" r="CNPJ e Nome da Entidade Sindical Laboral" v={dados.entidadeSindical} span={9} />
            </tr>
            <Barra t="Discriminação das Verbas Rescisórias" />
          </tbody>
        </table>
        <GradeVerbas titulo="Verbas rescisórias" cab="Rubrica" celulas={verbas} />
        <GradeVerbas titulo="Deduções" cab="Desconto" celulas={deducoes} />
      </div>

      {/* Página 2 — Termo de quitação */}
      <div className="mt-6 flex flex-col border border-slate-300 p-3 print:mt-0 print:h-[278mm] print:break-before-page print:border-0 print:p-0">
        <div className={`border border-black py-0.5 text-[15px] ${CAB}`}>Termo de Quitação de Rescisão do Contrato de Trabalho</div>
        <table className="mt-3 w-full table-fixed border-collapse">
          <Cols n={12} />
          <tbody>
            <Barra t="Empregador" esquerda />
            <tr>
              <C n="01" r="CNPJ/CEI" v={empCnpj} span={3} />
              <C n="02" r="Razão Social/Nome" v={pessoa.empresa} span={9} />
            </tr>
            <Barra t="Trabalhador" esquerda />
            <tr>
              <C n="10" r="PIS/PASEP" v={dados.pis} span={3} />
              <C n="11" r="Nome" v={pessoa.nome} span={9} />
            </tr>
            <tr>
              <C n="17" r="CTPS (nº, série, UF)" v={dados.ctps} span={3} />
              <C n="18" r="CPF" v={cpf} span={2} />
              <C n="19" r="Data de Nascimento" v={nasc} span={2} />
              <C n="20" r="Nome da Mãe" v={dados.mae} span={5} />
            </tr>
            <Barra t="Contrato" esquerda />
            <tr>
              <C n="22" r="Causa do Afastamento" v={causa} span={12} alto />
            </tr>
            <tr>
              <C n="24" r="Data de Admissão" v={fmtData(props.admissao)} span={2} />
              <C n="25" r="Data do Aviso Prévio" v={fmtData(props.dataAviso)} span={2} />
              <C n="26" r="Data de Afastamento" v={fmtData(props.afastamento)} span={2} />
              <C n="27" r="Cod. Afastamento" v={cod} span={3} />
              <C n="29" r="Pensão Alim. (%) FGTS" v={dados.pensaoFgts} span={3} />
            </tr>
            <tr>
              <C n="30" r="Categoria do Trabalhador" v={dados.categoria} span={12} />
            </tr>
          </tbody>
        </table>

        <p className="mt-6 text-justify text-[10.5px] leading-snug">
          No dia {fmtData(props.pagamento)} foi realizado, nos termos do art. 23 da Instrução Normativa/SRT n.º 15/2010, o
          efetivo pagamento das verbas rescisórias especificadas no corpo do TRCT, no valor líquido de R$ {fmtValor(calc.liquido)}, o
          qual, devidamente rubricado pelas partes, é parte integrante do presente Termo de Quitação.
        </p>

        <p className="mt-8 text-[10.5px]">
          ______________________ / ______, _______ de _____________________ de ____________.
        </p>

        <div className="mt-14 w-[45%]">
          <div className="border-t border-black pt-1 text-[10px] leading-tight">
            150 Assinatura do Empregador ou Preposto
            <div className="mt-0.5 text-[9px]">{pessoa.empresa}</div>
            <div className="text-[9px]">{dados.preposto}</div>
            <div className="text-[9px]">{dados.prepostoCargo}</div>
          </div>
        </div>

        <div className="mt-14 flex justify-between gap-10">
          <div className="w-[45%] border-t border-black pt-1 text-[10px]">151 Assinatura do Trabalhador</div>
          <div className="w-[45%] border-t border-black pt-1 text-[10px]">152 Assinatura do Responsável Legal do Trabalhador</div>
        </div>

        <div className="mt-auto pt-10">
          <div className="border border-black px-1 text-[10px]">156 Informações à CAIXA:</div>
          <div className="border-x border-b border-black bg-[#d9d9d9] px-2 py-1 text-center text-[10.5px] font-bold leading-snug">
            A ASSISTÊNCIA NO ATO DE RESCISÃO CONTRATUAL É GRATUITA.
            <br />
            Pode o trabalhador iniciar ação judicial quanto aos créditos resultantes das relações de trabalho até o limite de dois
            anos após a extinção do contrato de trabalho (Inc. XXIX, Art. 7º da Constituição Federal/1988).
          </div>
        </div>
      </div>
    </div>
  );
}
