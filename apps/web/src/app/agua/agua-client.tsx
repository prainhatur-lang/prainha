'use client';

// Tela "Água do Prainha" (visualização). Atualiza sozinha a cada 30 s.

import { useEffect, useState } from 'react';
import type { AguaBomba, AguaEstado, AguaPlaca, AguaRetrolavagem, AguaComando, AguaNivelPonto } from '@/lib/agua';
import type { AguaTuyaBomba } from '@/lib/agua-tuya';

/** Leitura dos disjuntores mais velha que isso não vale como "agora". */
const TUYA_VALE_MIN = 5;
const dec = (n: number | null | undefined, casas: number) =>
  n == null ? '—' : n.toLocaleString('pt-BR', { minimumFractionDigits: casas, maximumFractionDigits: casas });

/** O que o disjuntor inteligente da bomba mede (só leitura). */
function LinhaDisjuntor({ t, velha, quandoLido }: { t: AguaTuyaBomba | null; velha: boolean; quandoLido: string }) {
  if (!t) return null;
  if (t.erro) return <div className="mt-1 text-xs text-[#b26a00]">Disjuntor: sem leitura ({t.erro})</div>;
  if (velha) return <div className="mt-1 text-xs text-[#b26a00]">Disjuntor: sem leitura nova desde {quandoLido}</div>;
  return (
    <div className="mt-1 space-y-0.5 text-xs text-[#5b6f75]">
      <div>
        Disjuntor{' '}
        <b className={t.ligado === false ? 'text-[#b26a00]' : 'text-slate-800'}>
          {t.ligado == null ? '—' : t.ligado ? 'ligado' : 'desligado'}
        </b>
        {t.online === false && <b className="text-[#c0302b]"> · fora do ar (sem Wi-Fi)</b>}
      </div>
      <div>
        {dec(t.tensaoV, 1)} V · {t.potenciaW == null ? '—' : Math.round(t.potenciaW).toLocaleString('pt-BR')} W ·{' '}
        {dec(t.energiaKwh, 2)} kWh
      </div>
      <div>
        {t.temperaturaC == null ? '' : `${dec(t.temperaturaC, 0)} °C · `}
        {t.fugaMa == null ? '' : `fuga ${dec(t.fugaMa, 0)} mA · `}
        {t.falha ? <b className="text-[#c0302b]">disjuntor acusa falha (código {t.falha})</b> : 'sem falha no disjuntor'}
      </div>
    </div>
  );
}

const INTERVALO_MS = 30_000;
const FUSO = 'America/Maceio';

const CAIXAS = [
  { chave: 'nivelTerrea', nome: 'Térrea', cap: 5000, nota: 'Recebe dos poços pelo filtro de ferro e manganês; clora e decanta' },
  { chave: 'nivelIntermediaria', nome: 'Intermediária', cap: 10000, nota: 'Irrigação' },
  { chave: 'nivelSuperior', nome: 'Superior', cap: 10000, nota: 'Consumo do restaurante' },
] as const;

const litros = (pct: number | null, cap: number) =>
  pct == null ? '—' : Math.round((pct * cap) / 100).toLocaleString('pt-BR');

// Caixas (dono, 08/12/2026: "uma coisa mais bonita"): onda na superfície, seta e
// bolhas quando enche, seta pra baixo quando esvazia, gráfico das últimas 6 h.
// Só aparência — mesmas contas da tela da loja.
type ChaveCaixa = (typeof CAIXAS)[number]['chave'];
const CSS_CAIXAS = `
.cx-onda{position:absolute;left:0;right:0;height:12px;margin-bottom:-1px;overflow:hidden;pointer-events:none}
.cx-onda svg{position:absolute;left:0;bottom:0;width:200%;height:12px;animation:cxOnda 6s linear infinite}
.cx-onda svg path{fill:#62c3de}.cx-onda svg.o2{animation-duration:9s;animation-direction:reverse;opacity:.45}
.cx-onda.baixa svg path{fill:#f3a79d}
@keyframes cxOnda{from{transform:translateX(0)}to{transform:translateX(-50%)}}
.cx-bolha{position:absolute;bottom:2px;width:6px;height:6px;border-radius:50%;background:rgba(255,255,255,.8);opacity:0;animation:cxBolha 3s ease-in infinite}
@keyframes cxBolha{0%{transform:translateY(0) scale(.6);opacity:0}15%{opacity:.9}100%{transform:translateY(-170px) scale(1.1);opacity:0}}
.cx-seta{position:absolute;left:50%;top:50px;width:30px;height:30px;margin-left:-15px;pointer-events:none;filter:drop-shadow(0 0 3px rgba(255,255,255,.95))}
.cx-seta svg{width:100%;height:100%;display:block}.cx-seta path{fill:none;stroke-width:3.2;stroke-linecap:round;stroke-linejoin:round}
.cx-seta.sobe path{stroke:#0d6f8a}.cx-seta.desce path{stroke:#b26a00}
.cx-seta.sobe{animation:cxSobe 1.6s ease-in-out infinite}.cx-seta.desce{animation:cxDesce 1.6s ease-in-out infinite}
@keyframes cxSobe{0%{transform:translateY(10px);opacity:0}40%{opacity:1}100%{transform:translateY(-10px);opacity:0}}
@keyframes cxDesce{0%{transform:translateY(-10px);opacity:0}40%{opacity:1}100%{transform:translateY(10px);opacity:0}}
@media(prefers-reduced-motion:reduce){.cx-onda svg,.cx-bolha,.cx-seta{animation:none}.cx-bolha{display:none}.cx-seta{opacity:1}}
`;
const ONDA_D = 'M0 6 Q12.5 0 25 6 T50 6 T75 6 T100 6 T125 6 T150 6 T175 6 T200 6 V12 H0 Z';

/** Série [ms, %] da caixa: médias de 5 min + a leitura atual. */
function serieCaixa(hist: AguaNivelPonto[], chave: ChaveCaixa, atual: number | null, atualMs: number | null): [number, number][] {
  const r: [number, number][] = [];
  for (const x of hist) if (x[chave] != null) r.push([x.t * 1000, Number(x[chave])]);
  if (atual != null && atualMs != null && (!r.length || atualMs > r[r.length - 1][0])) r.push([atualMs, atual]);
  return r;
}

/** %/hora pela reta das leituras dos últimos 35 min; null = poucas leituras ou leitura velha. */
function ritmoCaixa(serie: [number, number][], atualMs: number | null, agora: number | null): number | null {
  if (atualMs == null || agora == null || agora - atualMs > 10 * 60_000) return null;
  const s = serie.filter((q) => q[0] >= atualMs - 35 * 60_000);
  const n = s.length;
  if (n < 3 || s[n - 1][0] - s[0][0] < 10 * 60_000) return null;
  const mx = s.reduce((a, q) => a + q[0], 0) / n;
  const my = s.reduce((a, q) => a + q[1], 0) / n;
  let nu = 0;
  let de = 0;
  for (const [x, y] of s) {
    nu += (x - mx) * (y - my);
    de += (x - mx) * (x - mx);
  }
  return de ? (nu / de) * 3_600_000 : null;
}

