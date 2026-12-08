'use client';

import { useState, useTransition, useMemo, useEffect } from 'react';
import QRCode from 'qrcode-svg';
import { flushSync } from 'react-dom';
import { useRouter } from 'next/navigation';
import { perguntarMotivo } from '@/lib/perguntar-motivo';
import { brl } from '@/lib/format';
import { hojeBr } from '@/lib/datas';
import { FormaPagamentoNota } from '../forma-pagamento-nota';
import { CadastrarCartao, rotuloCartao } from './cadastrar-cartao';

interface Duplicata {
  id: string;
  numero: string | null;
  dataVencimento: string;
  valor: string;
  jaCriadaContaPagar: boolean;
}

interface Categoria {
  id: string;
  descricao: string;
  tipo: string | null;
}

interface OcrBoleto {
  dataVencimento: string | null;
  valor: number | null;
  confianca: 'alta' | 'media' | 'baixa' | 'erro';
  observacao: string | null;
}

/** nota_compra.pagamento_xml: o que o XML diz do pagamento. */
export interface PagamentoXml {
  lidoEm?: string;
  parcelas?: number;
  formas?: { tPag: string; vPag: number; indPag: string | null }[];
}

interface CategoriaSugerida {
  id: string;
  /** Texto curto de onde veio (ex: "a mesma da última nota deste fornecedor"). */
  fonte: string;
}

const NOME_TPAG: Record<string, string> = {
  '01': 'Dinheiro',
  '02': 'Cheque',
  '03': 'Cartão de crédito',
  '04': 'Cartão de débito',
  '05': 'Crédito loja',
  '10': 'Vale alimentação',
  '11': 'Vale refeição',
  '12': 'Vale presente',
  '13': 'Vale combustível',
  '15': 'Boleto',
  '16': 'Depósito',
  '17': 'Pix',
  '18': 'Transferência',
  '19': 'Fidelidade',
  '90': 'Sem pagamento',
  '99': 'Outros',
};
// Formas que já saíram pagas na entrega (não geram conta a pagar).
/** Soma dos boletos (tPag 15) que o XML informa em <pag>; 0 se não informa. */
function valorBoletoXmlDe(pag: PagamentoXml | null): number {
  return (pag?.formas ?? [])
    .filter((f) => f.tPag === '15' && f.vPag > 0)
    .reduce((s, f) => s + f.vPag, 0);
}

const TPAG_PAGO = new Set(['01', '03', '04', '10', '11', '12', '13', '16', '17', '18', '19', '90']);

interface BoletoPendente {
  id: string;
  storagePath: string;
  url: string;
  dataVencimento: string | null;
  valor: number | null;
  confianca: string | null;
  observacao: string | null;
}

