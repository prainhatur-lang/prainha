'use client';

// Cartão "Envio automático pelo WhatsApp" do relatório diário: o dono cadastra
// os números que recebem, liga/desliga o envio das 07:00 e manda na hora.

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { formatFone, pareceFixo } from '@/lib/format';
import { explicarErroWhatsapp, motivoErroWhatsapp } from '@/lib/whatsapp-erros';

interface Envio {
  id: string;
  dia: string;
  telefone: string;
  canal: string;
  origem: string;
  ok: boolean;
  erro: string | null;
  quando: string;
  statusEntrega?: string | null;
}

/** O que a Meta contou depois de aceitar (envio antigo, sem retorno gravado, fica "ok"). */
const ENTREGA: Record<string, string> = { lida: 'lido ✓✓', entregue: 'entregue ✓', enviada: 'aceito, não entregue ainda' };

interface Modelo {
  nome: string;
  situacao: 'aprovado' | 'em_analise' | 'recusado' | 'nao_existe' | 'indisponivel';
  detalhe: string | null;
  /** como o modelo está na Meta: posição do botão "Ver resumo" (null = sem botão) */
  botaoIndice?: number | null;
  textoPadrao?: boolean;
}

interface Props {
  organizacaoId: string;
  ativo: boolean;
  telefones: string[];
  /** manda o ponto em aberto no resumo */
  pontoAberto?: boolean;
  envios: Envio[];
  dia: string;
  diaRotulo: string;
  modelo: Modelo;
  textoModelo: string;
  /** quem recebe o relatório por casa (pro aviso do botão) */
  nomesPorCasa?: string[];
}

const SITUACAO: Record<Modelo['situacao'], { rotulo: string; cor: string }> = {
  aprovado: { rotulo: 'aprovado pela Meta', cor: 'text-emerald-700' },
  em_analise: { rotulo: 'em análise na Meta', cor: 'text-amber-700' },
  recusado: { rotulo: 'recusado pela Meta', cor: 'text-rose-700' },
  nao_existe: { rotulo: 'ainda não criado', cor: 'text-rose-700' },
  indisponivel: { rotulo: 'não consegui consultar', cor: 'text-slate-500' },
};

const CANAL: Record<string, string> = {
  modelo: 'aviso curto (modelo)',
  texto: 'relatório completo',
  toque: 'pediu o relatório',
  mensal: 'resultado do mês',
  reservas: 'reservas do dia',
  ponto: 'aviso de ponto fora da escala',
};
const ORIGEM: Record<string, string> = {
  cron: 'automático das 07:00',
  manual: 'enviado pela tela',
  toque: 'toque no botão',
  pedido: 'pedido por mensagem',
};

const espera = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));

function diaCurto(ymd: string): string {
  const [, m, d] = ymd.split('-');
  return `${d}/${m}`;
}