function duracao(hs: number): string {
  const m = Math.round(hs * 60);
  if (m < 60) return `${Math.max(1, m)} min`;
  const hh = Math.floor(m / 60);
  const mm = m % 60;
  if (hh >= 3) return `${Math.round(m / 60)} h`;
  return `${hh} h${mm ? ` ${String(mm).padStart(2, '0')}` : ''}`;
}

function TendenciaCaixa({ pct, cap, ritmo, minimo }: { pct: number | null; cap: number; ritmo: number | null; minimo?: number }) {
  if (pct == null) return null;
  if (ritmo == null) return <div className="mt-1 text-[13px] text-[#5b6f75]">Tendência: juntando leituras</div>;
  const lh = (Math.round((Math.abs(ritmo) * cap) / 100 / 10) * 10).toLocaleString('pt-BR');
  if (ritmo >= 2) {
    const q = pct < 99 ? (100 - pct) / ritmo : null;
    return (
      <div className="mt-1 flex flex-wrap items-baseline gap-x-1.5 text-[13px] font-bold leading-snug text-[#0d6f8a]">
        <span>▲ Enchendo</span>
        <small className="text-xs font-medium text-[#5b6f75]">+{lh} L/h{q != null && q < 24 ? ` · cheia em ~${duracao(q)}` : ''}</small>
      </div>
    );
  }
  if (ritmo <= -2) {
    const alvo = minimo != null && pct > minimo ? minimo : 0;
    const q = (pct - alvo) / -ritmo;
    return (
      <div className="mt-1 flex flex-wrap items-baseline gap-x-1.5 text-[13px] font-bold leading-snug text-[#b26a00]">
        <span>▼ Esvaziando</span>
        <small className="text-xs font-medium text-[#5b6f75]">
          −{lh} L/h{pct > alvo && q < 24 ? ` · ${alvo ? 'no mínimo' : 'vazia'} em ~${duracao(q)}` : ''}
        </small>
      </div>
    );
  }
  return (
    <div className="mt-1 flex flex-wrap items-baseline gap-x-1.5 text-[13px] font-bold leading-snug text-[#5b6f75]">
      <span>● Estável</span>
      <small className="text-xs font-medium">sem variação nos últimos 30 min</small>
    </div>
  );
}

function GraficoCaixa({ serie, agora, minimo }: { serie: [number, number][]; agora: number | null; minimo?: number }) {
  if (agora == null) return null;
  const t0 = agora - 6 * 3_600_000;
  const pts = serie.filter((q) => q[0] >= t0);
  if (pts.length < 2) return null;
  const W = 120;
  const H = 36;
  // escala segue os níveis do período (pelo menos 10 pontos de %), senão a linha fica reta
  let lo = Math.min(...pts.map((q) => q[1]));
  let hi = Math.max(...pts.map((q) => q[1]));
  if (hi - lo < 10) {
    const meio = (hi + lo) / 2;
    lo = meio - 5;
    hi = meio + 5;
  }
  lo = Math.max(0, lo - 2);
  hi = Math.min(100, hi + 2);
  if (hi - lo < 10) {
    if (lo === 0) hi = 10;
    else lo = hi - 10;
  }
  const X = (t: number) => (((t - t0) / (6 * 3_600_000)) * W).toFixed(1);
  const Y = (v: number) => (H - 2 - ((Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo)) * (H - 4)).toFixed(1);
  const segs: [number, number][][] = [];
  let cur: [number, number][] = [];
  for (const q of pts) {
    if (cur.length && q[0] - cur[cur.length - 1][0] > 20 * 60_000) {
      segs.push(cur);
      cur = [];
    }
    cur.push(q);
  }
  segs.push(cur);
  let linha = '';
  let area = '';
  for (const g of segs) {
    const p = 'M' + g.map((q) => `${X(q[0])} ${Y(q[1])}`).join(' L');
    linha += p;
    area += `${p} L${X(g[g.length - 1][0])} ${H} L${X(g[0][0])} ${H} Z`;
  }
  const mn = minimo != null && minimo >= lo && minimo <= hi ? minimo : null;
  const inicio =
    pts[0][0] - t0 < 40 * 60_000
      ? '6 h atrás'
      : new Date(pts[0][0]).toLocaleTimeString('pt-BR', { timeZone: FUSO, hour: '2-digit', minute: '2-digit' });
  return (
    <div className="mt-1.5">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-label="Nível nas últimas 6 horas" className="block h-9 w-full rounded-md bg-[#f2f8fa]">
        <path d={area} fill="rgba(58,163,194,.22)" />
        {mn != null && (
          <line x1="0" x2={W} y1={Y(mn)} y2={Y(mn)} stroke="#c0302b" strokeWidth="1" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />
        )}
        <path d={linha} fill="none" stroke="#1f7f9d" strokeWidth="1.8" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="mt-px flex flex-wrap justify-between gap-x-1.5 text-[11px] text-[#5b6f75]">
        <span>
          {inicio} {Math.round(pts[0][1])}%
        </span>
        <span>agora {Math.round(pts[pts.length - 1][1])}%</span>
      </div>
    </div>
  );
}

/** Título e número grandes, letra condensada (fonte do próprio aparelho). */
const COND = "font-['Barlow_Condensed','Roboto_Condensed','Arial_Narrow',system-ui,sans-serif] font-semibold leading-tight";
const CARD = 'min-w-0 rounded-[14px] border border-[#dde5e8] bg-white p-4 sm:p-[18px] shadow-[0_1px_2px_rgba(20,38,43,.05),0_8px_22px_rgba(20,38,43,.06)]';
const H2 = `${COND} mb-3 border-l-4 border-[#3aa3c2] pl-2 text-[22px] text-[#14262b]`;
const TAG = 'inline-block rounded-full px-2.5 py-0.5 text-[13px] font-semibold';
const AGUA_TAG = 'bg-[#d7edf3] text-[#0d6f8a]';

const TOM = {
  ok: { texto: 'text-[#1f8a4c]', borda: 'border-[#1f8a4c] bg-[#dff3e6]', faixa: 'border-l-[#1f8a4c]', tag: 'bg-[#dff3e6] text-[#1f8a4c]', bola: 'bg-[#1f8a4c]' },
  aviso: { texto: 'text-[#b26a00]', borda: 'border-[#b26a00] bg-[#fbecd2]', faixa: 'border-l-[#b26a00]', tag: 'bg-[#fbecd2] text-[#b26a00]', bola: 'bg-[#b26a00]' },
  critico: { texto: 'text-[#c0302b]', borda: 'border-[#c0302b] bg-[#fbe0de]', faixa: 'border-l-[#c0302b]', tag: 'bg-[#fbe0de] text-[#c0302b]', bola: 'bg-[#c0302b]' },
  fraco: { texto: 'text-[#5b6f75]', borda: 'border-[#d3dcdf] bg-white', faixa: 'border-l-[#d3dcdf]', tag: 'bg-[#eef2f3] text-[#5b6f75]', bola: 'bg-[#5b6f75]' },
} as const;
type Tom = keyof typeof TOM;

