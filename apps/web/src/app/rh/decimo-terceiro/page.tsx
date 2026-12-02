// 13º salário calculado pelo sistema, por casa e por ano (dono 30/11/2026:
// "no futuro, quem vai calcular é a gente"). Só leitura: mostra quanto cada
// CLT mensal recebe na 1ª parcela (até 30/11) e a previsão da 2ª (até 20/12).
// A conta fica em @/lib/rh/decimo-terceiro. Não lança conta a pagar nem Pix.

import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { exigirPerm } from '@/lib/exigir-perm';
import { filiaisDoUsuario } from '@/lib/filiais';
import { escolherFilial } from '@/lib/filial-ativa';
import { AppHeader } from '@/components/app-header';
import { hojeBr } from '@/lib/datas';
import { brl } from '@/lib/format';
import { DIAS_PRA_VALER_AVO, decimoTerceiroDaCasa } from '@/lib/rh/decimo-terceiro';
import { historicoVinculoDaCasa, mudancasNoPeriodo, resumoRegime } from '@/lib/rh/historico-vinculo';
import { PAGADOR_FOLHA, type EmpresaFolha } from '@/lib/rh/arquivo-pagamento-folha';
import { contaInterDoPagador, linhasDecimoTerceiroInter } from '@/lib/rh/decimo-terceiro-arquivo-inter';

export const dynamic = 'force-dynamic';

interface SP {
  filialId?: string;
  ano?: string;
}

const MESES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

function KPI({ label, valor, sub }: { label: string; valor: string; sub?: string }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4">
      <p className="text-[11px] font-medium uppercase tracking-wide text-slate-500">{label}</p>
      <p className="mt-1 text-xl font-semibold text-slate-900">{valor}</p>
      {sub && <p className="mt-0.5 text-[11px] text-slate-400">{sub}</p>}
    </div>
  );
}

