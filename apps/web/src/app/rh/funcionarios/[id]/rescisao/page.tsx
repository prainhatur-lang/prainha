// TRCT calculado pelo sistema (04/11/2026). Abre pela ficha do funcionário
// ("🧮 Fazer o TRCT pelo sistema"). Calcula na tela (lib/rh/trct.ts) e imprime
// o termo pra assinar. Não grava nada: o termo assinado sobe na ficha como
// sempre e o botão "💰 Lançar pagamento da rescisão" continua lançando a conta.

import { redirect, notFound } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { exigirPerm } from '@/lib/exigir-perm';
import { filiaisDoUsuario } from '@/lib/filiais';
import { db, schema } from '@concilia/db';
import { and, desc, eq, ilike, isNull } from 'drizzle-orm';
import { AppHeader } from '@/components/app-header';
import { hojeBr } from '@/lib/datas';
import { calcularFolhaMensal } from '@/lib/rh/folha-mensal';
import { admissaoNaFolha, horasDoMesPorCpf, inicioAposDiariaPorCpf, salarioFamiliaPorCpf } from '@/lib/rh/folha-mensal-dados';
import type { MesIntermitenteTrct } from '@/lib/rh/trct';
import { proximosFeriados } from '@/lib/reservas/feriados';
import { faltasDoPonto, type FaltasDoPonto } from '@/lib/rh/trct-faltas';
import { bancoDoTrct } from '@/lib/rh/trct-banco';
import type { BancoTrct } from '@/lib/rh/trct-banco-conta';
import { variaveisDosMeses, type VariavelMes } from '@/lib/rh/medias-variaveis-dados';
import { historicoVinculo } from '@/lib/rh/historico-vinculo';
import { TrctForm } from './trct-form';

export const dynamic = 'force-dynamic';

const NOTURNO = new Set(['25', '219', '250', '854']);