function estadoBomba(b: AguaBomba, amp: number | null, correnteZero: number): [Tom, string] {
  if (b.falha) return ['critico', 'Desarmada'];
  if ((amp ?? 0) > correnteZero) return ['ok', 'Ligada'];
  if (!b.liberada) return ['aviso', 'Bloqueada'];
  // sem medição de corrente não dá pra dizer que está parada
  if (amp == null) return ['fraco', 'Sem leitura'];
  return ['fraco', 'Parada'];
}

/** Relés da placa dos filtros, na ordem em que ela responde (R1..R6). */
const RELES = [
  'R1 · Lavar filtro 1 (C1 e D1)',
  'R2 · Lavar filtro 2 (C2 e D2)',
  'R3 · Descarte do enxágue (E)',
  'R4 · Bomba 4 em retrolavagem',
  'R5 · Entrada do filtro 1 (A)',
  'R6 · Saída pra caixa superior (B)',
];
/**
 * Posição normal (filtrando): quem diz é a placa, no nome de cada relé — o
 * firmware v4 manda 'R5 - abre A (fio 614) - normal: LIGADO'. Relé com essa
 * marca fica ligado ao filtrar; os outros, desligados (o v3 não marcava nenhum
 * e filtrava com tudo desligado). Sem nomes, vale R5 e R6 ligados.
 */
const FILTRANDO = [0, 0, 0, 0, 1, 1];
function posicaoFiltrar(nomes?: string[]): number[] {
  if (!nomes || nomes.length < 6) return FILTRANDO;
  return nomes.slice(0, 6).map((n) => (/normal:\s*ligado/i.test(n) ? 1 : 0));
}
const PEDIDOS: Record<string, string> = {
  retrolavar: 'Iniciar retrolavagem',
  retro_parar: 'Parar retrolavagem',
  filtrar: 'Voltar pra filtrar',
  abrir_v1: 'Abrir V1 (térrea) e fechar V2',
  abrir_v2: 'Abrir V2 (irrigação) e fechar V1',
};
const quando = (iso: string | null | undefined) =>
  iso
    ? new Date(iso).toLocaleString('pt-BR', {
        timeZone: FUSO,
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      })
    : '—';