export default async function DecimoTerceiroPage(props: { searchParams: Promise<SP> }) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect('/login');
  await exigirPerm(user.id, 'folha_equipe.read');

  const filiais = await filiaisDoUsuario(user.id);
  const sp = await props.searchParams;
  const escolhida = await escolherFilial(filiais, sp.filialId);
  if (!escolhida) {
    return (
      <main className="min-h-screen bg-slate-50">
        <AppHeader userEmail={user.email} />
        <p className="mx-auto max-w-5xl px-6 py-10 text-sm text-slate-500">Nenhuma filial disponível.</p>
      </main>
    );
  }
  const filial = escolhida;

  const anoAtual = Number(hojeBr().slice(0, 4));
  const anoPedido = Number(sp.ano);
  const ano = Number.isInteger(anoPedido) && anoPedido >= 2026 && anoPedido <= anoAtual + 1 ? anoPedido : anoAtual;
  const r = await decimoTerceiroDaCasa(filial.id, ano);
  // Histórico de vínculo: quem mudou de regime no ano (a conta muda junto) e
  // quem está com o cadastro diferente da última troca registrada.
  const historicos = (await historicoVinculoDaCasa(filial.id, hojeBr(), `${ano}-01-01`)).filter((h) => !!h.regimeHoje);
  const historicoPor = new Map(historicos.map((h) => [h.funcionarioId, h]));
  const mudaram = historicos.filter(
    (h) => h.cadastroDiverge || mudancasNoPeriodo(h, `${ano}-01-01`, `${ano}-12-31`).some((e) => e.tipo === 'regime'),
  );
  // Arquivo de folha do Inter com o 13º já lançado em contas a pagar e ainda em
  // aberto: um lote por empresa que paga, todas as casas juntas.
  const casaIds = filiais.map((f) => f.id);
  const lotesInter = (
    await Promise.all(
      ([1, 2] as const).flatMap((parcela) =>
        (Object.keys(PAGADOR_FOLHA) as EmpresaFolha[]).map(async (empresa) => ({
          parcela,
          empresa,
          ...(await linhasDecimoTerceiroInter(ano, parcela, empresa, casaIds)),
        })),
      ),
    )
  ).filter((l) => l.pagar.length > 0 || l.semConta.length > 0);
  const somaInter = (ls: { valor: number }[]) => ls.reduce((t, l) => t + l.valor, 0);
  const intermitentes = r.fora.filter((f) => f.motivo.startsWith('Intermitente — '));
  const foraOutros = r.fora.filter((f) => !f.motivo.startsWith('Intermitente — '));

  // Conta do Inter de cada empresa pagadora, pra vir preenchida no arquivo (dono 30/11/2026).
  const contas13: Record<string, string> = { EB: await contaInterDoPagador('EB'), PRAINHA: await contaInterDoPagador('PRAINHA') };
  return (
    <main className="min-h-screen bg-slate-50">
      <AppHeader userEmail={user.email} />
      <div className="mx-auto max-w-5xl px-6 py-6">
        <div className="mb-4">
          <h1 className="text-xl font-semibold text-slate-900">13º salário</h1>
          <p className="mt-0.5 text-xs text-slate-500">
            {filial.nome} · {ano} · calculado pelo sistema, pelo salário e pelo tempo de casa do cadastro
          </p>
          <a
            href={`/rh/folha-contador?filialId=${filial.id}`}
            className="mt-2 inline-block rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            ← Folha mensal
          </a>
        </div>

        <div className="mb-5 space-y-2">
          {filiais.length > 1 && (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="text-slate-500">Filial:</span>
              {filiais.map((f) => (
                <a
                  key={f.id}
                  href={`/rh/decimo-terceiro?filialId=${f.id}&ano=${ano}`}
                  className={`rounded-md border px-3 py-1 text-xs ${f.id === filial.id ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'}`}
                >
                  {f.nome}
                </a>
              ))}
            </div>
          )}
        </div>

        <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <KPI label="Pessoas" valor={String(r.linhas.length)} sub="CLT mensal com 13º a receber" />
          <KPI label="1ª parcela" valor={brl(r.totais.primeira)} sub={`pagar até 30/11/${ano}, sem desconto`} />
          <KPI label="2ª parcela (previsão)" valor={brl(r.totais.segunda)} sub={`pagar até 20/12/${ano}, já sem o INSS`} />
          <KPI label="13º inteiro" valor={brl(r.totais.integral)} sub={`INSS ${brl(r.totais.inss)}`} />
        </div>

        {lotesInter.length > 0 && (
          <div className="mb-5 rounded-xl border border-orange-200 bg-orange-50 p-4 text-sm">
            <p className="font-medium text-slate-900">Pagar o 13º pelo Inter, num arquivo só</p>
            <p className="mt-0.5 text-xs text-slate-600">
              Modelo “Folha de pagamento” do Inter, igual ao do salário: um arquivo por empresa que paga, com todas as casas.
              Entra o 13º já lançado em contas a pagar e ainda em aberto, de quem tem conta Inter no próprio CPF. Baixar o
              arquivo não dá baixa em nada.
            </p>
            <a
              href={`/rh/decimo-terceiro/pagamentos?ano=${ano}`}
              className="mt-2 inline-block rounded-md border border-orange-300 bg-white px-3 py-1.5 text-xs font-medium text-orange-800 hover:bg-orange-100"
            >
              Ver repasses, envio, confirmação e comprovantes →
            </a>
            {lotesInter.map((l) => (
              <div key={`${l.parcela}-${l.empresa}`} className="mt-3 border-t border-orange-200 pt-3">
                <p className="text-xs font-medium text-slate-800">
                  {PAGADOR_FOLHA[l.empresa].curto} · {l.parcela}ª parcela — {l.pagar.length} pessoas, {brl(somaInter(l.pagar))}
                </p>
                {l.pagar.length > 0 && (
                  <form action="/api/rh/decimo-terceiro-inter" method="get" className="mt-1 flex flex-wrap items-end gap-2">
                    <input type="hidden" name="ano" value={ano} />
                    <input type="hidden" name="parcela" value={l.parcela} />
                    <input type="hidden" name="empresa" value={l.empresa} />
                    <label className="text-xs text-slate-600">
                      Data do débito
                      <input type="date" name="data" defaultValue={hojeBr()} min={hojeBr()} className="mt-0.5 block rounded border border-slate-300 px-2 py-1 text-sm" />
                    </label>
                    <label className="text-xs text-slate-600">
                      Conta do Inter da {PAGADOR_FOLHA[l.empresa].curto}
                      <input name="conta" required defaultValue={contas13[l.empresa] ?? ''} placeholder="00000000-0" className="mt-0.5 block w-36 rounded border border-slate-300 px-2 py-1 text-sm" />
                    </label>
                    <button type="submit" className="rounded-lg border border-orange-300 bg-white px-3 py-1.5 text-sm font-medium text-orange-800 hover:bg-orange-100">
                      Gerar arquivo pra enviar ao Inter
                    </button>
                  </form>
                )}
                {l.semConta.length > 0 && (
                  <p className="mt-2 text-xs text-slate-600">
                    Sem conta Inter — pagar à parte ({l.semConta.length}, {brl(somaInter(l.semConta))}):{' '}
                    {l.semConta.map((x) => `${x.nome} ${brl(x.valor)}`).join(' · ')}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}

        {r.linhas.length === 0 ? (
          <p className="rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-500">
            Ninguém com 13º a calcular nesta casa em {ano}.
          </p>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-left text-[11px] uppercase tracking-wide text-slate-500">
                  <th className="px-3 py-2 font-medium">Funcionário</th>
                  <th className="px-3 py-2 text-right font-medium">Base do mês</th>
                  <th className="px-3 py-2 text-center font-medium">Meses</th>
                  <th className="px-3 py-2 text-right font-medium">13º inteiro</th>
                  <th className="px-3 py-2 text-right font-medium">1ª parcela</th>
                  <th className="px-3 py-2 text-right font-medium">INSS</th>
                  <th className="px-3 py-2 text-right font-medium">2ª parcela</th>
                </tr>
              </thead>
              <tbody>
                {r.linhas.map((l) => (
                  <tr key={l.funcionarioId} className="border-b border-slate-100 align-top last:border-0">
                    <td className="px-3 py-2">
                      <p className="font-medium text-slate-900">{l.nome}</p>
                      <p className="text-[11px] text-slate-500">
                        {[l.cargo, l.empresaRegistro].filter(Boolean).join(' · ') || '—'}
                      </p>
                      {(historicoPor.get(l.funcionarioId)?.periodos.length ?? 0) > 1 && (
                        <p className="mt-0.5 text-[11px] text-sky-700">{resumoRegime(historicoPor.get(l.funcionarioId)!)}</p>
                      )}
                      {l.avisos.map((a) => (
                        <p key={a} className="mt-0.5 text-[11px] text-amber-700">
                          ⚠ {a}
                        </p>
                      ))}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-slate-700">
                      {brl(l.base)}
                      {l.quebraCaixa > 0 && (
                        <p className="text-[11px] text-slate-400">
                          {brl(l.salario)} + quebra de caixa {brl(l.quebraCaixa)}
                        </p>
                      )}
                      {l.mediaVariaveis > 0 && (
                        <p className="text-[11px] text-sky-700">
                          + média de hora extra e noturno {brl(l.mediaVariaveis)} ({brl(l.variaveisTotal)} ÷ {l.variaveisMeses} meses) — entra na 2ª parcela
                        </p>
                      )}
                    </td>
                    <td className="px-3 py-2 text-center">
                      <p className="tabular-nums text-slate-900">{l.avos}/12</p>
                      <p className="text-[11px] text-slate-400">
                        {l.avos === 12
                          ? 'ano inteiro'
                          : MESES.filter((_, i) => (l.diasPorMes[i] ?? 0) >= DIAS_PRA_VALER_AVO).join(', ')}
                      </p>
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-slate-700">{brl(l.integral)}</td>
                    <td className="px-3 py-2 text-right font-semibold tabular-nums text-slate-900">{brl(l.primeira)}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-slate-500">−{brl(l.inss)}</td>
                    <td className="px-3 py-2 text-right font-semibold tabular-nums text-slate-900">{brl(l.segunda)}</td>
                  </tr>
                ))}
                <tr className="border-t border-slate-200 bg-slate-50 font-semibold">
                  <td className="px-3 py-2 text-slate-900" colSpan={3}>
                    Total
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{brl(r.totais.integral)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{brl(r.totais.primeira)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">−{brl(r.totais.inss)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{brl(r.totais.segunda)}</td>
                </tr>
              </tbody>
            </table>
          </div>
        )}

        {mudaram.length > 0 && (
          <div className="mt-5 rounded-xl border border-sky-200 bg-sky-50 p-4">
            <p className="mb-1 text-sm font-semibold text-slate-900">Mudaram de regime em {ano} ({mudaram.length})</p>
            <p className="mb-2 text-[11px] text-slate-600">
              Intermitente e CLT têm contas diferentes: o tempo como intermitente já teve o 13º pago todo mês na folha; só o
              tempo como CLT mensal conta aqui. Confira as datas antes de pagar.
            </p>
            <ul className="space-y-1 text-xs text-slate-700">
              {mudaram.map((h) => (
                <li key={h.funcionarioId}>
                  <span className="font-medium text-slate-900">{h.nome}</span> — {resumoRegime(h)}
                  {h.cadastroDiverge && (
                    <span className="block text-amber-700">
                      ⚠ {h.alertas.find((a) => a.startsWith('O cadastro diz'))}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="mt-5 rounded-xl border border-slate-200 bg-white p-4 text-xs text-slate-600">
          <p className="mb-1 font-semibold text-slate-900">Como a conta é feita</p>
          <ul className="list-disc space-y-1 pl-4">
            <li>
              Cada mês com {DIAS_PRA_VALER_AVO} dias ou mais como CLT mensal vale 1/12. Os meses até dezembro já contam; se a
              pessoa sair antes, o acerto é na rescisão.
            </li>
            <li>1ª parcela = metade do 13º, sem desconto. 2ª parcela = o 13º inteiro, menos o INSS, menos a 1ª.</li>
            <li>Dias afastado pelo INSS e meses como intermitente não contam (o intermitente recebe o 13º todo mês na folha).</li>
            <li>
              A média de hora extra e adicional noturno do ano já entra (na 2ª parcela): contracheque do mês ou, sem ele, as horas do ponto no salário de hoje. Gorjeta não entra (é paga à parte). Ainda não entra: imposto de renda.
            </li>
            <li>
              <span className="font-semibold text-slate-900">Quem saiu não tem 13º aqui:</span> a rescisão da contadora já vem
              com o 13º dentro. Não se paga separado — só o valor da rescisão.
            </li>
            <li>Esta tela só mostra a conta. Não lança conta a pagar nem faz Pix.</li>
          </ul>
        </div>

        {foraOutros.length > 0 && (
          <div className="mt-5 rounded-xl border border-slate-200 bg-white p-4">
            <p className="mb-2 text-sm font-semibold text-slate-900">Fora desta lista ({foraOutros.length})</p>
            <ul className="space-y-1 text-xs text-slate-600">
              {foraOutros.map((f) => (
                <li key={f.nome + f.motivo}>
                  <span className="font-medium text-slate-800">{f.nome}</span> — {f.motivo}
                </li>
              ))}
            </ul>
          </div>
        )}

        {intermitentes.length > 0 && (
          <p className="mt-5 rounded-xl border border-slate-200 bg-white p-4 text-xs text-slate-600">
            <span className="font-semibold text-slate-900">Intermitentes ({intermitentes.length}):</span> o 13º já sai todo mês na
            folha, então não têm parcela aqui — {intermitentes.map((f) => f.nome).join(', ')}.
          </p>
        )}
      </div>
    </main>
  );
}
