// Relatório do pagamento do 13º (dono 30/11/2026: "preciso ver na tela o arquivo,
// o envio e confirmação de todos pagamentos junto com comprovantes" / "tem que ter
// a minha validação, preciso ver o que está acontecendo, ter relatório").
// Ordem: 1) a casa repassa pra empresa que registra; 2) a empresa paga cada pessoa
// (arquivo de folha do Inter ou Pix na chave cadastrada); 3) o banco confirma.
// A tela só lê; a única escrita é o botão "Validar: lote pago" (validar-lote.tsx), que dá a
// baixa do lote quando o débito de folha aparece no extrato. Não lança, não faz Pix.
// E o "Pagar todos por Pix" (pagar-todos-pix.tsx, só Admin): um Pix por pessoa, no lugar do arquivo.

import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { exigirPerm } from '@/lib/exigir-perm';
import { podeUsuario } from '@/lib/permissoes-runtime';
import { filiaisDoFinanceiro } from '@/lib/eb/acesso-financeiro';
import { AppHeader } from '@/components/app-header';
import { hojeBr } from '@/lib/datas';
import { brl } from '@/lib/format';
import { contaInterDoPagador } from '@/lib/rh/decimo-terceiro-arquivo-inter';
import { PAGADOR_FOLHA } from '@/lib/rh/arquivo-pagamento-folha';
import { relatorioPagamentoDecimo, type BaixaDecimo, type ContaDecimo } from '@/lib/rh/decimo-terceiro-pagamentos';
import { BuscarExtrato } from '@/app/rh/folha-contador/pagamentos/buscar-extrato';
import { podePagarPix } from '@/lib/pix-pagamento';
import { PagarTodosPix } from './pagar-todos-pix';
import { ValidarLote } from './validar-lote';

export const dynamic = 'force-dynamic';

interface SP {
  ano?: string;
  parcela?: string;
}

const dataBr = (ymd: string | null) => (ymd ? `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}/${ymd.slice(0, 4)}` : '—');
const soma = (ls: { valor: number }[]) => Math.round(ls.reduce((t, l) => t + l.valor, 0) * 100) / 100;

function KPI({ label, valor, sub }: { label: string; valor: string; sub?: string }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4">
      <p className="text-[11px] font-medium uppercase tracking-wide text-slate-500">{label}</p>
      <p className="mt-1 text-xl font-semibold text-slate-900">{valor}</p>
      {sub && <p className="mt-0.5 text-[11px] text-slate-400">{sub}</p>}
    </div>
  );
}

function Situacao({ c }: { c: ContaDecimo }) {
  return c.pagoEm ? (
    <span className="rounded bg-emerald-100 px-2 py-0.5 text-[11px] font-medium text-emerald-800">Pago {dataBr(c.pagoEm)}</span>
  ) : (
    <span className="rounded bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800">Em aberto</span>
  );
}

/** Como foi pago e o comprovante de cada baixa da conta. */
function Confirmacao({ c, lote }: { c: ContaDecimo; lote?: 'EB' | 'PRAINHA' | null }) {
  if (c.baixas.length === 0) return <span className="text-slate-400">—</span>;
  return (
    <div className="space-y-1">
      {c.baixas.map((b: BaixaDecimo) => (
        <div key={b.id} className="text-[11px] text-slate-600">
          {b.pix ? (
            <span>
              Pix pelo sistema · Inter: <strong>{b.pix.statusInter ?? b.pix.status}</strong> · {b.pix.quando}
              {b.pix.quem ? ` · ${b.pix.quem}` : ''}
            </span>
          ) : (
            <span>{b.observacao || `Baixa em ${dataBr(b.data)}`}</span>
          )}{' '}
          {b.comprovante ? (
            <a
              href={`/financeiro/conta/${c.id}/comprovante-inter/${b.id}`}
              target="_blank"
              className="font-medium text-sky-700 underline"
            >
              comprovante
            </a>
          ) : lote && b.observacao?.startsWith('Lote de folha do Inter') ? (
            <a
              href={`/api/rh/decimo-terceiro-pagamentos/extrato?empresa=${lote}&data=${b.data}`}
              className="font-medium text-sky-700 underline"
            >
              extrato do dia (PDF)
            </a>
          ) : (
            <span className="text-slate-400">(sem comprovante do Inter nesta baixa)</span>
          )}
        </div>
      ))}
    </div>
  );
}