function CartaoFiltros({
  placa,
  retrolavagens,
  comandos,
  filtrosInstalados,
  podeComandar,
  agora,
  aoPedir,
}: {
  placa: AguaPlaca;
  retrolavagens: AguaRetrolavagem[];
  comandos: AguaComando[];
  filtrosInstalados: boolean;
  podeComandar: boolean;
  agora: number | null;
  aoPedir: () => void;
}) {
  const [enviando, setEnviando] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ tom: Tom; texto: string } | null>(null);

  const e = placa.estado;
  const idadeMin = agora ? (agora - new Date(placa.atualizadoEm).getTime()) / 60_000 : null;
  const velha = idadeMin != null && idadeMin > 5;
  const ciclo = e?.ciclo;
  const foraDaPosicao = !!e && !ciclo?.ativo && e.reles.some((v, i) => (v ? 1 : 0) !== posicaoFiltrar(e.nomes)[i]);

  let tom: Tom = 'ok';
  let titulo = 'Filtrando';
  let detalhe = 'Posição normal: entrada do filtro 1 e saída pra caixa superior abertas.';
  if (!e) {
    tom = 'aviso';
    titulo = 'A loja não está conseguindo falar com a placa';
    detalhe = placa.erro || 'Sem resposta da placa na rede da loja.';
  } else if (e.chip === false) {
    tom = 'critico';
    titulo = 'Falha no acionamento dos relés';
    detalhe = 'A placa avisou que o chip dos relés não responde. As válvulas podem não estar obedecendo.';
  } else if (ciclo?.ativo) {
    tom = 'aviso';
    titulo = ciclo.teste ? 'Teste rápido em andamento' : 'Retrolavagem em andamento';
    detalhe = `Passo ${ciclo.passo} de ${ciclo.total}: ${ciclo.nome}`;
  } else if (foraDaPosicao) {
    tom = 'aviso';
    titulo = 'Fora da posição de filtrar';
    detalhe = 'Os relés não estão na posição normal de filtrar.';
  }

  async function pedir(tipo: string) {
    const aviso =
      tipo === 'retrolavar'
        ? 'Iniciar a retrolavagem dos filtros? Dura cerca de 9 minutos e a bomba 4 entra em modo retrolavagem. O pedido sai pela loja em até 1 minuto.'
        : tipo === 'retro_parar'
          ? 'Parar a retrolavagem agora?'
          : 'Voltar a placa pra posição de filtrar? Isso interrompe uma retrolavagem em andamento.';
    if (!window.confirm(aviso)) return;
    setEnviando(tipo);
    setMsg(null);
    try {
      const r = await fetch('/api/agua/comando', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tipo }),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok || !d?.ok) setMsg({ tom: 'critico', texto: d?.error || 'Não foi possível registrar o pedido.' });
      else {
        setMsg({ tom: 'ok', texto: 'Pedido registrado. A loja busca em até 1 minuto e o resultado aparece aqui embaixo.' });
        aoPedir();
      }
    } catch {
      setMsg({ tom: 'critico', texto: 'Sem conexão. O pedido não foi registrado.' });
    } finally {
      setEnviando(null);
    }
  }

  return (
    <div className={`${CARD} border-l-[5px] ${TOM[tom].faixa}`}>
      <h2 className={H2}>Filtros e retrolavagem</h2>
      <div className={`${COND} text-xl ${TOM[tom].texto}`}>{titulo}</div>
      <p className="text-sm text-[#5b6f75]">{detalhe}</p>
      {velha && (
        <p className="mt-1 text-sm text-[#b26a00]">
          Cópia de {quando(placa.atualizadoEm)} — a loja não manda dados há mais de 5 minutos.
        </p>
      )}

      {e && (
        <>
          <div className="mt-3 grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
            {RELES.map((padrao, i) => e.nomes?.[i] || padrao).map((nome, i) => (
              <div
                key={i}
                className={`flex items-center justify-between gap-2 rounded-[10px] border border-l-[6px] border-[#d3dcdf] px-2.5 py-2 text-sm ${
                  e.reles[i] ? 'border-l-[#3aa3c2] bg-[#d7edf3] text-[#0d6f8a] shadow-[0_3px_10px_rgba(13,111,138,.12)]' : 'text-[#5b6f75]'
                }`}
              >
                <span className="min-w-0 truncate">{nome}</span>
                <b className="shrink-0">{e.reles[i] ? 'Ligado' : 'Desligado'}</b>
              </div>
            ))}
          </div>
          <div className="mt-2 text-xs text-[#5b6f75]">
            Última retrolavagem: {e.ultima || '—'} · Agenda: {e.agenda || '—'} · Wi-Fi da placa:{' '}
            {e.rssi == null ? '—' : `${e.rssi} dBm`} · Hora da placa: {e.hora || '—'} · Lido na loja em{' '}
            {quando(placa.lidoEm)}
          </div>
          {e.rssi == null ? null : (
            (() => {
              const r = e.rssi as number;
              const n = r >= -60 ? 4 : r >= -70 ? 3 : r >= -80 ? 2 : 1;
              const texto = ['', 'muito fraco', 'fraco', 'bom', 'ótimo'][n];
              const cor = n >= 3 ? '#1f8a4c' : n === 2 ? '#b45309' : '#b3261e';
              return (
                <div className="mt-1.5 flex items-end gap-1.5 text-sm text-[#5b6f75]">
                  <span>Sinal Wi-Fi da placa:</span>
                  <span className="flex items-end gap-[2px]" aria-hidden>
                    {[1, 2, 3, 4].map((i) => (
                      <i
                        key={i}
                        className="inline-block w-[5px] rounded-[1px]"
                        style={{ height: 4 + i * 3, background: i <= n ? cor : '#cfd8dc' }}
                      />
                    ))}
                  </span>
                  <b style={{ color: cor }}>{texto}</b>
                  <span>({r} dBm)</span>
                </div>
              );
            })()
          )}
        </>
      )}

      {podeComandar ? (
        <div className="mt-3">
          <div className="flex flex-wrap gap-2">
            {(['retrolavar', 'retro_parar', 'filtrar'] as const).map((tipo) => {
              // 06/12/2026: a sequência antiga (filtros em série) está bloqueada na loja
              const travado = tipo === 'retrolavar';
              return (
                <button
                  key={tipo}
                  type="button"
                  disabled={enviando !== null || travado}
                  onClick={() => pedir(tipo)}
                  title={travado ? 'Bloqueada: o projeto dos filtros mudou em 06/12/2026' : undefined}
                  className={`rounded-[10px] border px-3 py-2.5 text-sm font-semibold transition focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[#3aa3c2]/45 ${
                    enviando !== null || travado
                      ? 'cursor-not-allowed border-slate-300 bg-slate-100 text-slate-400'
                      : 'border-[#0d6f8a] bg-white text-[#0d6f8a] hover:bg-[#eef2f3]'
                  }`}
                >
                  {enviando === tipo ? 'Enviando…' : PEDIDOS[tipo]}
                </button>
              );
            })}
          </div>
          <p className="mt-1.5 text-xs text-[#b26a00]">
            Retrolavagem bloqueada: o projeto dos filtros mudou em 06/12/2026 (os filtros não ficam em série) e a
            sequência antiga não serve pra instalação real. Parar e voltar a filtrar continuam valendo.
          </p>
          {!filtrosInstalados && (
            <p className="mt-1.5 text-xs text-[#b26a00]">
              Retrolavagem travada: as válvulas dos filtros ainda não estão marcadas como instaladas. Quando forem,
              marca-se na tela Água da loja.
            </p>
          )}
          <p className="mt-1.5 text-xs text-[#5b6f75]">
            Daqui o pedido não vai direto pra placa (ela só responde na rede da loja): ele entra na fila e o servidor
            da loja busca em até 1 minuto. Sem internet na loja, o pedido expira em 10 minutos e nada é executado. O
            teste rápido e o endereço da placa ficam só na tela Água da loja.
          </p>
          {msg && <p className={`mt-1.5 text-sm ${TOM[msg.tom].texto}`}>{msg.texto}</p>}
        </div>
      ) : (
        <p className="mt-3 text-xs text-[#5b6f75]">Os comandos da retrolavagem ficam com quem tem permissão de comandar a água.</p>
      )}

      {comandos.length > 0 && (
        <div className="mt-3">
          <div className="text-sm font-semibold text-slate-700">Pedidos feitos aqui no online</div>
          {comandos.map((c) => (
            <div key={c.id} className="flex flex-wrap gap-x-3 border-b border-[#d3dcdf] py-1 text-sm text-slate-700">
              <span className="text-[#5b6f75]">{quando(c.em)}</span>
              <span>{PEDIDOS[c.tipo] ?? c.tipo}</span>
              <span className="text-[#5b6f75]">{c.por ?? ''}</span>
              <b
                className={
                  c.executadoEm ? (c.ok ? 'text-[#1f8a4c]' : 'text-[#c0302b]') : 'text-[#b26a00]'
                }
              >
                {c.executadoEm
                  ? c.resultado || (c.ok ? 'feito' : 'não executado')
                  : c.entregueEm
                    ? 'a loja buscou, aguardando o resultado'
                    : 'na fila, esperando a loja'}
              </b>
            </div>
          ))}
        </div>
      )}

      {retrolavagens.length > 0 && (
        <div className="mt-3">
          <div className="text-sm font-semibold text-slate-700">Últimas retrolavagens</div>
          {retrolavagens.map((r) => (
            <div key={r.id} className="flex flex-wrap gap-x-3 border-b border-[#d3dcdf] py-1 text-sm text-slate-700">
              <span className="text-[#5b6f75]">{quando(r.iniciadoEm)}</span>
              <span>{r.teste ? 'Teste rápido' : 'Retrolavagem'}</span>
              <span className="text-[#5b6f75]">
                {[r.origem === 'nuvem' ? 'pelo online' : r.origem === 'loja' ? 'pela loja' : r.origem, r.por]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
              <b className="text-slate-800">{r.terminadoEm ? r.resultado || 'terminou' : 'em andamento'}</b>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Troca das válvulas do barrilete. Não existe "fechar" sozinho: o pedido abre a
 * indicada, a loja espera o giro e só então fecha a outra (regra do dono: nunca
 * as duas fechadas juntas).
 */
function ControleValvulas({
  pedidos,
  podeComandar,
  estadoDe,
  detalheDe,
  aviso,
  explicacao,
  aoPedir,
}: {
  pedidos: AguaComando[];
  podeComandar: boolean;
  estadoDe: (n: 1 | 2) => boolean | null;
  detalheDe: (n: 1 | 2) => string | null;
  /** Aviso das duas iguais (só com leitura nova das duas). */
  aviso: string | null;
  explicacao: string | null;
  aoPedir: () => void;
}) {
  const [enviando, setEnviando] = useState(false);
  const [msg, setMsg] = useState<{ tom: Tom; texto: string } | null>(null);
  const emCurso = pedidos.some((p) => !p.executadoEm);

  async function pedir(n: 1 | 2) {
    const abre = n === 1 ? 'V1 (térrea)' : 'V2 (irrigação)';
    const fecha = n === 1 ? 'V2 (irrigação)' : 'V1 (térrea)';
    if (
      !window.confirm(
        `Abrir a ${abre} e depois fechar a ${fecha}?\n\nA loja abre a ${abre}, espera ela girar e só então fecha a ${fecha}. O pedido sai em até 1 minuto.`,
      )
    )
      return;
    setEnviando(true);
    setMsg(null);
    try {
      const r = await fetch('/api/agua/comando', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tipo: n === 1 ? 'abrir_v1' : 'abrir_v2' }),
      });
      const d = await r.json().catch(() => null);
      if (r.ok && d?.ok) setMsg({ tom: 'ok', texto: 'Pedido registrado. A loja começa a troca em até 1 minuto.' });
      else setMsg({ tom: 'critico', texto: d?.error || 'Não foi possível registrar o pedido.' });
      aoPedir();
    } catch {
      setMsg({ tom: 'critico', texto: 'Sem conexão. O pedido não foi registrado.' });
    } finally {
      setEnviando(false);
    }
  }

  const e1 = estadoDe(1);
  const e2 = estadoDe(2);
  const certo = e1 != null && e2 != null && e1 !== e2;
  const ultimo = pedidos[0];
  const aguardando = pedidos.find((p) => !p.executadoEm);
  const situacao: [Tom, string] = emCurso
    ? ['aviso', aguardando?.entregueEm ? 'Troca em andamento' : 'Esperando a loja']
    : e1 == null || e2 == null
      ? ['fraco', 'Sem leitura']
      : certo
        ? ['ok', 'Certo: uma aberta e uma fechada']
        : ['critico', e1 ? 'As duas abertas' : 'As duas fechadas'];
  return (
    <div className={CARD}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className={`${COND} border-l-4 border-[#3aa3c2] pl-2 text-[22px] text-[#14262b]`}>Válvulas do barrilete</h2>
        <span className={`${TAG} ${TOM[situacao[0]].tag}`}>{situacao[1]}</span>
      </div>
      <div className="grid grid-cols-2 gap-3">
        {([1, 2] as const).map((n) => {
          const v = estadoDe(n);
          const jaEsta = v === true && estadoDe(n === 1 ? 2 : 1) === false;
          const trava = enviando || emCurso || jaEsta;
          const detalhe = detalheDe(n);
          return (
            <div
              key={n}
              className={`flex min-w-0 flex-col rounded-[14px] border-2 p-3 sm:p-4 ${
                v ? 'border-[#3aa3c2] bg-[linear-gradient(180deg,#e4f4f8,#cfe9f1)] shadow-[0_6px_16px_rgba(13,111,138,.16)]' : 'border-[#d3dcdf] bg-white'
              }`}
            >
              <div className={`${COND} text-lg sm:text-xl`}>{n === 1 ? 'V1 · Térrea' : 'V2 · Irrigação'}</div>
              <div
                className={`${COND} my-1 ${v == null ? 'text-[21px] sm:text-[26px]' : 'text-[29px] sm:text-[38px]'} ${
                  v ? 'text-[#0d6f8a]' : 'text-[#5b6f75]'
                }`}
              >
                {v == null ? 'Sem leitura' : v ? 'ABERTA' : 'FECHADA'}
              </div>
              <div className="mb-3 text-[13px] text-[#5b6f75]">
                Válvula 0{n}
                {detalhe ? ` · ${detalhe}` : ''}
              </div>
              {podeComandar && (
                <button
                  type="button"
                  disabled={trava}
                  onClick={() => pedir(n)}
                  className={`mt-auto w-full rounded-[10px] border px-3 py-3 text-sm font-semibold transition focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[#3aa3c2]/45 ${
                    trava
                      ? 'cursor-not-allowed border-slate-300 bg-slate-100 text-slate-500'
                      : 'border-[#0d6f8a] bg-[#0d6f8a] text-white shadow-[0_2px_6px_rgba(13,111,138,.22)] hover:bg-[#0b5d74] active:translate-y-px'
                  }`}
                >
                  {jaEsta ? 'Em uso' : PEDIDOS[n === 1 ? 'abrir_v1' : 'abrir_v2']}
                </button>
              )}
            </div>
          );
        })}
      </div>
      {emCurso && (
        <p className="mt-3 rounded-lg bg-[#fbecd2] p-3 text-[15px]">
          <b className={TOM.aviso.texto}>{aguardando?.entregueEm ? 'Troca em andamento na loja.' : 'Esperando a loja.'}</b>{' '}
          As duas ficam abertas até a troca terminar.
        </p>
      )}
      {aviso && !(emCurso && e1) && (
        <p className="mt-3 rounded-lg bg-[#fbe0de] p-3 text-[15px] font-semibold text-[#c0302b]">{aviso}</p>
      )}
      {msg && <p className={`mt-2 text-sm font-semibold ${TOM[msg.tom].texto}`}>{msg.texto}</p>}
      {ultimo?.executadoEm && !emCurso && (
        <p className={`mt-3 rounded-lg p-3 text-[15px] ${ultimo.ok ? 'bg-[#dff3e6]' : certo ? 'bg-[#eef2f3]' : 'bg-[#fbe0de]'}`}>
          Último pedido de troca, {quando(ultimo.em)}
          {ultimo.por ? `, ${ultimo.por}` : ''}:{' '}
          <b className={ultimo.ok ? TOM.ok.texto : TOM.critico.texto}>
            {ultimo.resultado || (ultimo.ok ? 'feito' : 'não executado')}
          </b>
        </p>
      )}
      <details className="mt-3 text-sm">
        <summary className="cursor-pointer py-1 font-semibold text-[#0d6f8a]">Como funciona e últimos pedidos</summary>
        {podeComandar && (
          <p className="mt-1.5 text-xs text-[#5b6f75]">
            Abre a escolhida, espera o giro e só então fecha a outra. Se a que abre não confirmar, a outra não é fechada.
          </p>
        )}
        {explicacao && <p className="mt-1.5 text-xs text-[#5b6f75]">{explicacao}</p>}
        {pedidos.length > 0 && (
          <ul className="mt-2 space-y-1 text-xs">
            {pedidos.map((c) => (
              <li key={c.id} className="flex flex-wrap gap-x-2">
                <span className="text-[#5b6f75]">{quando(c.em)}</span>
                <span>{PEDIDOS[c.tipo] ?? c.tipo}</span>
                <span className="text-[#5b6f75]">{c.por ?? ''}</span>
                <b className={c.executadoEm ? (c.ok ? 'text-[#1f8a4c]' : 'text-[#c0302b]') : 'text-[#b26a00]'}>
                  {c.executadoEm
                    ? c.resultado || (c.ok ? 'feito' : 'não executado')
                    : c.entregueEm
                      ? 'em andamento na loja'
                      : 'esperando a loja'}
                </b>
              </li>
            ))}
          </ul>
        )}
      </details>
    </div>
  );
}

export function AguaClient({ inicial, podeComandar = false }: { inicial: AguaEstado | null; podeComandar?: boolean }) {
  const [estado, setEstado] = useState<AguaEstado | null>(inicial);
  const [agora, setAgora] = useState<number | null>(null);
  const [recarregar, setRecarregar] = useState(0);

  useEffect(() => {
    setAgora(Date.now());
    let cancel = false;
    async function carregar() {
      try {
        const r = await fetch('/api/agua/estado', { cache: 'no-store' });
        if (!r.ok) return;
        const d = await r.json();
        if (cancel) return;
        setEstado(d?.estado ?? null);
        setAgora(Date.now());
      } catch {
        /* mantém o que já está na tela */
      }
    }
    const t = setInterval(carregar, INTERVALO_MS);
    // depois de um pedido pra placa: olha de novo logo, sem esperar os 30 s
    const extras = recarregar > 0 ? [setTimeout(carregar, 1500), setTimeout(carregar, 70_000)] : [];
    return () => {
      cancel = true;
      clearInterval(t);
      extras.forEach(clearTimeout);
    };
  }, [recarregar]);

  if (!estado) {
    return (
      <section className="mx-auto max-w-3xl px-4 py-10">
        <h1 className="text-2xl font-semibold text-[#14262b]">Água do Prainha Bar</h1>
        <p className="mt-2 text-sm text-[#5b6f75]">O controle da água não está instalado neste sistema.</p>
      </section>
    );
  }

  const { leitura, bombas, alarmes, config } = estado;
  const correnteZero = config.corrente_zero ?? 0.3;
  const superiorCritico = config.superior_critico ?? 20;
  const maxTentativas = config.max_tentativas ?? 3;
  const semLeitura = !leitura;
  // disjuntores das bombas e válvulas (Tuya): só leitura
  const tuya = estado.tuya ?? null;
  const tuyaIdadeMin = tuya && agora ? (agora - new Date(tuya.lidoEm).getTime()) / 60_000 : null;
  const tuyaVelha = tuyaIdadeMin != null && tuyaIdadeMin > TUYA_VALE_MIN;
  const tuyaValvula = (id: number) => {
    const v = tuya?.valvulas.find((x) => x.id === id);
    if (!v) return null;
    if (v.erro || tuyaVelha) return 'sem leitura';
    if (v.online === false) return 'fora do ar';
    return v.comando == null ? '—' : v.comando ? 'comando ligado' : 'comando desligado';
  };
  // V1 (térrea) = Válvula 01, V2 (irrigação) = Válvula 02; ligada = aberta (dono, 28/11/2026).
  // Vale a leitura do quadro; sem ela, o último comando da válvula inteligente (leitura nova).
  const valvulaEstado = (n: 1 | 2): boolean | null => {
    const doQuadro = leitura ? (n === 1 ? leitura.v1Aberta : leitura.v2Aberta) : null;
    if (doQuadro != null) return doQuadro;
    if (!tuya || tuyaIdadeMin == null || tuyaVelha) return null;
    const v = tuya.valvulas.find((x) => x.id === n);
    if (!v || v.erro || v.online === false || v.comando == null) return null;
    return !!v.comando;
  };
  // Regra do dono (28/11/2026): sempre uma válvula aberta e uma fechada.
  // Só fala com leitura nova das duas; sem isso, fica calado.
  const iguais = valvulaEstado(1) != null && valvulaEstado(1) === valvulaEstado(2);
  const avisoValvulas =
    tuya && !tuyaVelha && iguais
      ? `Atenção: as duas válvulas estão ${
          valvulaEstado(1) ? 'ligadas (abertas)' : 'desligadas (fechadas)'
        }. Tem que ficar sempre uma aberta e uma fechada — confira no local.`
      : null;
  const criticos = alarmes.some((a) => a.gravidade === 'critico');
  const idadeMin = leitura && agora ? (agora - new Date(leitura.criadoEm).getTime()) / 60_000 : null;

  // a placa dos filtros chegou antes do módulo de medição: sem leitura, mas já
  // há o que mostrar (e os avisos dela valem)
  const placa = estado.placa ?? null;
  const soPlaca = semLeitura && !!placa;
  const tomGeral: Tom =
    semLeitura && !alarmes.length ? 'fraco' : alarmes.length ? (criticos ? 'critico' : 'aviso') : 'ok';
  const tituloGeral = semLeitura && !alarmes.length
    ? soPlaca
      ? 'Placa dos filtros ligada — medição ainda não instalada'
      : 'Aguardando a instalação do quadro'
    : alarmes.length
      ? criticos
        ? 'Atenção: há problema no sistema'
        : 'Avisos'
      : 'Tudo funcionando';

  // null = ainda não dá pra saber (quadro sem leitura)
  const checklist: [string, boolean | null][] = [
    ['Leituras chegando (menos de 5 min)', semLeitura ? null : idadeMin != null && idadeMin < 5],
    [
      `Caixa superior acima de ${superiorCritico}%`,
      leitura?.nivelSuperior == null ? null : leitura.nivelSuperior >= superiorCritico,
    ],
    [
      'Válvulas V1 e V2 (pelo menos uma aberta)',
      valvulaEstado(1) == null && valvulaEstado(2) == null ? null : !!(valvulaEstado(1) || valvulaEstado(2)),
    ],
    ['Bombas sem falha', bombas.every((b) => !b.falha)],
    ['Todas as bombas em automático e liberadas', bombas.every((b) => b.modo === 'auto' && b.liberada)],
  ];

  const pressao = (v: number | null | undefined) => (v == null ? '—' : v.toLocaleString('pt-BR'));

  // de quando são os dados da loja que estão na tela
  const doServidor = [placa?.atualizadoEm, leitura?.criadoEm]
    .filter((x): x is NonNullable<typeof x> => !!x)
    .map((x) => new Date(x).getTime());
  const copiaMin = agora && doServidor.length ? (agora - Math.max(...doServidor)) / 60_000 : null;
  const pilulas: [Tom, string][] = [
    copiaMin == null
      ? ['fraco', 'Loja: sem dados ainda']
      : copiaMin <= 5
        ? ['ok', 'Loja enviando dados']
        : ['aviso', `Loja sem enviar há ${copiaMin < 120 ? `${Math.round(copiaMin)} min` : `${Math.round(copiaMin / 60)} h`}`],
  ];
  if (tuya) pilulas.push(tuya.erro || tuyaVelha ? ['aviso', 'Disjuntores sem leitura nova'] : ['ok', 'Disjuntores lidos']);

  // marca do mínimo e etiqueta de cada caixa: limites da configuração
  const minimos: Partial<Record<(typeof CAIXAS)[number]['chave'], number>> = {
    nivelTerrea: config.terrea_minimo ?? 15,
    nivelSuperior: superiorCritico,
  };
  const etiquetaCaixa = (chave: (typeof CAIXAS)[number]['chave'], pct: number | null): [string, string] => {
    if (pct == null) return [TOM.fraco.tag, 'Sem leitura'];
    const min = minimos[chave];
    if (min != null && pct < min) return [TOM.critico.tag, 'Muito baixa'];
    if (chave === 'nivelSuperior' && pct < (config.superior_liga ?? 50)) return [TOM.aviso.tag, 'Pedindo água'];
    if (pct >= 95) return [AGUA_TAG, 'Cheia'];
    return [TOM.ok.tag, 'Normal'];
  };

  return (
    <section className="mx-auto grid max-w-[1180px] grid-cols-[minmax(0,1fr)] gap-4 px-4 py-5 text-[#14262b]">
      <div className="flex flex-wrap items-end justify-between gap-3">
       <div>
        <h1 className={`${COND} text-[29px] text-[#0b4f63] sm:text-[34px]`}>Água do Prainha Bar</h1>
        <p className="text-sm text-[#5b6f75]">
          Poços, caixas e bombas
          {agora ? ` · ${new Date(agora).toLocaleTimeString('pt-BR', { timeZone: FUSO, hour: '2-digit', minute: '2-digit' })}` : ''}
        </p>
        <p className="text-sm text-[#5b6f75]">
          Caixas, bombas dos poços e de recalque. Cópia do servidor da loja, atualizada a cada minuto — na loja a
          tela Água funciona mesmo sem internet.
        </p>
       </div>
       <div className="flex flex-wrap gap-2">
        {pilulas.map(([t, rotulo]) => (
          <span key={rotulo} className="inline-flex items-center gap-1.5 rounded-full border border-[#d3dcdf] bg-white px-3 py-1 text-[13px]">
            <i className={`h-[9px] w-[9px] rounded-full ${TOM[t].bola}`} />
            {rotulo}
          </span>
        ))}
       </div>
      </div>

      <div className={`rounded-[10px] border border-l-[6px] p-4 ${TOM[tomGeral].borda}`}>
        <div className={`${COND} text-[26px] ${TOM[tomGeral].texto}`}>{tituloGeral}</div>
        {tomGeral === 'ok' && <p className="text-sm text-[#5b6f75]">Nenhum alarme ativo</p>}
        {soPlaca && (
          <p className="mt-1 text-sm text-[#5b6f75]">
            A placa de controle dos filtros já responde na rede da loja. Os níveis das caixas, as pressões e a corrente
            das bombas ainda não têm leitura: o módulo de medição não foi instalado. Avisos de nível e de bomba só
            começam quando ele chegar.
          </p>
        )}
        {semLeitura && !soPlaca && (
          <p className="mt-1 text-sm text-[#5b6f75]">
            Nenhuma leitura chegou ainda. Os níveis, as pressões e a corrente das bombas aparecem aqui quando a placa
            do quadro estiver gravando no servidor da loja. Até lá nenhum aviso é disparado.
          </p>
        )}
        {alarmes.map((a) => (
          <div key={a.id} className="mt-2.5 flex gap-2.5 text-[15px]">
            <i
              className={`mt-1 h-3.5 w-3.5 shrink-0 rounded-full ${
                a.gravidade === 'critico' ? 'animate-pulse bg-[#c0302b] motion-reduce:animate-none' : 'bg-[#b26a00]'
              }`}
            />
            <div>
              <b className={a.gravidade === 'critico' ? TOM.critico.texto : TOM.aviso.texto}>{a.titulo}.</b> {a.detalhe}
            </div>
          </div>
        ))}
      </div>

      <ControleValvulas
        pedidos={estado.comandosValvula ?? []}
        podeComandar={podeComandar}
        estadoDe={valvulaEstado}
        detalheDe={tuyaValvula}
        aviso={avisoValvulas}
        explicacao={
          tuya && tuya.valvulas.length > 0
            ? 'Aberta ou fechada é o último comando dado (ligada = aberta, desligada = fechada); o aparelho não informa se a válvula girou até o fim. Lido em ' +
              quando(tuya.lidoEm) +
              '.'
            : null
        }
        aoPedir={() => setRecarregar((n) => n + 1)}
      />

      <div className="grid items-start gap-4 min-[861px]:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
      <div className={CARD}>
        <style>{CSS_CAIXAS}</style>
        <h2 className={H2}>Caixas</h2>
        <div className="grid grid-cols-3 gap-3">
          {CAIXAS.map((c) => {
            const pct = leitura ? leitura[c.chave] : null;
            const altura = Math.max(0, Math.min(100, pct ?? 0));
            const [corEtiqueta, etiqueta] = etiquetaCaixa(c.chave, pct);
            const leituraMs = leitura ? new Date(leitura.criadoEm).getTime() : null;
            const serie = serieCaixa(estado.historico ?? [], c.chave, pct, leituraMs);
            const ritmo = ritmoCaixa(serie, leituraMs, agora);
            const mov = ritmo == null ? null : ritmo >= 2 ? 'sobe' : ritmo <= -2 ? 'desce' : null;
            const minimo = minimos[c.chave];
            const baixa = pct != null && minimo != null && pct < minimo;
            // fase das animações pelo relógio: a cada atualização a onda segue de onde estava
            const fase = agora ? (agora / 1000) % 6 : 0;
            return (
              <div key={c.nome} className="min-w-0">
                <div className={`${COND} text-[17px] sm:text-xl`}>{c.nome}</div>
                <div className="mt-0.5 min-h-[34px] text-xs text-[#5b6f75]">{c.nota}</div>
                <div className={`relative mt-1.5 overflow-hidden rounded-b-2xl border-[3px] border-t-0 border-[#27434b] bg-[#e6f3f7] bg-[repeating-linear-gradient(to_top,transparent_0,transparent_calc(25%-1px),rgba(20,38,43,.13)_calc(25%-1px),rgba(20,38,43,.13)_25%)] shadow-[inset_0_-10px_18px_rgba(13,111,138,.08),0_6px_14px_rgba(20,38,43,.08)] ${leitura ? 'h-[140px] sm:h-[170px]' : 'h-[84px]'}`}>
                  <div
                    className={`absolute inset-x-0 bottom-0 overflow-hidden ${
                      baixa
                        ? 'bg-[linear-gradient(180deg,#f3a79d_0,#de5f56_50%,#b8403a_100%)]'
                        : 'bg-[linear-gradient(180deg,#62c3de_0,#3aa3c2_45%,#1f7f9d_100%)]'
                    }`}
                    style={{ height: `${altura}%` }}
                  >
                    {mov === 'sobe' &&
                      [0, 1, 2, 3].map((i) => (
                        <i key={i} className="cx-bolha" style={{ left: `${18 + i * 20}%`, animationDelay: `${i * 0.75}s` }} />
                      ))}
                  </div>
                  {pct != null && altura > 0 && (
                    <div className={`cx-onda${baixa ? ' baixa' : ''}`} style={{ bottom: `${altura}%` }}>
                      <svg viewBox="0 0 200 12" preserveAspectRatio="none" style={{ animationDelay: `${-fase}s` }}>
                        <path d={ONDA_D} />
                      </svg>
                      <svg className="o2" viewBox="0 0 200 12" preserveAspectRatio="none" style={{ animationDelay: `${-fase * 1.5}s` }}>
                        <path d={ONDA_D} />
                      </svg>
                    </div>
                  )}
                  {mov && (
                    <div className={`cx-seta ${mov}`} style={{ animationDelay: `${-(fase % 1.6)}s` }}>
                      <svg viewBox="0 0 24 24">
                        <path d={mov === 'sobe' ? 'M5 12 L12 5 L19 12 M5 19 L12 12 L19 19' : 'M5 5 L12 12 L19 5 M5 12 L12 19 L19 12'} />
                      </svg>
                    </div>
                  )}
                  {minimos[c.chave] != null && (
                    <div
                      title={`mínimo ${minimos[c.chave]}%`}
                      className="absolute inset-x-0 border-t-2 border-dashed border-[#c0302b]"
                      style={{ bottom: `${minimos[c.chave]}%` }}
                    />
                  )}
                  <div className={`${COND} absolute inset-x-0 top-2.5 text-center text-[26px] font-bold tabular-nums [text-shadow:0_0_6px_rgba(255,255,255,.95),0_0_14px_rgba(255,255,255,.8)] sm:text-[34px]`}>
                    {pct == null ? '—' : `${Math.round(pct)}%`}
                  </div>
                </div>
                <div className="mt-1 text-[13px] text-[#5b6f75]">
                  {litros(pct, c.cap)} de {c.cap.toLocaleString('pt-BR')} L
                </div>
                <TendenciaCaixa pct={pct} cap={c.cap} ritmo={ritmo} minimo={minimo} />
                <div className="mt-1.5">
                  <span className={`${TAG} ${corEtiqueta}`}>{etiqueta}</span>
                </div>
                <GraficoCaixa serie={serie} agora={agora} minimo={minimo} />
              </div>
            );
          })}
        </div>
        {/* dono, 06/12/2026: o filtro de ferro e manganês fica antes da térrea e o de carvão depois dela */}
        <div className="mt-2 text-[13px] text-[#5b6f75]">
          Caminho da água: poço 1, 2 ou 3 → barrilete (saída 5) → filtro 1 (ferro e manganês) → caixa térrea (cloro e decantação) → bomba 4 → filtro 2 (carvão ativado, tira o cloro) → dosadora de cloro → caixa superior.
        </div>
        <div className="mt-2 text-[13px] text-[#5b6f75]">
          Pressão: antes do filtro 1 {pressao(leitura?.pressao1)} · antes do filtro 2 {pressao(leitura?.pressao2)} · depois do
          filtro 2 {pressao(leitura?.pressao3)} bar
        </div>
      </div>

      <div className={CARD}>
        <h2 className={H2}>Bombas</h2>
        {tuya && (
          <div className="-mt-2 mb-3 text-xs text-[#5b6f75]">
            {tuya.erro
              ? `Disjuntores inteligentes sem leitura: ${tuya.erro}`
              : `Tensão, corrente e consumo lidos dos disjuntores inteligentes em ${quando(tuya.lidoEm)}. Só leitura: daqui não se liga nem desliga bomba.`}
          </div>
        )}
        <div className="grid gap-3 min-[521px]:grid-cols-2">
          {bombas.map((b) => {
            // corrente: a do disjuntor inteligente quando a leitura é nova; senão a da cópia da loja
            const tb = tuya?.bombas.find((x) => x.id === b.id) ?? null;
            const tbVale = !!tb && !tb.erro && !tuyaVelha && tb.online !== false;
            const amp = tbVale && tb.correnteA != null ? tb.correnteA : (leitura?.correntes[b.id] ?? null);
            const [tom, rotulo] =
              tbVale && tb.correnteA != null
                ? tb.ligado === false && !b.falha
                  ? (['aviso', 'Disjuntor desligado'] as [Tom, string])
                  : estadoBomba(b, amp, correnteZero)
                : semLeitura
                  ? (['fraco', 'Sem leitura'] as [Tom, string])
                  : estadoBomba(b, amp, correnteZero);
            return (
              <div key={b.id} className={`flex min-w-0 flex-col rounded-xl border border-l-[6px] border-[#d3dcdf] bg-[#fbfcfc] p-3 ${TOM[tom].faixa}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <b className={`${COND} text-xl`}>{b.nome}</b>
                  <span className={`${TAG} ${TOM[tom].tag}`}>{rotulo}</span>
                </div>
                <div className={`${COND} mt-1 text-[28px]`}>
                  {amp == null ? '—' : amp.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} A
                </div>
                <div className="text-xs text-[#5b6f75]">
                  Fases {b.fases ?? '—'} · chave em{' '}
                  {b.modo === 'auto' ? 'Automático' : b.modo === 'manual' ? 'Manual' : '0'}
                  {b.falha ? ` · ${b.falha.replace(/_/g, ' ')}, tentativa ${b.tentativas} de ${maxTentativas}` : ''}
                </div>
                {!b.temDisjuntor && <div className="mt-1 text-xs text-[#b26a00]">Disjuntor inteligente ainda não cadastrado</div>}
                <LinhaDisjuntor t={tb} velha={tuyaVelha} quandoLido={tuya ? quando(tuya.lidoEm) : '—'} />
                <button
                  type="button"
                  disabled
                  title="Ligar em manual só é possível na chave do quadro"
                  className="mt-2 w-full cursor-not-allowed rounded-lg border border-dashed border-slate-300 px-2 py-1 text-xs text-slate-500"
                >
                  Ligar em manual pelo sistema
                </button>
              </div>
            );
          })}
        </div>
        <div className="mt-2.5 text-xs text-[#5b6f75]">Manual pelo sistema: não disponível. Só na chave do quadro.</div>
        {estado.rodizio && (
          <div className="mt-3 border-t border-slate-200 pt-2.5 text-xs text-[#5b6f75]">
            <div className="flex items-center justify-between gap-2 text-sm text-[#14262b]">
              <b>Rodízio dos poços 2 e 3</b>
              <span
                className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                  estado.rodizio.ativo ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-600'
                }`}
              >
                {estado.rodizio.ativo ? 'Ligado' : 'Desligado'}
              </span>
            </div>
            <div className="mt-1">
              {estado.rodizio.ativo
                ? `${estado.rodizio.fixo ? `Fixo no poço ${estado.rodizio.fixo}.` : 'Revezando: um poço ligado por vez.'}${
                    estado.rodizio.vez ? ` Vez agora: poço ${estado.rodizio.vez}.` : ''
                  }`
                : 'O sistema não está comandando os disjuntores dos poços.'}
            </div>
            {estado.rodizio.pocos.map((q) => (
              <div key={q.bomba}>
                Poço {q.bomba}: {Math.floor(q.minutos / 60)} h {q.minutos % 60} min rodados
                {q.travado
                  ? ` · travado (corrente baixa ${q.tentativas} vezes)`
                  : q.desligado_por === 'seco'
                    ? ` · desligado por corrente baixa${q.seco_ate ? `, tenta de novo às ${quando(q.seco_ate)}` : ''}`
                    : q.desligado_por === 'vez'
                      ? ' · desligado pelo rodízio (vez do outro)'
                      : ''}
              </div>
            ))}
            {estado.rodizio.ultimo && (
              <div>
                Último movimento: {estado.rodizio.ultimo.texto} ({quando(estado.rodizio.ultimo.em)})
              </div>
            )}
            {estado.rodizio.erro && <div className="font-semibold text-red-700">{estado.rodizio.erro}</div>}
            <div className="mt-1">Ligar, desligar, fixar poço e destravar: só na tela da água da loja, por gerente.</div>
          </div>
        )}
      </div>
      </div>

      {placa && (
        <CartaoFiltros
          placa={placa}
          retrolavagens={estado.retrolavagens ?? []}
          comandos={estado.comandos ?? []}
          filtrosInstalados={config.filtros_instalados === 1}
          podeComandar={podeComandar}
          agora={agora}
          aoPedir={() => setRecarregar((n) => n + 1)}
        />
      )}

      <div className={CARD}>
        <h2 className={H2}>Checklist do sistema</h2>
        {checklist.map(([nome, ok]) => (
          <div key={nome} className="flex items-center gap-2.5 border-b border-[#d3dcdf] py-2 text-[14.5px]">
            <span className={`${TAG} w-[92px] shrink-0 text-center ${TOM[ok == null ? 'fraco' : ok ? 'ok' : 'critico'].tag}`}>
              {ok == null ? 'Sem leitura' : ok ? 'OK' : 'Problema'}
            </span>
            {nome}
          </div>
        ))}
        <div className="mt-2 text-xs text-[#5b6f75]">
          Última leitura:{' '}
          {leitura ? new Date(leitura.criadoEm).toLocaleString('pt-BR', { timeZone: FUSO }) : 'nenhuma ainda'}
        </div>
      </div>
    </section>
  );
}