export function BotoesCabecalho({
  notaId,
  totalItens,
  mapeados,
  lancados,
  canLancar,
  duplicatas,
  categorias,
  temFornecedor,
  categoriaSugerida = null,
  pagamentoXml = null,
  lerPagamentoXml = false,
  valorTotalNota = null,
  dataEmissao = null,
  cartoes = [],
  contasCartao = [],
  cartaoAtual = null,
  canAntecipar = false,
  valorAntecipar = null,
}: {
  notaId: string;
  totalItens: number;
  mapeados: number;
  lancados: number;
  canLancar: boolean;
  duplicatas: Duplicata[];
  categorias: Categoria[];
  temFornecedor: boolean;
  categoriaSugerida?: CategoriaSugerida | null;
  pagamentoXml?: PagamentoXml | null;
  /** Nota da SEFAZ sem parcelas gravadas: ao abrir o modal lê o XML pela chave. */
  lerPagamentoXml?: boolean;
  /** Total da nota: a parcela do boleto parte dele, a foto não muda o valor. */
  valorTotalNota?: number | null;
  /** Emissão da nota (YYYY-MM-DD BRT): vencimento lido antes dela é leitura errada. */
  dataEmissao?: string | null;
  /** Cartões de crédito da empresa (faturas enviadas) pra opção "paguei no cartão". */
  cartoes?: { banco: string; final: string; tipo?: 'debito'; faturaFinal?: string }[];
  /** Contas da empresa, pro "+ Cadastrar cartão" de débito (08/12/2026). */
  contasCartao?: { id: string; rotulo: string }[];
  /** Cartão já informado nesta nota (pré-marca a opção). */
  cartaoAtual?: { banco: string; final: string; parcelas: number } | null;
  /** Pagamento antecipado (16/11/2026): nota com fornecedor e ainda sem conta a
   *  pagar pode lançar SÓ a conta, sem estoque — a mercadoria ainda não chegou. */
  canAntecipar?: boolean;
  /** Valor que vai virar conta a pagar no antecipado (parcelas ou total). */
  valorAntecipar?: number | null;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [loading, setLoading] = useState<'match' | 'lancar' | 'excluir' | 'antecipar' | null>(null);
  const [modalAntecipar, setModalAntecipar] = useState(false);
  const [catAntecipar, setCatAntecipar] = useState<string>(categoriaSugerida?.id ?? '');
  // Antecipado em partes (dono 26/11/2026): metade agora, metade depois.
  // Desligado = uma conta só, como sempre foi.
  const [emPartes, setEmPartes] = useState(false);
  const [partes, setPartes] = useState<
    { dataVencimento: string; valor: string; forma?: '' | 'pix' | 'boleto'; aposChegar?: boolean }[]
  >([]);
  const podeDividir = duplicatas.length <= 1 && (valorAntecipar ?? 0) > 0;
  const num = (v: string) => Number(v.replace(/\./g, '').replace(',', '.')) || 0;
  const somaPartes = partes.reduce((a, p) => a + Math.round(num(p.valor) * 100), 0);
  const partesOk =
    !emPartes ||
    (partes.length >= 2 &&
      partes.every((p) => /^\d{4}-\d{2}-\d{2}$/.test(p.dataVencimento) && num(p.valor) > 0) &&
      somaPartes === Math.round((valorAntecipar ?? 0) * 100));
  function ligarPartes(liga: boolean) {
    setEmPartes(liga);
    if (liga && partes.length === 0) {
      const total = Math.round((valorAntecipar ?? 0) * 100);
      const metade = Math.round(total / 2);
      const fmt = (c: number) => (c / 100).toFixed(2).replace('.', ',');
      setPartes([
        { dataVencimento: hojeBr(), valor: fmt(metade) },
        // A diferença só se paga depois que a mercadoria chegar (26/11/2026).
        { dataVencimento: '', valor: fmt(total - metade), aposChegar: true },
      ]);
    }
  }
  const [msg, setMsg] = useState<{ tipo: 'ok' | 'erro'; texto: string } | null>(null);
  const [modalLancar, setModalLancar] = useState(false);

  const duplicatasPendentes = useMemo(
    () => duplicatas.filter((d) => !d.jaCriadaContaPagar),
    [duplicatas],
  );

  async function excluir() {
    const aviso = lancados > 0
      ? `Excluir esta nota?\n\nVai REVERTER ${lancados} lancamento(s) no estoque (subtrai a quantidade do saldo) e apagar a nota.\n\nApos excluir, voce pode re-importar o XML pra refazer.`
      : `Excluir esta nota?\n\nA nota ainda nao foi lancada — so o registro vai sumir. Apos excluir, voce pode re-importar o XML.`;
    if (!confirm(aviso)) return;
    const motivo = perguntarMotivo('esta nota');
    if (motivo == null) return;

    // flushSync forca o paint imediato do estado loading pra dar feedback
    // visual antes do fetch (que pode levar varios segundos).
    flushSync(() => {
      setLoading('excluir');
      setMsg(null);
    });
    try {
      const r = await fetch(`/api/nota-compra/${notaId}`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ motivo }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        if (r.status === 409 && Array.isArray(d.conflitos)) {
          const lista = d.conflitos
            .map((c: { nome: string; atual: number; aReverter: number }) =>
              `• ${c.nome}: estoque ${c.atual} < ${c.aReverter} a reverter`)
            .join('\n');
          setMsg({
            tipo: 'erro',
            texto: `Nao da pra reverter (estoque ja foi consumido):\n${lista}\n\nFaca um ajuste manual no estoque antes.`,
          });
        } else {
          setMsg({ tipo: 'erro', texto: d.error ?? `HTTP ${r.status}` });
        }
        return;
      }
      router.push('/movimento/entrada-notas');
    } catch (err) {
      setMsg({ tipo: 'erro', texto: (err as Error).message });
    } finally {
      setLoading(null);
    }
  }

  async function matchAuto() {
    flushSync(() => {
      setLoading('match');
      setMsg(null);
    });
    try {
      const r = await fetch(`/api/nota-compra/${notaId}/match-auto`, { method: 'POST' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setMsg({ tipo: 'erro', texto: d.error ?? `HTTP ${r.status}` });
      } else {
        setMsg({
          tipo: 'ok',
          texto: `✓ ${d.matched} novo(s) vinculado(s). Total mapeado: ${d.mapeadosTotal}/${d.total}.`,
        });
        start(() => router.refresh());
      }
    } catch (err) {
      setMsg({ tipo: 'erro', texto: (err as Error).message });
    } finally {
      setLoading(null);
    }
  }

  async function antecipar() {
    flushSync(() => {
      setLoading('antecipar');
      setMsg(null);
    });
    try {
      const r = await fetch(`/api/nota-compra/${notaId}/pagar-antecipado`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          categoriaId: catAntecipar || null,
          ...(emPartes
            ? {
                parcelas: partes.map((p, i) => ({
                  dataVencimento: p.dataVencimento,
                  valor: num(p.valor),
                  // 1ª parte se paga agora; as outras esperam a mercadoria
                  // (a não ser que desmarquem) — dono 26/11/2026.
                  aposChegar: i > 0 && p.aposChegar !== false,
                  forma: p.forma || null,
                })),
              }
            : {}),
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setMsg({ tipo: 'erro', texto: d.error ?? `HTTP ${r.status}` });
      } else {
        setModalAntecipar(false);
        setMsg({
          tipo: 'ok',
          texto: `✓ Conta a pagar lançada (${d.contasCriadas}). Já aparece em Financeiro → Pagar por Pix.\nQuando a mercadoria chegar, marque em Compras → Antecipados.`,
        });
        start(() => router.refresh());
      }
    } catch (err) {
      setMsg({ tipo: 'erro', texto: (err as Error).message });
    } finally {
      setLoading(null);
    }
  }

  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          onClick={excluir}
          disabled={loading !== null || pending}
          className="rounded-lg border border-rose-300 bg-white px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50"
        >
          {loading === 'excluir' ? 'Excluindo...' : '🗑 Excluir nota'}
        </button>
        <button
          type="button"
          onClick={matchAuto}
          disabled={loading !== null || pending || totalItens === mapeados}
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
        >
          {loading === 'match' ? 'Vinculando...' : '⚡ Match automático'}
        </button>
        <button
          type="button"
          onClick={() => setModalLancar(true)}
          disabled={!canLancar || loading !== null || pending}
          className="rounded-lg border border-emerald-700 bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {loading === 'lancar' ? 'Lançando...' : '✓ Lançar no estoque'}
        </button>
        {canAntecipar && (
          <button
            type="button"
            onClick={() => setModalAntecipar(true)}
            disabled={loading !== null || pending}
            title="Lança só a conta a pagar (sem estoque) pra pagar antes de a mercadoria chegar"
            className="rounded-lg border border-amber-600 bg-amber-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-600 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {loading === 'antecipar' ? 'Lançando...' : '💸 Pagar antecipado'}
          </button>
        )}
      </div>
      {modalAntecipar && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
          onClick={() => setModalAntecipar(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md space-y-3 rounded-xl border border-slate-200 bg-white p-5 text-left shadow-lg"
          >
            <div>
              <h2 className="text-sm font-semibold text-slate-900">💸 Pagar antecipado</h2>
              <p className="mt-1 text-xs text-slate-600">
                Lança só a <strong>conta a pagar</strong>
                {valorAntecipar != null && valorAntecipar > 0 ? ` de ${brl(valorAntecipar)}` : ''}, sem dar
                entrada no estoque — a mercadoria ainda não chegou. A conta aparece em{' '}
                <strong>Financeiro → Pagar por Pix</strong> e a compra fica em{' '}
                <strong>Compras → Antecipados</strong> até alguém marcar que chegou.
              </p>
              <p className="mt-1 text-[11px] text-slate-500">
                Quando chegar, o “Lançar no estoque” continua igual e não cria conta de novo.
              </p>
            </div>
            <label className="block text-xs font-medium text-slate-700">
              Categoria da despesa
              <select
                value={catAntecipar}
                onChange={(e) => setCatAntecipar(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5 text-xs"
              >
                <option value="">(sem categoria)</option>
                {categorias.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.descricao}
                  </option>
                ))}
              </select>
            </label>
            {podeDividir && (
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-2">
                <label className="flex items-center gap-1.5 text-xs font-medium text-slate-700">
                  <input type="checkbox" checked={emPartes} onChange={(e) => ligarPartes(e.target.checked)} />
                  Pagar em partes (ex.: metade agora, metade depois)
                </label>
                {emPartes && (
                  <div className="mt-2 space-y-1.5">
                    {partes.map((p, i) => (
                      <div key={i} className="rounded border border-slate-200 bg-white p-1.5">
                      <div className="flex items-center gap-2">
                        <span className="w-8 font-mono text-[10px] text-slate-500">
                          {i + 1}/{partes.length}
                        </span>
                        <input
                          type="date"
                          value={p.dataVencimento}
                          onChange={(e) =>
                            setPartes((arr) => arr.map((x, j) => (j === i ? { ...x, dataVencimento: e.target.value } : x)))
                          }
                          className="flex-1 rounded border border-slate-300 px-2 py-1 text-xs"
                        />
                        <input
                          type="text"
                          inputMode="decimal"
                          placeholder="0,00"
                          value={p.valor}
                          onChange={(e) =>
                            setPartes((arr) => arr.map((x, j) => (j === i ? { ...x, valor: e.target.value } : x)))
                          }
                          className="w-24 rounded border border-slate-300 px-2 py-1 text-right font-mono text-xs"
                        />
                        {partes.length > 2 && (
                          <button
                            type="button"
                            onClick={() => setPartes((arr) => arr.filter((_, j) => j !== i))}
                            className="text-[10px] text-rose-600 hover:underline"
                            title="remover parte"
                          >
                            ×
                          </button>
                        )}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 pl-10 text-[10px] text-slate-600">
                        <label className="flex items-center gap-1">
                          paga por
                          <select
                            value={p.forma ?? ''}
                            onChange={(e) =>
                              setPartes((arr) =>
                                arr.map((x, j) => (j === i ? { ...x, forma: e.target.value as '' | 'pix' | 'boleto' } : x)),
                              )
                            }
                            className="rounded border border-slate-300 px-1 py-0.5 text-[10px]"
                          >
                            <option value="">como a nota</option>
                            <option value="pix">💠 Pix</option>
                            <option value="boleto">🧾 Boleto</option>
                          </select>
                        </label>
                        {i === 0 ? (
                          <span className="text-emerald-700">paga agora</span>
                        ) : (
                          <label className="flex items-center gap-1">
                            <input
                              type="checkbox"
                              checked={p.aposChegar !== false}
                              onChange={(e) =>
                                setPartes((arr) => arr.map((x, j) => (j === i ? { ...x, aposChegar: e.target.checked } : x)))
                              }
                            />
                            🔒 só pagar depois que a mercadoria chegar
                          </label>
                        )}
                      </div>
                      </div>
                    ))}
                    <div className="flex items-center justify-between">
                      <button
                        type="button"
                        onClick={() => setPartes((arr) => [...arr, { dataVencimento: '', valor: '', aposChegar: true }])}
                        className="text-[10px] text-sky-700 hover:underline"
                      >
                        + adicionar parte
                      </button>
                      <span
                        className={`text-[11px] ${
                          somaPartes === Math.round((valorAntecipar ?? 0) * 100) ? 'text-emerald-700' : 'font-semibold text-rose-700'
                        }`}
                      >
                        soma {brl(somaPartes / 100)} de {brl(valorAntecipar ?? 0)}
                      </span>
                    </div>
                    <p className="text-[10px] text-slate-500">
                      Cada parte vira uma conta a pagar com a sua data, no Pagar por Pix. Informe a data de cada uma. A
                      parte com 🔒 fica travada: só libera quando a chegada do pedido for marcada (conferência / lançar no
                      estoque) ou com autorização do Admin. Parte em Pix exige a nota marcada 💠 Pix em &quot;Como se
                      paga?&quot; (chave confirmada).
                    </p>
                  </div>
                )}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setModalAntecipar(false)}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-50"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={antecipar}
                disabled={loading !== null || !partesOk}
                className="rounded-lg border border-amber-600 bg-amber-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-600 disabled:opacity-50"
              >
                {loading === 'antecipar'
                  ? 'Lançando...'
                  : emPartes
                    ? `Lançar ${partes.length} contas a pagar`
                    : 'Lançar conta a pagar'}
              </button>
            </div>
          </div>
        </div>
      )}
      {msg && (
        <div
          className={`max-w-md whitespace-pre-line rounded px-2 py-1 text-[11px] ${
            msg.tipo === 'ok'
              ? 'bg-emerald-50 text-emerald-800'
              : 'bg-rose-50 text-rose-800'
          }`}
        >
          {msg.texto}
        </div>
      )}

      {modalLancar && (
        <ModalLancar
          notaId={notaId}
          totalMapeados={mapeados}
          jaLancados={lancados}
          duplicatasPendentes={duplicatasPendentes}
          categorias={categorias}
          temFornecedor={temFornecedor}
          categoriaSugerida={categoriaSugerida}
          pagamentoXml={pagamentoXml}
          lerPagamentoXml={lerPagamentoXml}
          valorTotalNota={valorTotalNota}
          dataEmissao={dataEmissao}
          cartoes={cartoes}
          contasCartao={contasCartao}
          cartaoAtual={cartaoAtual}
          onXmlLido={() => start(() => router.refresh())}
          onSuccess={(texto) => {
            setMsg({ tipo: 'ok', texto });
            setModalLancar(false);
            start(() => router.refresh());
          }}
          onFechar={() => setModalLancar(false)}
        />
      )}
    </div>
  );
}

// ===== MODAL LANCAR — orquestra: estoque + contas a pagar =====
type ModoSemDup = 'avista' | 'manual' | 'celular';
interface ParcelaForm {
  dataVencimento: string;
  valor: string;
}

function ModalLancar({
  notaId,
  totalMapeados,
  jaLancados,
  duplicatasPendentes: duplicatasIniciais,
  categorias,
  temFornecedor,
  categoriaSugerida,
  pagamentoXml,
  lerPagamentoXml,
  valorTotalNota,
  dataEmissao,
  cartoes,
  contasCartao,
  cartaoAtual,
  onXmlLido,
  onSuccess,
  onFechar,
}: {
  notaId: string;
  totalMapeados: number;
  jaLancados: number;
  duplicatasPendentes: Duplicata[];
  categorias: Categoria[];
  temFornecedor: boolean;
  categoriaSugerida: CategoriaSugerida | null;
  pagamentoXml: PagamentoXml | null;
  lerPagamentoXml: boolean;
  valorTotalNota: number | null;
  dataEmissao: string | null;
  cartoes: { banco: string; final: string; tipo?: 'debito'; faturaFinal?: string }[];
  contasCartao: { id: string; rotulo: string }[];
  cartaoAtual: { banco: string; final: string; parcelas: number } | null;
  onXmlLido: () => void;
  onSuccess: (texto: string) => void;
  onFechar: () => void;
}) {
  const pendentes = totalMapeados - jaLancados;
  // Nota da SEFAZ de antes de 14/10 não tinha as parcelas do XML: lê agora
  // pela chave. Trouxe parcela → vira CASO 1 (não pede boleto, só confirma).
  const [dupsLidas, setDupsLidas] = useState<Duplicata[] | null>(null);
  const [pagXml, setPagXml] = useState<PagamentoXml | null>(pagamentoXml);
  const [lendoXml, setLendoXml] = useState(lerPagamentoXml);
  const [avisoXml, setAvisoXml] = useState<string | null>(null);
  // Aviso quando a foto do boleto leu outro valor/vencimento (não manda na parcela).
  const [avisoBoleto, setAvisoBoleto] = useState<string | null>(null);
  const duplicatasPendentes = dupsLidas ?? duplicatasIniciais;
  const temDuplicatasXml = duplicatasPendentes.length > 0;
  const totalDuplicatas = duplicatasPendentes.reduce((s, d) => s + Number(d.valor || 0), 0);

  const [categoriaId, setCategoriaId] = useState(() => {
    const sug = categoriaSugerida?.id;
    if (!sug) return '';
    const c = categorias.find((x) => x.id === sug);
    // Só pré-seleciona se a categoria aparece no select (DESPESA/P/sem tipo).
    return c && (c.tipo == null || c.tipo === 'DESPESA' || c.tipo === 'P') ? sug : '';
  });
  const [modoSemDup, setModoSemDup] = useState<ModoSemDup>('avista');
  // Paguei no cartão de crédito (12/11/2026): opção à parte, desligada por
  // padrão. Ligada, grava o cartão na nota e não cria conta a pagar.
  const [noCartao, setNoCartao] = useState(cartaoAtual != null);
  const [cartaoSel, setCartaoSel] = useState(cartaoAtual ? `${cartaoAtual.banco}|${cartaoAtual.final}` : '');
  const [cartaoParcelas, setCartaoParcelas] = useState(String(cartaoAtual?.parcelas ?? 1));
  const [parcelas, setParcelas] = useState<ParcelaForm[]>([
    { dataVencimento: '', valor: '' },
  ]);
  const [boletoStoragePath, setBoletoStoragePath] = useState<string | null>(null);
  const [boletoUploadando, setBoletoUploadando] = useState(false);
  // Leitura do boleto anexado aqui na tela (a rota devolve o OCR).
  const [boletoOcr, setBoletoOcr] = useState<OcrBoleto | null>(null);
  // Trocado a cada anexo pra o <input file> aceitar o MESMO arquivo de novo
  // (sem isso, refotografar e escolher o mesmo nome nao dispara o onChange).
  const [boletoInputKey, setBoletoInputKey] = useState(0);
  const [tokenCelular, setTokenCelular] = useState<string | null>(null);
  // Lista de boletos pendentes (varios fotos = varias parcelas) com OCR
  const [boletosCelular, setBoletosCelular] = useState<BoletoPendente[]>([]);
  const [statusBoletos, setStatusBoletos] = useState<{
    totalLido: number;
    totalNFe: number;
    falta: number;
    fechouTotal: boolean;
  } | null>(null);
  const [erro, setErro] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!lerPagamentoXml) return;
    let cancelado = false;
    (async () => {
      try {
        const r = await fetch(`/api/nota-compra/${notaId}/pagamento-xml`, { method: 'POST' });
        const d = await r.json().catch(() => ({}));
        if (cancelado) return;
        if (!r.ok) {
          setAvisoXml(`Não deu pra ler o XML na SEFAZ: ${d.error ?? `HTTP ${r.status}`}`);
          return;
        }
        if (d.pagamentoXml) setPagXml(d.pagamentoXml as PagamentoXml);
        const novas = ((d.duplicatas ?? []) as Duplicata[]).filter((x) => !x.jaCriadaContaPagar);
        if (novas.length > 0) setDupsLidas(novas);
        if (d.status !== 'LIDO' && d.status !== 'JA_LIDO') {
          setAvisoXml(`Não deu pra ler o XML na SEFAZ: ${d.motivo}`);
        }
        if (d.status === 'LIDO') onXmlLido();
      } catch (e) {
        if (!cancelado) setAvisoXml(`Não deu pra ler o XML na SEFAZ: ${(e as Error).message}`);
      } finally {
        if (!cancelado) setLendoXml(false);
      }
    })();
    return () => {
      cancelado = true;
    };
    // Uma vez por abertura do modal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Polling: enquanto user esta na opcao "celular" e ja gerou token, fica
  // verificando a cada 4s os boletos pendentes (com OCR ja processado).
  // Atualiza UI em tempo real conforme o user envia fotos pelo celular.
  useEffect(() => {
    if (modoSemDup !== 'celular' || !tokenCelular) return;

    let cancelado = false;
    async function verificar() {
      try {
        const r = await fetch(`/api/nota-compra/${notaId}/boletos-pendentes`, {
          cache: 'no-store',
        });
        if (!r.ok) return;
        const d = await r.json();
        if (cancelado) return;
        setBoletosCelular(d.boletos);
        setStatusBoletos({
          totalLido: d.totalLido,
          totalNFe: d.totalNFe,
          falta: d.falta,
          fechouTotal: d.fechouTotal,
        });
      } catch {
        // silencioso
      }
    }
    verificar();
    const id = setInterval(verificar, 4000);
    return () => {
      cancelado = true;
      clearInterval(id);
    };
  }, [modoSemDup, tokenCelular, notaId]);

  // Auto-fill: quando boletos chegam com OCR valido, popula o form de parcelas.
  // Mantém o que o user ja editou — so substitui se ainda esta vazio.
  useEffect(() => {
    if (boletosCelular.length === 0) return;
    const novasPar: ParcelaForm[] = boletosCelular
      .filter((b) => b.dataVencimento && b.valor != null)
      .map((b) => ({
        dataVencimento: b.dataVencimento ?? '',
        valor: String(b.valor ?? '').replace('.', ','),
      }));
    if (novasPar.length > 0) {
      // Um boleto só = a conta toda: valor da nota manda (mesma regra do anexo).
      if (novasPar.length === 1) {
        const b = boletosCelular.find((x) => x.dataVencimento && x.valor != null)!;
        const { parcela, avisos } = aplicarLeitura(novasPar[0]!, { dataVencimento: b.dataVencimento, valor: b.valor }, true);
        setAvisoBoleto(avisos.length ? `⚠ ${avisos.join('; ')}.` : null);
        setParcelas([parcela]);
        return;
      }
      setParcelas(novasPar);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boletosCelular]);

  // Escolheu boleto e a nota já diz o valor: a parcela já nasce com ele —
  // falta só o vencimento.
  useEffect(() => {
    if (modoSemDup === 'avista' || temDuplicatasXml) return;
    const ref = valorBoletoXmlDe(pagXml) || (valorTotalNota ?? 0);
    if (!(ref > 0)) return;
    setParcelas((arr) =>
      arr.length === 1 && !arr[0]!.valor.trim()
        ? [{ ...arr[0]!, valor: ref.toFixed(2).replace('.', ',') }]
        : arr,
    );
  }, [modoSemDup, temDuplicatasXml, pagXml, valorTotalNota]);

  const opcoesCategoria = useMemo(
    // Aceita varios formatos de tipo: 'DESPESA' (esperado), 'P' (Pagar — vem
    // do Consumer sem normalizacao), null (categoria criada na nuvem sem
    // tipo). 'RECEITA'/'R' ficam de fora — categoria de receber nao serve
    // pra contabilizar despesa de NFe.
    () => categorias.filter((c) => {
      const t = c.tipo;
      return t == null || t === 'DESPESA' || t === 'P';
    }),
    [categorias],
  );

  // Quando precisa criar contas a pagar?
  const vaiCriarContas = !noCartao && (temDuplicatasXml || (!temDuplicatasXml && modoSemDup !== 'avista'));
  // Cartão de débito (26/11/2026): sai da conta na hora, sempre 1x.
  const cartaoEhDebito = cartoes.some((c) => c.tipo === 'debito' && `${c.banco}|${c.final}` === cartaoSel);
  const nParcelasCartao = cartaoEhDebito ? 1 : Number(cartaoParcelas);
  const cartaoValido =
    !noCartao || (cartaoSel !== '' && Number.isInteger(nParcelasCartao) && nParcelasCartao >= 1 && nParcelasCartao <= 36);
  const precisaCategoria = vaiCriarContas && temFornecedor;

  // Validacao das parcelas manuais (modo manual ou celular)
  const parcelasValidas = useMemo(() => {
    if (noCartao || temDuplicatasXml || modoSemDup === 'avista') return true;
    if (parcelas.length === 0) return false;
    return parcelas.every(
      (p) =>
        p.dataVencimento && /^\d{4}-\d{2}-\d{2}$/.test(p.dataVencimento) &&
        Number(p.valor.replace(',', '.')) > 0,
    );
  }, [parcelas, modoSemDup, temDuplicatasXml, noCartao]);

  const podeConfirmar =
    (!precisaCategoria || categoriaId !== '') &&
    parcelasValidas &&
    cartaoValido &&
    !lendoXml &&
    !loading;

  // Forma de pagamento que o XML informa (<pag>), quando não há parcelas.
  const formasXml = pagXml?.formas ?? [];
  const xmlDizPago = formasXml.length > 0 && formasXml.every((f) => TPAG_PAGO.has(f.tPag));
  // Quanto a conta vale, pelo que a nota já diz: boleto informado no XML
  // (tPag 15) ou, sem ele, o total da nota. A foto do boleto não muda isso —
  // a SOLAR (1.674,00) virou conta de 3.617,69 pela foto borrada (29/10/2026).
  const valorBoletoXml = valorBoletoXmlDe(pagXml);
  const valorReferencia = valorBoletoXml > 0 ? valorBoletoXml : (valorTotalNota ?? 0) > 0 ? valorTotalNota : null;
  const valorRefTexto = valorReferencia != null ? valorReferencia.toFixed(2).replace('.', ',') : '';
  const fonteRef = valorBoletoXml > 0 ? 'o boleto do XML da nota' : 'o total da nota';
  const somaParcelas = parcelas.reduce((s, p) => s + (Number(p.valor.replace(',', '.')) || 0), 0);
  const parcelasDivergem =
    valorReferencia != null && !noCartao && !temDuplicatasXml && modoSemDup !== 'avista' && somaParcelas > 0 &&
    Math.abs(somaParcelas - valorReferencia) > Math.max(0.05, valorReferencia * 0.01);

  /** Aplica o que a foto leu numa parcela: vencimento só se não for antes da
   *  emissão; valor da foto só quando não há referência ou quando bate com ela. */
  function aplicarLeitura(
    p0: ParcelaForm,
    lido: { dataVencimento: string | null; valor: number | null },
    unica: boolean,
  ): { parcela: ParcelaForm; avisos: string[] } {
    const avisos: string[] = [];
    let venc = p0.dataVencimento;
    if (lido.dataVencimento) {
      if (dataEmissao && lido.dataVencimento < dataEmissao) {
        avisos.push(
          `a foto leu vencimento ${lido.dataVencimento.split('-').reverse().join('/')}, antes da emissão da nota — confira e digite`,
        );
      } else venc = lido.dataVencimento;
    }
    let valor = p0.valor;
    if (unica && valorReferencia != null) {
      valor = valorRefTexto;
      if (lido.valor != null && Math.abs(lido.valor - valorReferencia) > Math.max(0.05, valorReferencia * 0.01)) {
        avisos.push(
          `a foto leu ${brl(lido.valor)}, mas ${fonteRef} diz ${brl(valorReferencia)} — ficou o da nota`,
        );
      }
    } else if (lido.valor != null) {
      valor = String(lido.valor).replace('.', ',');
    }
    return { parcela: { dataVencimento: venc, valor }, avisos };
  }

  const textoFormasXml = formasXml
    .map((f) => `${NOME_TPAG[f.tPag] ?? `forma ${f.tPag}`}${f.vPag > 0 ? ` ${brl(f.vPag)}` : ''}${f.indPag === '1' ? ' (a prazo)' : ''}`)
    .join(' + ');

  function setParcela(i: number, campo: keyof ParcelaForm, valor: string) {
    setParcelas((arr) => arr.map((p, j) => (j === i ? { ...p, [campo]: valor } : p)));
  }

  function adicionarParcela() {
    setParcelas((arr) => [...arr, { dataVencimento: '', valor: '' }]);
  }

  function removerParcela(i: number) {
    setParcelas((arr) => arr.filter((_, j) => j !== i));
  }

  async function uploadBoleto(file: File) {
    setBoletoUploadando(true);
    setErro(null);
    try {
      const fd = new FormData();
      fd.append('arquivo', file);
      const r = await fetch(`/api/nota-compra/${notaId}/boleto`, {
        method: 'POST',
        body: fd,
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setErro(d.error ?? `HTTP ${r.status}`);
        return;
      }
      setBoletoStoragePath(d.storagePath);
      const ocr: OcrBoleto | null = d.ocr ?? null;
      setBoletoOcr(ocr);
      // Anexou o boleto justamente pra nao digitar: o que a IA leu manda na
      // primeira parcela. Refotografar substitui pela leitura nova, e o campo
      // continua editavel na mao.
      // Exceção: o valor que a nota já diz (boleto do XML ou total) manda —
      // a foto só confirma; divergiu, fica o da nota e aparece o aviso.
      if (ocr && ocr.confianca !== 'erro') {
        const p0 = parcelas[0] ?? { dataVencimento: '', valor: '' };
        const { parcela, avisos } = aplicarLeitura(p0, ocr, parcelas.length <= 1);
        setAvisoBoleto(avisos.length ? `⚠ ${avisos.join('; ')}.` : null);
        setParcelas((arr) => {
          const nova = [...arr];
          nova[0] = parcela;
          return nova;
        });
      }
    } catch (e) {
      setErro((e as Error).message);
    } finally {
      setBoletoUploadando(false);
      setBoletoInputKey((k) => k + 1);
    }
  }

  function limparBoleto() {
    setBoletoStoragePath(null);
    setBoletoOcr(null);
    setAvisoBoleto(null);
    setBoletoInputKey((k) => k + 1);
  }

  async function gerarTokenCelular() {
    setErro(null);
    try {
      const r = await fetch(`/api/nota-compra/${notaId}/token-boleto`, { method: 'POST' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setErro(d.error ?? `HTTP ${r.status}`);
        return;
      }
      setTokenCelular(d.token);
    } catch (e) {
      setErro((e as Error).message);
    }
  }

  async function confirmar() {
    // Todo pagamento nasce com a forma: sem "Como se paga?" não lança conta a
    // pagar (dono 25/11/2026). Cartão e à vista não criam conta — ficam de fora.
    if (vaiCriarContas) {
      try {
        const rf = await fetch(`/api/nota-compra/${notaId}/forma-pagamento`, { cache: 'no-store' });
        if (rf.ok) {
          const df = (await rf.json()) as { forma?: string | null };
          if (!df.forma) {
            setErro('Informe como se paga antes de lançar: Boleto (com o vencimento) ou Pix (com a chave) — logo acima.');
            return;
          }
        }
      } catch {
        /* sem rede: a rota de lançar responde */
      }
    }
    if (
      parcelasDivergem &&
      valorReferencia != null &&
      !confirm(
        `As parcelas somam ${brl(somaParcelas)}, mas ${fonteRef} diz ${brl(valorReferencia)}.\n\nLançar assim mesmo?`,
      )
    ) {
      return;
    }
    // flushSync forca pintar "Lançando..." e desabilitar o botao
    // imediatamente, em vez de esperar o fetch voltar (3-5s).
    flushSync(() => {
      setLoading(true);
      setErro(null);
    });
    try {
      // 1. Lança no estoque (cria contas a pagar a partir das duplicatas do XML, se houver)
      const rEstoque = await fetch(`/api/nota-compra/${notaId}/lancar-estoque`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          noCartao
            ? {
                categoriaId: null,
                cartao: {
                  banco: cartaoSel.split('|')[0],
                  final: cartaoSel.split('|')[1],
                  parcelas: nParcelasCartao,
                },
              }
            : { categoriaId: temDuplicatasXml ? categoriaId || null : null },
        ),
      });
      const dEstoque = await rEstoque.json().catch(() => ({}));
      if (!rEstoque.ok) {
        setErro(dEstoque.error ?? `HTTP ${rEstoque.status}`);
        return;
      }

      // 2. Se nao tem duplicatas XML e user escolheu modo manual/celular,
      //    cria parcelas manualmente
      let contasManualCriadas = 0;
      if (!noCartao && !temDuplicatasXml && modoSemDup !== 'avista') {
        const parcelasPayload = parcelas.map((p) => ({
          dataVencimento: p.dataVencimento,
          valor: Number(p.valor.replace(',', '.')),
        }));
        const rParc = await fetch(`/api/nota-compra/${notaId}/parcelas-manuais`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            categoriaId: categoriaId || null,
            parcelas: parcelasPayload,
            boletoStoragePath: boletoStoragePath ?? null,
          }),
        });
        const dParc = await rParc.json().catch(() => ({}));
        if (!rParc.ok) {
          setErro(`estoque ok, mas parcelas falharam: ${dParc.error ?? rParc.status}`);
          return;
        }
        contasManualCriadas = dParc.contasCriadas ?? 0;
      }

      const partes: string[] = [];
      if (dEstoque.lancados > 0) partes.push(`✓ ${dEstoque.lancados} item(ns) lançado(s)`);
      if (dEstoque.contasPagarCriadas > 0) partes.push(`💰 ${dEstoque.contasPagarCriadas} conta(s) (XML)`);
      if (contasManualCriadas > 0) partes.push(`💰 ${contasManualCriadas} parcela(s) manual(is)`);
      if (noCartao) {
        partes.push(
          `💳 no cartão ${cartaoSel.replace('|', ' final ')} em ${nParcelasCartao}x (sem conta a pagar)`,
        );
      } else if (!temDuplicatasXml && modoSemDup === 'avista') partes.push('compra à vista');
      onSuccess(partes.join(' · '));
    } catch (e) {
      setErro((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
      onClick={onFechar}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="max-h-[90vh] w-full max-w-xl space-y-4 overflow-y-auto rounded-xl border border-slate-200 bg-white p-5 shadow-lg"
      >
        <div>
          <h2 className="text-sm font-semibold text-slate-900">Lançar no estoque</h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Vai criar {pendentes} movimento(s) de entrada.
            {jaLancados > 0 && ` ${jaLancados} item(ns) já lançado(s) serão pulados.`}
          </p>
        </div>

        {lendoXml && (
          <div className="rounded-lg border border-sky-200 bg-sky-50 p-3 text-xs text-sky-900">
            🔎 Lendo a cobrança no XML da nota (SEFAZ)…
          </div>
        )}

        {/* === Paguei no cartão de crédito (opção à parte, desligada por padrão) === */}
        {!lendoXml && (
          <div className={`rounded-lg border p-3 ${noCartao ? 'border-violet-300 bg-violet-50' : 'border-slate-200 bg-white'}`}>
            <label className="flex cursor-pointer items-center gap-2 text-xs font-semibold text-slate-800">
              <input
                type="checkbox"
                checked={noCartao}
                onChange={(e) => setNoCartao(e.target.checked)}
                className="h-4 w-4"
              />
              💳 Paguei no cartão (crédito ou débito)
            </label>
            {noCartao && (
              <div className="mt-2 space-y-2">
                <div className="flex flex-wrap items-end gap-2">
                  <label className="text-[11px] text-slate-600">
                    Qual cartão *
                    <select
                      value={cartaoSel}
                      onChange={(e) => setCartaoSel(e.target.value)}
                      className="mt-0.5 block rounded-md border border-slate-300 px-2 py-1.5 text-sm"
                    >
                      <option value="">-- escolha --</option>
                      {cartoes.map((c) => (
                        <option key={`${c.banco}|${c.final}`} value={`${c.banco}|${c.final}`}>
                          {rotuloCartao(c)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="text-[11px] text-slate-600">
                    Em quantas vezes *
                    <input
                      type="number"
                      min={1}
                      max={36}
                      value={cartaoEhDebito ? '1' : cartaoParcelas}
                      disabled={cartaoEhDebito}
                      onChange={(e) => setCartaoParcelas(e.target.value)}
                      className="mt-0.5 block w-20 rounded-md border border-slate-300 px-2 py-1.5 text-sm"
                    />
                  </label>
                  {(valorTotalNota ?? 0) > 0 && nParcelasCartao >= 1 && (
                    <span className="pb-1.5 text-[11px] text-violet-900">
                      {nParcelasCartao}x de{' '}
                      <span className="font-mono font-semibold">{brl((valorTotalNota ?? 0) / nParcelasCartao)}</span>
                    </span>
                  )}
                </div>
                {cartoes.length === 0 && (
                  <p className="text-[11px] text-amber-700">
                    Nenhum cartão ainda: envie uma fatura em Financeiro → Cartões ou cadastre o cartão.
                  </p>
                )}
                <CadastrarCartao
                  notaId={notaId}
                  cartoes={cartoes}
                  contas={contasCartao}
                  onCadastrado={setCartaoSel}
                />
                {cartaoEhDebito && (
                  <p className="text-[10px] font-medium text-violet-900">
                    Cartão de débito: sai da conta na hora. Não cria conta a pagar; a nota fica ligada ao
                    débito do extrato da conta.
                  </p>
                )}
                <p className={`text-[10px] text-violet-900 ${cartaoEhDebito ? 'hidden' : ''}`}>
                  Não cria conta a pagar: quem paga é a fatura. A nota fica ligada ao cartão e mostra as
                  parcelas conforme as faturas forem entrando.
                </p>
              </div>
            )}
          </div>
        )}

        {/* === CASO 1: NFe traz duplicatas no XML === */}
        {!lendoXml && !noCartao && temDuplicatasXml && (
          <div className="rounded-lg border border-sky-200 bg-sky-50 p-3">
            <h3 className="text-xs font-semibold text-sky-900">
              💰 Contas a pagar (do XML)
            </h3>
            <p className="mt-0.5 text-[10px] text-sky-800">
              {duplicatasPendentes.length} parcela(s) — total{' '}
              <span className="font-mono font-semibold">{brl(totalDuplicatas)}</span>.
              Vão virar contas a pagar automaticamente.
            </p>
            <div className="mt-2 space-y-1 text-[11px]">
              {duplicatasPendentes.slice(0, 5).map((d, i) => (
                <div key={d.id} className="flex justify-between font-mono text-slate-700">
                  <span>Parcela {i + 1}/{duplicatasPendentes.length}</span>
                  <span>{new Date(d.dataVencimento + 'T00:00').toLocaleDateString('pt-BR')}</span>
                  <span className="font-semibold">{brl(Number(d.valor))}</span>
                </div>
              ))}
              {duplicatasPendentes.length > 5 && (
                <div className="text-[10px] text-sky-700">
                  + {duplicatasPendentes.length - 5} parcela(s)…
                </div>
              )}
            </div>
          </div>
        )}

        {/* === CASO 2: NFe não tem duplicatas === */}
        {!lendoXml && !noCartao && !temDuplicatasXml && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 space-y-3">
            <div>
              <h3 className="text-xs font-semibold text-amber-900">
                ℹ A NFe não traz cobrança no XML
              </h3>
              {formasXml.length > 0 && (
                <p className="mt-0.5 text-[11px] font-medium text-amber-900">
                  O XML diz: {textoFormasXml}
                  {xmlDizPago && modoSemDup === 'avista' && ' — pago na entrega, é só confirmar.'}
                </p>
              )}
              {avisoXml && (
                <p className="mt-0.5 text-[10px] text-slate-500">{avisoXml}</p>
              )}
              <p className="mt-0.5 text-[10px] text-amber-800">
                Como você quer registrar o pagamento?
              </p>
            </div>
            <div className="grid grid-cols-3 gap-2">
              <ButaoModoSemDup
                ativo={modoSemDup === 'avista'}
                onClick={() => setModoSemDup('avista')}
                emoji="💵"
                label="À vista"
                hint="Sem contas a pagar"
              />
              <ButaoModoSemDup
                ativo={modoSemDup === 'manual'}
                onClick={() => setModoSemDup('manual')}
                emoji="📎"
                label="Tenho o boleto"
                hint="Anexa agora"
              />
              <ButaoModoSemDup
                ativo={modoSemDup === 'celular'}
                onClick={() => {
                  setModoSemDup('celular');
                  if (!tokenCelular) void gerarTokenCelular();
                }}
                emoji="📱"
                label="Foto pelo celular"
                hint="Envia depois"
              />
            </div>

            {modoSemDup === 'celular' && tokenCelular && (
              <LinkCelular
                token={tokenCelular}
                boletos={boletosCelular}
                status={statusBoletos}
              />
            )}

            {(modoSemDup === 'manual' || modoSemDup === 'celular') && (
              <FormParcelasManual
                parcelas={parcelas}
                setParcela={setParcela}
                adicionarParcela={adicionarParcela}
                removerParcela={removerParcela}
                modo={modoSemDup}
                boletoStoragePath={boletoStoragePath}
                boletoUploadando={boletoUploadando}
                uploadBoleto={uploadBoleto}
                boletoOcr={boletoOcr}
                boletoInputKey={boletoInputKey}
                limparBoleto={limparBoleto}
              />
            )}

            {(modoSemDup === 'manual' || modoSemDup === 'celular') && valorReferencia != null && (
              <p className="text-[10px] text-amber-900">
                Valor da conta = {fonteRef}: <span className="font-mono font-semibold">{brl(valorReferencia)}</span>.
                {' '}A foto do boleto serve pro vencimento; o valor só muda se você digitar.
              </p>
            )}
            {avisoBoleto && (modoSemDup === 'manual' || modoSemDup === 'celular') && (
              <p className="rounded bg-rose-50 px-2 py-1 text-[11px] font-medium text-rose-800">{avisoBoleto}</p>
            )}
            {parcelasDivergem && valorReferencia != null && (
              <p className="rounded bg-rose-50 px-2 py-1 text-[11px] font-medium text-rose-800">
                ⚠ As parcelas somam {brl(somaParcelas)}, mas {fonteRef} diz {brl(valorReferencia)}.
              </p>
            )}
          </div>
        )}

        {/* Categoria — necessária se vai criar contas */}
        {precisaCategoria && (
          <div>
            <label className="block text-[11px] font-medium uppercase tracking-wide text-slate-500">
              Plano de contas (categoria) *
            </label>
            <select
              value={categoriaId}
              onChange={(e) => setCategoriaId(e.target.value)}
              className="mt-1 w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
            >
              <option value="">-- escolha uma categoria --</option>
              {opcoesCategoria.map((c) => (
                <option key={c.id} value={c.id}>{c.descricao}</option>
              ))}
            </select>
            {categoriaSugerida && categoriaId === categoriaSugerida.id && (
              <p className="mt-1 text-[10px] text-slate-500">↺ {categoriaSugerida.fonte}</p>
            )}
            {opcoesCategoria.length === 0 && (
              <p className="mt-1 text-[10px] text-amber-700">
                Nenhuma categoria DESPESA. Sincronize o plano de contas do PDV.
              </p>
            )}
          </div>
        )}

        {!temFornecedor && vaiCriarContas && (
          <div className="rounded bg-amber-50 px-2 py-1 text-[10px] text-amber-800">
            ⚠ Esta nota não tem fornecedor vinculado — não dá pra criar contas a pagar.
          </div>
        )}

        {vaiCriarContas && (
          <div className="rounded-md border-2 border-amber-300 bg-amber-50 p-2">
            <div className="mb-1 text-[11px] font-semibold text-amber-900">
              Como se paga? <span className="font-normal">obrigatório — sem isso não lança</span>
            </div>
            <FormaPagamentoNota notaId={notaId} compacto />
          </div>
        )}

        {erro && (
          <div className="rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-800">{erro}</div>
        )}

        <div className="flex justify-end gap-2 border-t border-slate-100 pt-3">
          <button
            type="button"
            onClick={onFechar}
            disabled={loading}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs hover:bg-slate-50 disabled:opacity-50"
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={confirmar}
            disabled={!podeConfirmar}
            className="rounded-md border border-emerald-700 bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
          >
            {loading ? 'Lançando...' : '✓ Confirmar lançamento'}
          </button>
        </div>
      </div>
    </div>
  );
}

function ButaoModoSemDup({
  ativo, onClick, emoji, label, hint,
}: {
  ativo: boolean;
  onClick: () => void;
  emoji: string;
  label: string;
  hint: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-lg border-2 p-2 text-left transition ${
        ativo
          ? 'border-amber-500 bg-white'
          : 'border-amber-200 bg-white/50 hover:border-amber-400'
      }`}
    >
      <div className="text-base">{emoji}</div>
      <div className="mt-0.5 text-[11px] font-semibold text-slate-900">{label}</div>
      <div className="text-[9px] text-slate-500">{hint}</div>
    </button>
  );
}

function LinkCelular({
  token,
  boletos,
  status,
}: {
  token: string;
  boletos: BoletoPendente[];
  status: {
    totalLido: number;
    totalNFe: number;
    falta: number;
    fechouTotal: boolean;
  } | null;
}) {
  const [copiado, setCopiado] = useState(false);
  const url = typeof window !== 'undefined'
    ? `${window.location.origin}/nota-boleto/${token}`
    : '';
  async function copiar() {
    await navigator.clipboard.writeText(url);
    setCopiado(true);
    setTimeout(() => setCopiado(false), 2000);
  }

  // QR igual ao do caixa (recebimento manual): aponta a câmera e cai direto
  // na página da foto — sem digitar/mandar link.
  const qrSvg = useMemo(() => {
    if (!url) return '';
    return new QRCode({
      content: url,
      padding: 2,
      width: 168,
      height: 168,
      color: '#0f172a',
      background: '#ffffff',
      ecl: 'M',
      join: true,
    }).svg();
  }, [url]);

  // Sem boletos ainda — mostra QR + link reserva
  if (boletos.length === 0) {
    return (
      <div className="rounded-lg border border-slate-200 bg-white p-2.5">
        <p className="text-[10px] font-medium text-slate-700">
          📱 Aponte a câmera do celular pro QR — abre direto a página da foto do boleto:
        </p>
        {qrSvg && (
          <div
            className="mx-auto mt-2 w-[168px] rounded-lg border border-slate-200 bg-white p-1"
            dangerouslySetInnerHTML={{ __html: qrSvg }}
          />
        )}
        <p className="mt-2 text-[9px] text-slate-400">
          Se o QR não funcionar, copie o link:
        </p>
        <div className="mt-1.5 flex items-center gap-2">
          <input
            type="text"
            readOnly
            value={url}
            className="flex-1 rounded border border-slate-200 bg-slate-50 px-2 py-1 font-mono text-[10px]"
            onClick={(e) => (e.target as HTMLInputElement).select()}
          />
          <button
            type="button"
            onClick={copiar}
            className="rounded border border-slate-300 bg-white px-2 py-1 text-[10px] hover:bg-slate-50"
          >
            {copiado ? '✓' : 'Copiar'}
          </button>
        </div>
        <p className="mt-1 text-[9px] text-slate-500">
          Cada foto que chegar é lida automaticamente (vencimento + valor).
          O total vai sendo somado até bater com o valor da NFe.
        </p>
      </div>
    );
  }

  // Tem boletos — mostra lista + status
  return (
    <div className="space-y-2">
      <div
        className={`rounded-lg border p-2.5 ${
          status?.fechouTotal
            ? 'border-emerald-300 bg-emerald-50'
            : 'border-amber-300 bg-amber-50'
        }`}
      >
        <p className="text-[11px] font-semibold">
          {status?.fechouTotal
            ? '✓ Total fechado!'
            : `⚠ Falta ${status ? brl(status.falta) : '—'}`}
        </p>
        {status && status.totalNFe > 0 && (
          <>
            <p className="mt-0.5 font-mono text-[10px]">
              Lido <span className="font-semibold">{brl(status.totalLido)}</span> /{' '}
              {brl(status.totalNFe)}
            </p>
            <div className="mt-1 h-1 overflow-hidden rounded-full bg-white/60">
              <div
                className={`h-full transition-all ${
                  status.fechouTotal ? 'bg-emerald-600' : 'bg-amber-600'
                }`}
                style={{
                  width: `${Math.min(100, (status.totalLido / status.totalNFe) * 100)}%`,
                }}
              />
            </div>
          </>
        )}
        {!status?.fechouTotal && (
          <p className="mt-1 text-[9px] text-amber-700">
            Esperando próxima(s) foto(s) pelo celular…
          </p>
        )}
      </div>

      {/* Grid de thumbnails dos boletos lidos */}
      <div className="grid grid-cols-2 gap-2">
        {boletos.map((b, i) => (
          <BoletoCard key={b.id} numero={i + 1} boleto={b} />
        ))}
      </div>
    </div>
  );
}

function BoletoCard({ numero, boleto }: { numero: number; boleto: BoletoPendente }) {
  const ehImagem = /\.(jpe?g|png|webp|heic)$/i.test(boleto.storagePath);
  const corBg =
    boleto.confianca === 'alta'
      ? 'border-emerald-200 bg-white'
      : boleto.confianca === 'media'
        ? 'border-amber-200 bg-white'
        : 'border-rose-200 bg-rose-50';
  return (
    <div className={`flex gap-2 rounded border ${corBg} p-1.5`}>
      {ehImagem && (
        <a href={boleto.url} target="_blank" rel="noopener noreferrer">
          <img
            src={boleto.url}
            alt={`boleto ${numero}`}
            className="h-12 w-12 rounded object-cover"
          />
        </a>
      )}
      <div className="flex-1 min-w-0">
        <p className="text-[10px] font-medium text-slate-700">Boleto {numero}</p>
        {boleto.valor != null ? (
          <p className="font-mono text-[11px] font-semibold text-slate-900">
            {brl(boleto.valor)}
          </p>
        ) : (
          <p className="text-[9px] text-rose-700">não lido</p>
        )}
        {boleto.dataVencimento && (
          <p className="font-mono text-[9px] text-slate-600">
            {new Date(boleto.dataVencimento + 'T00:00').toLocaleDateString('pt-BR')}
          </p>
        )}
      </div>
    </div>
  );
}

function FormParcelasManual({
  parcelas,
  setParcela,
  adicionarParcela,
  removerParcela,
  modo,
  boletoStoragePath,
  boletoUploadando,
  uploadBoleto,
  boletoOcr,
  boletoInputKey,
  limparBoleto,
}: {
  parcelas: ParcelaForm[];
  setParcela: (i: number, campo: keyof ParcelaForm, valor: string) => void;
  adicionarParcela: () => void;
  removerParcela: (i: number) => void;
  modo: ModoSemDup;
  boletoStoragePath: string | null;
  boletoUploadando: boolean;
  uploadBoleto: (f: File) => void;
  boletoOcr: OcrBoleto | null;
  boletoInputKey: number;
  limparBoleto: () => void;
}) {
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <h4 className="text-[11px] font-semibold text-slate-700">Parcelas</h4>
        <button
          type="button"
          onClick={adicionarParcela}
          className="text-[10px] text-sky-700 hover:underline"
        >
          + adicionar parcela
        </button>
      </div>
      {parcelas.map((p, i) => (
        <div key={i} className="flex items-center gap-2">
          <span className="w-12 font-mono text-[10px] text-slate-500">{i + 1}/{parcelas.length}</span>
          <input
            type="date"
            value={p.dataVencimento}
            onChange={(e) => setParcela(i, 'dataVencimento', e.target.value)}
            className="flex-1 rounded border border-slate-300 px-2 py-1 text-xs"
          />
          <input
            type="text"
            inputMode="decimal"
            placeholder="0,00"
            value={p.valor}
            onChange={(e) => setParcela(i, 'valor', e.target.value)}
            className="w-24 rounded border border-slate-300 px-2 py-1 text-right font-mono text-xs"
          />
          {parcelas.length > 1 && (
            <button
              type="button"
              onClick={() => removerParcela(i)}
              className="text-[10px] text-rose-600 hover:underline"
              title="remover parcela"
            >
              ×
            </button>
          )}
        </div>
      ))}

      {modo === 'manual' && (
        <div className="mt-2 rounded border border-slate-200 bg-white p-2">
          <label className="block text-[10px] font-medium text-slate-700">
            📎 Anexar boleto (PDF/imagem)
          </label>
          {boletoStoragePath ? (
            <div className="mt-1 space-y-1">
              <p className="text-[10px] text-emerald-700">
                ✓ Boleto anexado (será vinculado às parcelas)
              </p>
              {boletoOcr && boletoOcr.confianca !== 'erro' &&
              (boletoOcr.dataVencimento || boletoOcr.valor != null) ? (
                <p className="text-[10px] text-slate-600">
                  Li do boleto:{' '}
                  {boletoOcr.dataVencimento ? (
                    <span className="font-mono">
                      venc {boletoOcr.dataVencimento.split('-').reverse().join('/')}
                    </span>
                  ) : (
                    <span className="text-amber-700">venc não encontrado</span>
                  )}
                  {boletoOcr.valor != null && (
                    <span className="font-mono">
                      {' '}· R$ {boletoOcr.valor.toFixed(2).replace('.', ',')}
                    </span>
                  )}
                  {boletoOcr.confianca !== 'alta' && (
                    <span className="text-amber-700">
                      {' '}⚠ confiança {boletoOcr.confianca}
                      {boletoOcr.observacao ? ` — ${boletoOcr.observacao}` : ''}
                    </span>
                  )}
                  {' '}— confira acima.
                </p>
              ) : (
                <p className="text-[10px] text-amber-700">
                  Não consegui ler o vencimento
                  {boletoOcr?.observacao ? ` (${boletoOcr.observacao})` : ''}
                  . Tire outra foto ou preencha na mão.
                </p>
              )}
              <button
                type="button"
                onClick={limparBoleto}
                className="text-[10px] font-medium text-sky-700 hover:underline"
              >
                📷 Tirar outra foto
              </button>
            </div>
          ) : (
            <input
              key={boletoInputKey}
              type="file"
              accept="application/pdf,image/*"
              disabled={boletoUploadando}
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) uploadBoleto(f);
              }}
              className="mt-1 block w-full text-[10px] file:mr-2 file:rounded file:border-0 file:bg-slate-900 file:px-2 file:py-1 file:text-[10px] file:text-white"
            />
          )}
          {boletoUploadando && (
            <p className="mt-1 text-[10px] text-sky-700">⏳ Enviando e lendo o boleto…</p>
          )}
        </div>
      )}
    </div>
  );
}