export function EnvioCard({
  organizacaoId,
  ativo: ativoInicial,
  telefones,
  pontoAberto: pontoAbertoInicial = true,
  envios,
  dia,
  diaRotulo,
  modelo: modeloInicial,
  textoModelo,
  nomesPorCasa = [],
}: Props) {
  const router = useRouter();
  const [ativo, setAtivo] = useState(ativoInicial);
  const [pontoAberto, setPontoAberto] = useState(pontoAbertoInicial);
  const [texto, setTexto] = useState(telefones.map((t) => formatFone(t)).join('\n'));
  const [salvando, setSalvando] = useState(false);
  const [enviando, setEnviando] = useState(false);
  const [msg, setMsg] = useState<{ tom: 'ok' | 'erro'; txt: string } | null>(null);
  // "Enviar agora": a Meta aceita o envio e só depois, pelo webhook, diz se recusou
  // a entrega (04/10: "Enviado" em verde e a mensagem barrada por falta de pagamento).
  // A tela guarda quais envios já existiam e confere os novos antes de dizer que foi.
  const [conferencia, setConferencia] = useState<{
    antes: string[];
    fase: 'aguardando' | 'pronto';
    txtOk: string;
  } | null>(null);
  const ultimoPorFone = new Map<string, Envio>();
  if (conferencia) {
    for (const e of envios) {
      if (conferencia.antes.includes(e.id) || e.canal === 'toque') continue;
      if (!ultimoPorFone.has(e.telefone)) ultimoPorFone.set(e.telefone, e);
    }
  }
  const recusados = [...ultimoPorFone.values()].filter((e) => !e.ok);
  // Último envio da casa barrado por pagamento: vale pra tudo que a casa inicia.
  const ultimoDaCasa = envios.find((e) => e.canal !== 'toque');
  const semPagamento = !!ultimoDaCasa && !ultimoDaCasa.ok && motivoErroWhatsapp(ultimoDaCasa.erro) === 'pagamento';
  // O que a tela acabou de saber da Meta vale até o servidor mandar o modelo de novo
  // (router.refresh) — senão o cartão ficava em "ainda não criado" depois de aprovado.
  const [modeloLocal, setModeloLocal] = useState<{ de: Modelo; valor: Modelo } | null>(null);
  const modelo = modeloLocal && modeloLocal.de === modeloInicial ? modeloLocal.valor : modeloInicial;
  const setModelo = (valor: Modelo) => setModeloLocal({ de: modeloInicial, valor });
  const existe = modelo.situacao === 'aprovado' || modelo.situacao === 'em_analise' || modelo.situacao === 'recusado';
  /** modelo criado na mão, sem o botão de resposta rápida */
  const semBotao = existe && modelo.botaoIndice === null;
  const [criando, setCriando] = useState(false);
  const [corrigindo, setCorrigindo] = useState(false);
  const [conferindo, setConferindo] = useState(false);
  const [msgModelo, setMsgModelo] = useState<string | null>(null);

  const linhas = texto
    .split(/[\n,;]+/)
    .map((l) => l.trim())
    .filter(Boolean);
  const fixos = linhas.filter((l) => pareceFixo(l));

  async function salvar() {
    setSalvando(true);
    setMsg(null);
    setConferencia(null);
    try {
      const r = await fetch('/api/relatorios/diario/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ organizacaoId, ativo, telefones: linhas, pontoAberto }),
      });
      const j = (await r.json().catch(() => null)) as { error?: string; config?: { telefones: string[] } } | null;
      if (!r.ok) {
        setMsg({ tom: 'erro', txt: j?.error ?? 'Não consegui salvar.' });
        return;
      }
      if (j?.config) setTexto(j.config.telefones.map((t) => formatFone(t)).join('\n'));
      setMsg({ tom: 'ok', txt: 'Salvo.' });
      router.refresh();
    } catch {
      setMsg({ tom: 'erro', txt: 'Sem conexão — tente de novo.' });
    } finally {
      setSalvando(false);
    }
  }

  async function enviarAgora() {
    if (!window.confirm(`Mandar agora o relatório de ${diaRotulo} pros números cadastrados?`)) return;
    setEnviando(true);
    setMsg(null);
    setConferencia(null);
    const antes = envios.map((e) => e.id);
    let acompanhar = false;
    try {
      const r = await fetch('/api/relatorios/diario/enviar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ organizacaoId, dia }),
      });
      const j = (await r.json().catch(() => null)) as
        | { error?: string; resultados?: Array<{ telefone: string; canal: string; ok: boolean; erro?: string }> }
        | null;
      if (!r.ok) {
        setMsg({ tom: 'erro', txt: j?.error ?? 'Não consegui enviar.' });
        return;
      }
      const res = j?.resultados ?? [];
      const falhas = res.filter((x) => !x.ok);
      if (falhas.length) {
        setMsg({
          tom: 'erro',
          txt: falhas.map((f) => `${formatFone(f.telefone)}: ${f.erro ?? 'não foi'}`).join(' · '),
        });
      } else {
        const soAviso = res.every((x) => x.canal === 'modelo');
        setConferencia({
          antes,
          fase: 'aguardando',
          txtOk: !soAviso
            ? 'Relatório enviado no WhatsApp.'
            : semBotao
              ? 'Enviado o aviso com os números do dia — responda "relatório" na conversa pra receber o relatório completo.'
              : 'Enviado o aviso com o botão "Ver resumo" — toque nele no WhatsApp pra receber o relatório completo.',
        });
        acompanhar = true;
      }
      router.refresh();
    } catch {
      setMsg({ tom: 'erro', txt: 'Sem conexão — tente de novo.' });
    } finally {
      setEnviando(false);
    }
    if (!acompanhar) return;
    // A recusa chega em segundos; relê os envios antes de dar por entregue.
    for (const ms of [4000, 6000, 6000]) {
      await espera(ms);
      router.refresh();
    }
    await espera(1500);
    setConferencia((c) => (c && c.antes === antes ? { ...c, fase: 'pronto' } : c));
  }

  // Resultado do último mês fechado (todas as casas) pros números acima.
  const [enviandoMes, setEnviandoMes] = useState(false);
  const [msgMes, setMsgMes] = useState<{ tom: 'ok' | 'erro'; txt: string } | null>(null);
  const nomeMes = (() => {
    const d = new Date(`${dia}T12:00:00`);
    d.setDate(d.getDate() + 1);
    d.setMonth(d.getMonth() - 1);
    return d.toLocaleDateString('pt-BR', { month: 'long' });
  })();
  async function enviarMes() {
    if (!window.confirm(`Mandar agora o resultado de ${nomeMes} (todas as casas) pros números cadastrados?`)) return;
    setEnviandoMes(true);
    setMsgMes(null);
    try {
      const r = await fetch('/api/relatorios/diario/enviar-mes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ organizacaoId }),
      });
      const j = (await r.json().catch(() => null)) as
        | { error?: string; resultados?: Array<{ telefone: string; ok: boolean; erro?: string }> }
        | null;
      if (!r.ok) {
        setMsgMes({ tom: 'erro', txt: j?.error ?? 'Não consegui enviar.' });
        return;
      }
      const falhas = (j?.resultados ?? []).filter((x) => !x.ok);
      setMsgMes(
        falhas.length
          ? { tom: 'erro', txt: falhas.map((f) => `${formatFone(f.telefone)}: ${f.erro ?? 'não foi'}`).join(' · ') }
          : { tom: 'ok', txt: `Resultado de ${nomeMes} enviado no WhatsApp.` },
      );
      router.refresh();
    } catch {
      setMsgMes({ tom: 'erro', txt: 'Sem conexão — tente de novo.' });
    } finally {
      setEnviandoMes(false);
    }
  }

  const [enviandoCasas, setEnviandoCasas] = useState(false);
  const [msgCasas, setMsgCasas] = useState<{ tom: 'ok' | 'erro'; txt: string } | null>(null);
  async function enviarCasas() {
    if (!window.confirm(`Mandar agora o relatório por casa${nomesPorCasa.length ? ` (${nomesPorCasa.join(', ')})` : ''}, os dias que ainda não foram?`)) return;
    setEnviandoCasas(true);
    setMsgCasas(null);
    try {
      const r = await fetch('/api/relatorios/diario/enviar-casas', { method: 'POST' });
      const j = (await r.json().catch(() => null)) as
        | { error?: string; resultados?: Array<{ nome: string; dia: string; ok: boolean; erro?: string }> }
        | null;
      if (!r.ok) {
        setMsgCasas({ tom: 'erro', txt: j?.error ?? 'Não consegui enviar.' });
        return;
      }
      const res = j?.resultados ?? [];
      const falha = res.find((x) => !x.ok);
      setMsgCasas(
        falha
          ? { tom: 'erro', txt: `${falha.nome} ${diaCurto(falha.dia)}: ${falha.erro ?? 'não foi'} (${res.filter((x) => x.ok).length} enviados antes)` }
          : { tom: 'ok', txt: res.length ? `Enviados ${res.length} dias (${diaCurto(res[0].dia)} a ${diaCurto(res[res.length - 1].dia)}).` : 'Nada pendente — todos os dias já foram.' },
      );
      router.refresh();
    } catch {
      setMsgCasas({ tom: 'erro', txt: 'Sem conexão — tente de novo.' });
    } finally {
      setEnviandoCasas(false);
    }
  }

  async function criarModelo() {
    if (
      !window.confirm(
        `Criar o modelo "${modelo.nome}" na conta do WhatsApp da casa e mandar pra análise da Meta?`,
      )
    )
      return;
    setCriando(true);
    setMsgModelo(null);
    try {
      const r = await fetch('/api/relatorios/diario/modelo', { method: 'POST' });
      const j = (await r.json().catch(() => null)) as { error?: string; modelo?: Modelo } | null;
      if (j?.modelo && j.modelo.situacao !== 'indisponivel') setModelo(j.modelo);
      if (!r.ok) setMsgModelo(j?.error ?? 'A Meta não aceitou criar o modelo.');
    } catch {
      setMsgModelo('Sem conexão — tente de novo.');
    } finally {
      setCriando(false);
    }
  }

  async function corrigirModelo() {
    if (
      !window.confirm(
        `Pôr o botão "Ver resumo" no modelo "${modelo.nome}"? A Meta analisa de novo (costuma levar minutos); enquanto isso o aviso só entra pra quem falou com o número da casa nas últimas 24 h.`,
      )
    )
      return;
    setCorrigindo(true);
    setMsgModelo(null);
    try {
      const r = await fetch('/api/relatorios/diario/modelo', { method: 'PATCH' });
      const j = (await r.json().catch(() => null)) as { error?: string; modelo?: Modelo } | null;
      if (j?.modelo && j.modelo.situacao !== 'indisponivel') setModelo(j.modelo);
      if (!r.ok) setMsgModelo(j?.error ?? 'A Meta não aceitou a correção.');
    } catch {
      setMsgModelo('Sem conexão — tente de novo.');
    } finally {
      setCorrigindo(false);
    }
  }

  async function conferirModelo() {
    setConferindo(true);
    setMsgModelo(null);
    try {
      const r = await fetch('/api/relatorios/diario/modelo', { cache: 'no-store' });
      const j = (await r.json().catch(() => null)) as { error?: string; modelo?: Modelo } | null;
      if (j?.modelo) setModelo(j.modelo);
      else setMsgModelo(j?.error ?? 'Não consegui consultar a Meta.');
    } catch {
      setMsgModelo('Sem conexão — tente de novo.');
    } finally {
      setConferindo(false);
    }
  }

  return (
    <section className="rounded-xl border border-slate-200 bg-white p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">Envio automático pelo WhatsApp</h2>
          <p className="mt-1 max-w-2xl text-xs text-slate-500">
            Todo dia às 07:00 o sistema manda o relatório do dia anterior, das casas todas, pros números abaixo. A
            qualquer hora também dá pra escrever <strong>relatório</strong> (ou <strong>relatório hoje</strong>,{' '}
            <strong>relatório 02/10</strong>) pro WhatsApp da casa e ele responde na hora.
          </p>
        </div>
        <div className="flex flex-col gap-1.5">
          <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-700">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-slate-300"
              checked={ativo}
              onChange={(e) => setAtivo(e.target.checked)}
            />
            Enviar todo dia às 07:00
          </label>
          <label
            className="flex cursor-pointer items-center gap-2 text-sm text-slate-700"
            title="Entrada sem saída (ou saída sem entrada) dos últimos 7 dias, com link pra corrigir"
          >
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-slate-300"
              checked={pontoAberto}
              onChange={(e) => setPontoAberto(e.target.checked)}
            />
            Incluir ponto em aberto
          </label>
          <span className="text-[11px] text-slate-500">Vale depois de salvar.</span>
        </div>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <div>
          <label className="text-xs font-medium text-slate-700" htmlFor="relatorio-telefones">
            Quem recebe (um WhatsApp por linha, com DDD)
          </label>
          <textarea
            id="relatorio-telefones"
            className="mt-1 h-28 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-slate-500 focus:outline-none"
            placeholder="(79) 99999-0000"
            value={texto}
            onChange={(e) => setTexto(e.target.value)}
          />
          {fixos.length > 0 && (
            <p className="mt-1 text-xs text-amber-700">
              {fixos.join(', ')} parece telefone fixo — fixo não recebe WhatsApp.
            </p>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={salvar}
              disabled={salvando}
              className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-50"
            >
              {salvando ? 'Salvando…' : 'Salvar'}
            </button>
            <button
              type="button"
              onClick={enviarAgora}
              disabled={enviando || telefones.length === 0}
              title={telefones.length === 0 ? 'Salve um número primeiro' : undefined}
              className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              {enviando ? 'Enviando…' : `Enviar agora (${diaCurto(dia)})`}
            </button>
            {msg && (
              <span className={`text-xs ${msg.tom === 'ok' ? 'text-emerald-700' : 'text-rose-700'}`}>{msg.txt}</span>
            )}
            <button
              type="button"
              onClick={enviarMes}
              disabled={enviandoMes || telefones.length === 0}
              title={telefones.length === 0 ? 'Salve um número primeiro' : undefined}
              className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              {enviandoMes ? 'Enviando…' : `Enviar o mês (${nomeMes})`}
            </button>
            {msgMes && (
              <span className={`text-xs ${msgMes.tom === 'ok' ? 'text-emerald-700' : 'text-rose-700'}`}>{msgMes.txt}</span>
            )}
            <button
              type="button"
              onClick={enviarCasas}
              disabled={enviandoCasas}
              className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              {enviandoCasas ? 'Enviando…' : 'Enviar por casa'}
            </button>
            {msgCasas && (
              <span className={`text-xs ${msgCasas.tom === 'ok' ? 'text-emerald-700' : 'text-rose-700'}`}>{msgCasas.txt}</span>
            )}
            {conferencia && recusados.length === 0 && (
              <span className={`text-xs ${conferencia.fase === 'pronto' ? 'text-emerald-700' : 'text-slate-500'}`}>
                {conferencia.fase === 'pronto' ? conferencia.txtOk : 'A Meta aceitou o envio — conferindo se entregou…'}
              </span>
            )}
          </div>
          {conferencia && recusados.length > 0 && (
            <p className="mt-2 text-xs text-rose-700">
              <strong>Não chegou.</strong>{' '}
              {recusados
                .map((e) => `${formatFone(e.telefone)}: ${explicarErroWhatsapp(e.erro) ?? e.erro ?? 'a Meta recusou a entrega'}`)
                .join(' · ')}
            </p>
          )}
          {semPagamento && (
            <div className="mt-3 rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
              <p>
                <strong>A Meta está barrando as mensagens que a casa inicia:</strong> a conta do WhatsApp está sem forma
                de pagamento válida (ou sem saldo). Vale pra tudo que sai sem o cliente ter escrito antes — este
                relatório, lembrete de reserva, cotação, pedido de compra.
              </p>
              <p className="mt-1">
                Acerto na Meta: Gerenciador do WhatsApp → Visão geral → <strong>Adicionar forma de pagamento</strong>.
                Se já tiver valor em aberto, é em Cobrança e pagamentos → Contas do WhatsApp Business → a conta do
                número da casa → <strong>Pagar agora</strong> (cada conta do WhatsApp tem o cartão dela; saldo de
                anúncio ou cartão de outra conta não vale).
                Depois toque em <strong>Enviar agora</strong> pra conferir. Enquanto isso, escrever{' '}
                <strong>relatório</strong> pro WhatsApp da casa traz o relatório completo, de graça.
              </p>
            </div>
          )}
          <p className="mt-3 text-[11px] leading-relaxed text-slate-400">
            Regra do WhatsApp: mensagem longa só entra até 24 h depois que a pessoa falou com o número da casa. Fora
            disso vai um aviso curto com os números do dia (modelo <code>{modelo.nome}</code>).{' '}
            {semBotao
              ? 'Respondendo "relatório" na conversa, o relatório completo chega.'
              : 'Um toque no botão "Ver resumo" e o relatório completo chega.'}
          </p>
          <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700">
            <p>
              Modelo <code>{modelo.nome}</code>:{' '}
              <strong className={SITUACAO[modelo.situacao].cor}>{SITUACAO[modelo.situacao].rotulo}</strong>
              {modelo.detalhe ? <span className="text-slate-500"> — {modelo.detalhe}</span> : null}{' '}
              <button
                type="button"
                onClick={conferirModelo}
                disabled={conferindo}
                className="text-slate-500 underline hover:text-slate-700 disabled:opacity-50"
              >
                {conferindo ? 'conferindo…' : 'conferir de novo'}
              </button>
            </p>
            {modelo.situacao === 'aprovado' && (
              <p className="mt-1 text-slate-500">O aviso das 07:00 chega mesmo sem conversa aberta.</p>
            )}
            {modelo.situacao === 'em_analise' && (
              <p className="mt-1 text-slate-500">
                A Meta costuma responder em minutos. Enquanto isso, escreva <strong>relatório</strong> pro WhatsApp da
                casa que ele chega na hora.
              </p>
            )}
            {(modelo.situacao === 'nao_existe' || modelo.situacao === 'recusado') && (
              <>
                <p className="mt-1 text-slate-500">
                  Sem ele o aviso das 07:00 só entra pra quem falou com o número da casa nas últimas 24 h.
                  {modelo.situacao === 'recusado'
                    ? ' Recusado se resolve no painel da Meta (editar e reenviar o modelo).'
                    : ''}
                </p>
                <p className="mt-2 text-slate-500">Texto do corpo:</p>
                <pre className="mt-1 whitespace-pre-wrap rounded border border-slate-200 bg-white p-2 font-sans text-[11px] text-slate-600">
                  {textoModelo}
                </pre>
                <p className="mt-1 text-slate-500">
                  Mais um botão de <strong>resposta rápida</strong> escrito <strong>Ver resumo</strong> (na Meta: Botões
                  → Adicionar botão — não vai no texto do corpo).
                </p>
              </>
            )}
            {semBotao && (
              <div className="mt-2 rounded border border-amber-200 bg-amber-50 p-2 text-amber-800">
                <p>
                  O modelo está na Meta <strong>sem o botão &quot;Ver resumo&quot;</strong>. O aviso das 07:00 chega do
                  mesmo jeito, com os números do dia; pra receber o relatório completo, responda{' '}
                  <strong>relatório</strong> na conversa.
                </p>
                {modelo.situacao !== 'em_analise' && (
                  <button
                    type="button"
                    onClick={corrigirModelo}
                    disabled={corrigindo}
                    className="mt-2 rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-50"
                  >
                    {corrigindo ? 'Corrigindo…' : 'Corrigir modelo (pôr o botão)'}
                  </button>
                )}
              </div>
            )}
            {modelo.situacao === 'nao_existe' && (
              <button
                type="button"
                onClick={criarModelo}
                disabled={criando}
                className="mt-2 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
              >
                {criando ? 'Criando…' : 'Criar modelo na Meta'}
              </button>
            )}
            {msgModelo && <p className="mt-2 text-rose-700">{msgModelo}</p>}
          </div>
        </div>

        <div>
          <p className="text-xs font-medium text-slate-700">Últimos envios</p>
          {envios.length === 0 ? (
            <p className="mt-1 text-xs text-slate-400">Nenhum envio ainda.</p>
          ) : (
            <ul className="mt-1 divide-y divide-slate-100 text-xs">
              {envios.map((e) => (
                <li key={e.id} className="flex items-start justify-between gap-3 py-1.5">
                  <span className="text-slate-700">
                    <span className="text-slate-400">{e.quando}</span> · {formatFone(e.telefone)} ·{' '}
                    {CANAL[e.canal] ?? e.canal} de {diaCurto(e.dia)}
                    <span className="text-slate-400"> ({ORIGEM[e.origem] ?? e.origem})</span>
                    {!e.ok && e.erro ? (
                      <span className="block text-rose-700">
                        {explicarErroWhatsapp(e.erro) ?? e.erro}
                        {explicarErroWhatsapp(e.erro) ? (
                          <span className="block text-[10px] text-slate-400">{e.erro}</span>
                        ) : null}
                      </span>
                    ) : null}
                  </span>
                  <span className={e.ok ? 'shrink-0 text-emerald-700' : 'shrink-0 text-rose-700'}>
                    {e.ok ? (e.statusEntrega ? ENTREGA[e.statusEntrega] ?? 'ok' : 'ok') : 'falhou'}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