export default async function RescisaoPage(props: { params: Promise<{ id: string }> }) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect('/login');
  await exigirPerm(user.id, 'folha_equipe.read');

  const { id } = await props.params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const [f] = await db.select().from(schema.funcionario).where(eq(schema.funcionario.id, id)).limit(1);
  if (!f) notFound();
  const filiais = await filiaisDoUsuario(user.id);
  const filial = filiais.find((x) => x.id === f.filialId);
  if (!filial) notFound();

  const afastamento = f.dataDesligamento ?? hojeBr();

  // Adicional noturno do mês da saída, pelo ponto (mesma conta da folha calculada).
  let noturno = 0;
  let noturnoPartes: { adicional: number; reduzida: number; dsr: number } | null = null;
  // Feriados do mês da saída: a tela usa pra calcular o reflexo das horas extras no DSR.
  let feriadosMes: string[] = [];
  if (f.cpf && f.regimeSalarial === 'clt_mensal' && Number(f.salarioBase) > 0) {
    const comp = afastamento.slice(0, 7);
    const ini = `${comp}-01`;
    try {
      const [horas, feriados] = await Promise.all([
        horasDoMesPorCpf([f.cpf], ini, afastamento),
        proximosFeriados(ini, 31).then((l) => l.map((x) => x.data)),
      ]);
      feriadosMes = feriados.filter((x) => x.startsWith(comp));
      const calc = calcularFolhaMensal({
        regime: 'clt_mensal',
        salario: Number(f.salarioBase),
        comp,
        admissao: f.dataAdmissao,
        desligamento: afastamento,
        dias: horas.get(f.cpf) ?? [],
        feriados,
      });
      noturno = calc.rubricas.filter((r) => NOTURNO.has(r.codigo)).reduce((s, r) => s + r.valor, 0);
      // Dono 19/11/2026: a hora noturna reduzida (os 7min30 por hora) aparece
      // em linha própria, separada do adicional de 20% e dos reflexos no DSR.
      const soma = (cods: string[]) => Math.round(calc.rubricas.filter((r) => cods.includes(r.codigo)).reduce((s, r) => s + r.valor, 0) * 100) / 100;
      noturnoPartes = { adicional: soma(['25']), reduzida: soma(['219']), dsr: soma(['250', '854']) };
    } catch {
      noturno = 0;
      noturnoPartes = null;
    }
  }

  // Intermitente: o mês da saída pelas horas do ponto, na mesma conta da folha
  // (horas × valor da hora, DSR 1/6, férias + 1/3 e 13º do mês). Antes o termo
  // tratava o valor da hora como salário mensal: Nicollas (Mar, saída 29/11/2026)
  // saiu com R$ 6,54 e as 188,78 h de novembro ficaram sem pagar.
  let mesIntermitente: MesIntermitenteTrct | null = null;
  let mesIntermitenteOutros: string[] = [];
  if (f.cpf && f.regimeSalarial === 'intermitente_hora' && Number(f.salarioBase) > 0) {
    const comp = afastamento.slice(0, 7);
    const ini = `${comp}-01`;
    try {
      const [horas, feriados, aposDiaria] = await Promise.all([
        horasDoMesPorCpf([f.cpf], ini, afastamento),
        proximosFeriados(ini, 31).then((l) => l.map((x) => x.data)),
        inicioAposDiariaPorCpf([f.cpf]),
      ]);
      const calc = calcularFolhaMensal({
        regime: 'intermitente_hora',
        salario: Number(f.salarioBase),
        comp,
        admissao: admissaoNaFolha(f.dataAdmissao, aposDiaria.get(f.cpf)),
        desligamento: afastamento,
        dias: horas.get(f.cpf) ?? [],
        feriados,
      });
      const v = (cod: string) => Math.round(calc.rubricas.filter((r) => r.codigo === cod).reduce((s, r) => s + r.valor, 0) * 100) / 100;
      mesIntermitente = {
        horas: calc.horas,
        valorHora: Number(f.salarioBase),
        valorHoras: v('9435'),
        dsr: v('9438'),
        ferias: v('9442'),
        terco: v('9443'),
        decimo: v('9441'),
      };
      const PRINCIPAIS = new Set(['9435', '9438', '9442', '9443', '9441']);
      mesIntermitenteOutros = calc.rubricas
        .filter((r) => r.tipo === 'P' && !PRINCIPAIS.has(r.codigo) && r.valor > 0)
        .map((r) => `${r.descricao}: R$ ${r.valor.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
    } catch {
      mesIntermitente = null;
    }
  }

  // Médias de hora extra e noturno (dono 02/12/2026): o que a pessoa recebeu de
  // variável nos meses ANTERIORES ao da saída entra, pela média, no 13º, nas
  // férias + 1/3 e no aviso indenizado. O mês da saída a tela soma sozinha.
  // null = não é CLT mensal (intermitente recebe 13º e férias a cada pagamento).
  let variaveisMeses: VariavelMes[] | null = null;
  if (f.cpf && f.regimeSalarial === 'clt_mensal' && Number(f.salarioBase) > 0) {
    try {
      variaveisMeses = await variaveisDosMeses(
        { id: f.id, cpf: f.cpf, salario: Number(f.salarioBase), admissao: f.dataAdmissao },
        afastamento,
      );
    } catch {
      variaveisMeses = [];
    }
  }

  // Salário-família: cotas da última folha do contador (rubrica 995), inclusive
  // a do próprio mês da saída se já tiver.
  let salFamilia: { cotas: number; valorCota: number } | null = null;
  const cpfLimpo = (f.cpf ?? '').replace(/\D/g, '');
  if (cpfLimpo) {
    const [a, m] = afastamento.split('-').map(Number);
    const compSeguinte = m === 12 ? `${a + 1}-01` : `${a}-${String(m + 1).padStart(2, '0')}`;
    try {
      salFamilia = (await salarioFamiliaPorCpf([cpfLimpo], compSeguinte)).get(cpfLimpo) ?? null;
    } catch {
      salFamilia = null;
    }
  }

  // Foi intermitente e virou CLT mensal (skill conta-trabalhista, dono 30/11/2026):
  // 13º e férias do termo só contam desde a troca. Caso Paulo Ricardo (Tabuará),
  // intermitente até 31/10/2026, CLT mensal de 01/11 até a saída em 30/11.
  let inicioAvos: string | null = null;
  try {
    const h = (await historicoVinculo([f.id], hojeBr())).get(f.id);
    const idx = h ? h.periodos.findIndex((p) => (!p.de || afastamento >= p.de) && (!p.ate || afastamento <= p.ate)) : -1;
    const atual = h && idx >= 0 ? h.periodos[idx] : null;
    if (h && atual && atual.regime === 'clt_mensal' && atual.de && h.periodos.slice(0, idx).some((p) => p.regime === 'intermitente_hora')) {
      inicioAvos = atual.de;
    }
  } catch {
    inicioAvos = null;
  }

  // Faltas do mês da saída pelo ponto (todo TRCT, pedido do dono 04/11/2026).
  let faltasPonto: FaltasDoPonto | null = null;
  if (f.cpf) {
    try {
      faltasPonto = await faltasDoPonto(f.cpf, f.dataAdmissao, afastamento);
    } catch {
      faltasPonto = null;
    }
  }

  // 13º do ano da saída já lançado em contas a pagar (dono 03/12/2026: "se foi pago na rescisão não deveria
  // abater?"). O que já foi PAGO vem preenchido em "13º já adiantado" (campo 102 do termo); o que está em
  // aberto vira aviso: quem saiu recebe o 13º dentro da rescisão, a conta separada tem que ser excluída.
  let decimo: { pago: number; aberto: number } | null = null;
  if (cpfLimpo.length === 11) {
    try {
      const cp = schema.contaPagar;
      const contas = await db
        .select({ valor: cp.valor, pago: cp.dataPagamento })
        .from(cp)
        .where(and(ilike(cp.codigoReferencia, `d13%:${afastamento.slice(0, 4)}:%:${cpfLimpo}`), isNull(cp.dataDelete)));
      const tot = (ls: typeof contas) => Math.round(ls.reduce((t, c) => t + Number(c.valor), 0) * 100) / 100;
      decimo = { pago: tot(contas.filter((c) => c.pago)), aberto: tot(contas.filter((c) => !c.pago)) };
    } catch {
      decimo = null;
    }
  }

  // Banco de horas até a saída (dono 30/11/2026): falta com saldo sai do banco e
  // o que sobra entra no 56.1. Quem não tem banco = null, tela igual.
  let bancoHoras: BancoTrct | null = null;
  try {
    bancoHoras = await bancoDoTrct(f.id, f.filialId, afastamento);
  } catch {
    bancoHoras = null;
  }

  // Carta de pedido de demissão subida na ficha (Documentos de saída): é a
  // prova de que a pessoa pediu pra sair, então o tipo sugerido segue ela.
  const [carta] = await db
    .select({ nome: schema.funcionarioDocumento.arquivoNome, em: schema.funcionarioDocumento.criadoEm })
    .from(schema.funcionarioDocumento)
    .where(
      and(
        eq(schema.funcionarioDocumento.funcionarioId, f.id),
        eq(schema.funcionarioDocumento.tipo, 'pedido_demissao'),
        isNull(schema.funcionarioDocumento.canceladoEm),
      ),
    )
    .orderBy(desc(schema.funcionarioDocumento.criadoEm))
    .limit(1);

  // Endereço do empregador: da casa com o mesmo CNPJ (cadastro fiscal) ou o da E.B.
  const cnpjEmp = (f.cnpjRegistro ?? '').replace(/\D/g, '');
  let empregador = { endereco: '', bairro: '', municipio: 'ARACAJU', uf: 'SE', cep: '', cnae: '' };
  if (cnpjEmp === '05486249000172') {
    empregador = { endereco: 'Rua R ZAQUEU BRANDAO, 752', bairro: 'SALGADO FILHO', municipio: 'ARACAJU', uf: 'SE', cep: '49020595', cnae: '5620-1/04' };
  } else if (cnpjEmp) {
    const [casa] = await db
      .select({ fiscal: schema.filial.fiscalConfig })
      .from(schema.filial)
      .where(eq(schema.filial.cnpj, cnpjEmp))
      .limit(1);
    const e = casa?.fiscal?.endereco;
    if (e) {
      empregador = {
        endereco: [e.logradouro, e.numero, e.complemento].filter(Boolean).join(', '),
        bairro: e.bairro ?? '',
        municipio: e.municipio ?? 'ARACAJU',
        uf: e.uf ?? 'SE',
        cep: e.cep ?? '',
        cnae: '',
      };
    }
  }

  return (
    <main className="min-h-screen bg-slate-50 print:bg-white">
      <div className="print:hidden">
        <AppHeader userEmail={user.email} />
      </div>
      <section className="mx-auto max-w-5xl space-y-6 px-4 py-8 sm:px-6 print:max-w-none print:p-0">
        <div className="print:hidden">
          <a href={`/rh/funcionarios/${f.id}`} className="text-xs font-medium text-blue-700 hover:underline">
            ← Ficha de {f.nome}
          </a>
          <h1 className="mt-2 text-2xl font-bold text-slate-900">TRCT pelo sistema</h1>
          <p className="mt-1 text-sm text-slate-600">
            Confira os dados, escolha o tipo de saída e imprima o termo pra assinar. Depois suba o termo assinado na
            ficha e use “💰 Lançar pagamento da rescisão”. Nada é gravado aqui.
          </p>
        </div>
        <TrctForm
          funcionarioId={f.id}
          empregador={empregador}
          pessoa={{
            nascimento: f.dataNascimento ?? null,
            nome: f.nome,
            cpf: f.cpf,
            endereco: f.endereco,
            cargo: f.cargoRegistro ?? f.cargo,
            cbo: f.cbo,
            matricula: f.matriculaFolha,
            empresa: f.empresaRegistro ?? filial.nome,
            cnpj: f.cnpjRegistro ?? null,
            casa: filial.nome,
            regime: f.regimeSalarial,
            motivo: f.motivoDesligamento,
          }}
          inicial={{
            salario: Number(f.salarioBase) || 0,
            admissao: f.dataAdmissao ?? '',
            inicioAvos,
            afastamento,
            noturno: Math.round(noturno * 100) / 100,
            noturnoPartes,
            feriadosMes,
            reflexoDsrExtras: f.regimeSalarial === 'clt_mensal',
            variaveisMeses,
            mesIntermitente,
            mesIntermitenteOutros,
            salFamilia,
            faltasPonto,
            bancoHoras,
            decimo,
            cartaPedido: carta ? { nome: carta.nome ?? 'arquivo' } : null,
          }}
        />
      </section>
    </main>
  );
}