export default async function DecimoPagamentosPage(props: { searchParams: Promise<SP> }) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect('/login');
  await exigirPerm(user.id, 'folha_equipe.read');

  // Casas do usuário e, só pro Admin, a E.B. e a Lelis (ficam fora de usuario_filial).
  const filiais = await filiaisDoFinanceiro(user.id);
  const nomeCasa = new Map(filiais.map((f) => [f.id, f.nome]));
  const sp = await props.searchParams;
  const hoje = hojeBr();
  const anoAtual = Number(hoje.slice(0, 4));
  const anoPedido = Number(sp.ano);
  const ano = Number.isInteger(anoPedido) && anoPedido >= 2026 && anoPedido <= anoAtual + 1 ? anoPedido : anoAtual;
  const parcela: 1 | 2 = sp.parcela === '2' ? 2 : 1;

  const podeBaixar = await podeUsuario(user.id, 'conta_pagar.marcar_pago');
  const podePix = podeBaixar && (await podePagarPix(user.id));
  const r = await relatorioPagamentoDecimo(ano, parcela, filiais.map((f) => f.id));
  const pessoas = r.empresas.flatMap((e) => e.pessoas);
  const pagas = pessoas.filter((p) => p.pagoEm);
  const abertas = pessoas.filter((p) => !p.pagoEm);
  const repassesAbertos = r.repasses.filter((x) => !x.pagoEm);

  // Conta do Inter de cada empresa pagadora, pra vir preenchida no arquivo (dono 30/11/2026).
  const contas13: Record<string, string> = { EB: await contaInterDoPagador('EB'), PRAINHA: await contaInterDoPagador('PRAINHA') };
  return (
    <main className="min-h-screen bg-slate-50">
      <AppHeader userEmail={user.email} />
      <div className="mx-auto max-w-5xl px-6 py-6">
        <div className="mb-4">
          <h1 className="text-xl font-semibold text-slate-900">13º salário — pagamentos</h1>
          <p className="mt-0.5 text-xs text-slate-500">
            {parcela}ª parcela de {ano} · todas as casas · o que foi enviado, o que o banco confirmou e os comprovantes
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <a href="/rh/decimo-terceiro" className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50">
              ← 13º salário
            </a>
            {([1, 2] as const).map((p) => (
              <a
                key={p}
                href={`/rh/decimo-terceiro/pagamentos?ano=${ano}&parcela=${p}`}
                className={`rounded-md border px-3 py-1.5 text-xs ${p === parcela ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'}`}
              >
                {p}ª parcela
              </a>
            ))}
            <a href="/financeiro/pedidos-pix" className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50">
              Pagar por Pix →
            </a>
          </div>
        </div>

        {pessoas.length === 0 && r.repasses.length === 0 ? (
          <p className="rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-500">
            Nenhum 13º lançado em contas a pagar para a {parcela}ª parcela de {ano}.
          </p>
        ) : (
          <>
            <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <KPI label="13º a pagar às pessoas" valor={brl(soma(pessoas))} sub={`${pessoas.length} pessoas`} />
              <KPI label="Já pago" valor={brl(soma(pagas))} sub={`${pagas.length} pessoas`} />
              <KPI label="Falta pagar" valor={brl(soma(abertas))} sub={`${abertas.length} pessoas`} />
              <KPI
                label="Repasses das casas"
                valor={brl(soma(r.repasses))}
                sub={repassesAbertos.length ? `falta ${brl(soma(repassesAbertos))}` : 'todos pagos'}
              />
            </div>

            {/* ETAPA 1 */}
            <section className="mb-6 rounded-xl border border-slate-200 bg-white p-4">
              <h2 className="text-sm font-semibold text-slate-900">1. A casa repassa para a empresa que registra</h2>
              <p className="mt-0.5 text-xs text-slate-500">
                Vem antes do pagamento: a casa onde a pessoa trabalha manda o valor para a E.B. ou a Lelis, e só depois a
                empresa paga a folha. O envio é pelo Pagar por Pix, na chave cadastrada da empresa.
              </p>
              {r.repasses.length === 0 ? (
                <p className="mt-3 text-xs text-slate-500">Sem repasse nesta parcela.</p>
              ) : (
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="text-left text-[11px] uppercase tracking-wide text-slate-500">
                      <tr>
                        <th className="py-1 pr-3">Casa</th>
                        <th className="py-1 pr-3">Para</th>
                        <th className="py-1 pr-3">O quê</th>
                        <th className="py-1 pr-3 text-right">Valor</th>
                        <th className="py-1 pr-3">Situação</th>
                        <th className="py-1">Envio e comprovante</th>
                      </tr>
                    </thead>
                    <tbody>
                      {r.repasses.map((x) => (
                        <tr key={x.id} className="border-t border-slate-100 align-top">
                          <td className="py-1.5 pr-3">{x.casaNome}</td>
                          <td className="py-1.5 pr-3">{x.para}</td>
                          <td className="py-1.5 pr-3 text-xs text-slate-600">{x.descricao}</td>
                          <td className="py-1.5 pr-3 text-right tabular-nums">{brl(x.valor)}</td>
                          <td className="py-1.5 pr-3"><Situacao c={x} /></td>
                          <td className="py-1.5"><Confirmacao c={x} /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* ETAPAS 2 e 3, por empresa que paga */}
            {r.empresas.map((e) => {
              const noArquivo = e.pessoas.filter((p) => p.caminho === 'arquivo');
              const arquivoAberto = noArquivo.filter((p) => !p.pagoEm && !p.emPix);
              // "Pagar todos por Pix": quem tem destino no cadastro (conta Inter ou chave) e está em aberto.
              const porPix = e.pessoas
                .filter((p) => !p.pagoEm && !p.emPix && p.caminho !== 'sem_destino' && p.fornecedorId)
                .map((p) => ({
                  id: p.id,
                  filialId: p.filialId,
                  fornecedorId: p.fornecedorId!,
                  nome: p.favorecido,
                  valor: Math.round((p.valor - soma(p.baixas)) * 100) / 100,
                }))
                .filter((p) => p.valor > 0);
              const loteJaSaiu = e.debitosFolha.some((d) => d.bateComLote);
              const semDestino = e.pessoas.filter((p) => p.caminho === 'sem_destino' && !p.pagoEm);
              // Repasse ainda não pago para esta empresa: o dinheiro não chegou.
              const repasseFalta = repassesAbertos.filter((x) => x.para === e.nome);
              const pagador = e.empresaFolha ? PAGADOR_FOLHA[e.empresaFolha] : null;
              return (
                <section key={e.filialId} className="mb-6 rounded-xl border border-slate-200 bg-white p-4">
                  <h2 className="text-sm font-semibold text-slate-900">2. {e.nome} paga as pessoas</h2>
                  <p className="mt-0.5 text-xs text-slate-500">
                    {e.pessoas.length} pessoas, {brl(soma(e.pessoas))} · pago {brl(soma(e.pessoas.filter((p) => p.pagoEm)))} · falta{' '}
                    {brl(soma(e.pessoas.filter((p) => !p.pagoEm)))}
                  </p>
                  {repasseFalta.length > 0 && (
                    <p className="mt-2 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                      Falta chegar o repasse: {repasseFalta.map((x) => `${x.casaNome} ${brl(x.valor)}`).join(' · ')}. Primeiro o
                      repasse (etapa 1), depois o pagamento.
                    </p>
                  )}

                  <div className="mt-3 overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead className="text-left text-[11px] uppercase tracking-wide text-slate-500">
                        <tr>
                          <th className="py-1 pr-3">Pessoa</th>
                          <th className="py-1 pr-3">Casa</th>
                          <th className="py-1 pr-3 text-right">Valor</th>
                          <th className="py-1 pr-3">Vai por</th>
                          <th className="py-1 pr-3">Situação</th>
                          <th className="py-1">Confirmação e comprovante</th>
                        </tr>
                      </thead>
                      <tbody>
                        {e.pessoas.map((p) => (
                          <tr key={p.id} className="border-t border-slate-100 align-top">
                            <td className="py-1.5 pr-3">
                              <a href={`/financeiro/conta/${p.id}`} className="hover:underline">{p.favorecido}</a>
                            </td>
                            <td className="py-1.5 pr-3 text-xs text-slate-600">{p.casaId ? (nomeCasa.get(p.casaId) ?? '—') : '—'}</td>
                            <td className="py-1.5 pr-3 text-right tabular-nums">{brl(p.valor)}</td>
                            <td className="py-1.5 pr-3 text-xs">
                              {p.caminho === 'arquivo' ? (
                                <span>Arquivo de folha · conta Inter {p.contaInter}</span>
                              ) : p.caminho === 'pix' ? (
                                <span>Pix na chave cadastrada</span>
                              ) : (
                                <span className="font-medium text-red-700">Sem conta Inter e sem chave</span>
                              )}
                            </td>
                            <td className="py-1.5 pr-3">
                              <Situacao c={p} />
                              {p.emPix && <p className="mt-0.5 text-[11px] text-sky-800">Pix enviado, esperando o banco</p>}
                            </td>
                            <td className="py-1.5"><Confirmacao c={p} lote={e.empresaFolha} /></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {semDestino.length > 0 && (
                    <p className="mt-3 rounded border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-900">
                      Sem destino no cadastro ({brl(soma(semDestino))}): {semDestino.map((p) => `${p.favorecido} ${brl(p.valor)}`).join(' · ')}.
                      Só sai depois que o dono disser a conta ou a chave (ou se é em mãos).
                    </p>
                  )}

                  {podePix && e.empresaFolha && porPix.length > 0 && repasseFalta.length === 0 && !loteJaSaiu && (
                    <PagarTodosPix empresa={e.nome} pessoas={porPix} />
                  )}

                  {pagador && e.empresaFolha && (
                    <div className="mt-4 rounded-lg border border-orange-200 bg-orange-50 p-3">
                      <p className="text-xs font-medium text-slate-900">
                        Arquivo de folha do Inter — {pagador.curto}: {noArquivo.length} pessoas, {brl(soma(noArquivo))}
                        {arquivoAberto.length > 0
                          ? ` · em aberto ${arquivoAberto.length}, ${brl(soma(arquivoAberto))}`
                          : noArquivo.some((p) => p.emPix)
                            ? ' · Pix esperando o banco'
                            : ' · tudo pago'}
                      </p>
                      {arquivoAberto.length > 0 && (
                        <>
                          <form action="/api/rh/decimo-terceiro-inter" method="get" className="mt-2 flex flex-wrap items-end gap-2">
                            <input type="hidden" name="ano" value={ano} />
                            <input type="hidden" name="parcela" value={parcela} />
                            <input type="hidden" name="empresa" value={e.empresaFolha} />
                            <label className="text-xs text-slate-600">
                              Data do débito
                              <input type="date" name="data" defaultValue={hoje} min={hoje} className="mt-0.5 block rounded border border-slate-300 px-2 py-1 text-sm" />
                            </label>
                            <label className="text-xs text-slate-600">
                              Conta do Inter da {pagador.curto}
                              <input name="conta" required defaultValue={contas13[e.empresaFolha] ?? ''} placeholder="00000000-0" className="mt-0.5 block w-36 rounded border border-slate-300 px-2 py-1 text-sm" />
                            </label>
                            <button type="submit" className="rounded-lg border border-orange-300 bg-white px-3 py-1.5 text-sm font-medium text-orange-800 hover:bg-orange-100">
                              Gerar arquivo pra enviar ao Inter
                            </button>
                          </form>
                          <p className="mt-2 text-[11px] text-slate-600">
                            O arquivo sobe no Inter da {pagador.curto} (Folha de pagamento) e é aprovado lá. Gerar o arquivo não dá
                            baixa em nada. Quem vai no arquivo não paga de novo pelo botão do Pagar por Pix.
                          </p>
                        </>
                      )}

                      <p className="mt-3 text-xs font-medium text-slate-900">3. Confirmação do banco</p>
                      <p className="text-[11px] text-slate-600">
                        O lote sai do extrato como um débito só (“Folha de pagamento”). Extrato guardado até {dataBr(e.extratoAte)}.
                      </p>
                      {e.debitosFolha.length === 0 ? (
                        <p className="mt-1 text-xs text-slate-700">Nenhum débito de folha no extrato desde o lançamento do 13º — o lote ainda não saiu.</p>
                      ) : (
                        <ul className="mt-1 space-y-1">
                          {e.debitosFolha.map((d, i) => (
                            <li key={i} className="text-xs text-slate-700">
                              {dataBr(d.data)} · <strong>{brl(d.valor)}</strong> · {d.descricao}{' '}
                              {d.bateComLote && (
                                <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[11px] font-medium text-emerald-800">
                                  igual ao total do arquivo em aberto
                                </span>
                              )}{' '}
                              <a
                                href={`/api/rh/decimo-terceiro-pagamentos/extrato?empresa=${e.empresaFolha}&data=${d.data}`}
                                className="font-medium text-sky-700 underline"
                              >
                                extrato do dia (PDF)
                              </a>
                              {d.bateComLote && podeBaixar && (
                                <span className="mt-1 block">
                                  <ValidarLote
                                    ano={ano}
                                    parcela={parcela}
                                    empresa={e.empresaFolha!}
                                    data={d.data}
                                    pessoas={arquivoAberto.length}
                                    total={brl(soma(arquivoAberto))}
                                  />
                                </span>
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                      {arquivoAberto.length > 0 && (
                        <p className="mt-1 text-[11px] text-slate-600">
                          Quando o débito aparecer no extrato com o valor do arquivo em aberto, o botão de validar surge ao lado
                          dele: um clique seu dá a baixa nas pessoas do lote. Sem o débito no extrato, ninguém ganha baixa.
                        </p>
                      )}
                      {e.empresaFolha === 'EB' && (
                        <div className="mt-2">
                          <BuscarExtrato empresa="EB" />
                        </div>
                      )}
                    </div>
                  )}
                </section>
              );
            })}
          </>
        )}
      </div>
    </main>
  );
}
