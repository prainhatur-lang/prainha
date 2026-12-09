'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

export interface LinhaContracheque {
  id: string | null;
  funcionarioId: string;
  nome: string;
  tipo: string;
  empregador?: string;
  telefone: string | null;
  liquido: number;
  proventos: number;
  descontos: number;
  diasComPonto: number;
  avisos: string[];
  link: string | null;
  waMe: string | null;
  status: string | null;
  modo: string | null;
  erro: string | null;
  enviadoEm: string | null;
  entregueEm: string | null;
  lidoEm: string | null;
  abertoEm: string | null;
  cienciaEm: string | null;
}

interface Modelo {
  nome: string;
  situacao: string;
  detalhe: string | null;
}

const brl = (n: number) => n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const quando = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
    : '';
const fone = (f: string | null) => (f ? `(${f.slice(0, 2)}) ${f.slice(2, 7)}-${f.slice(7)}` : '');
const TIPO: Record<string, string> = { clt: 'CLT', intermitente: 'Intermitente', '12x36': '12x36' };
const SITUACAO_MODELO: Record<string, string> = {
  aprovado: '✓ aprovado pela Meta',
  em_analise: '⏳ em análise na Meta',
  recusado: '✗ recusado pela Meta',
  nao_existe: 'ainda não criado',
  indisponivel: 'não deu para consultar',
};

function Situacao({ l }: { l: LinhaContracheque }) {
  if (!l.id) return <span className="text-slate-400">sem link</span>;
  const partes: string[] = [];
  if (l.status === 'GERADO') partes.push('link gerado');
  if (l.status === 'ENVIADO') partes.push(`enviado ${quando(l.enviadoEm)}`);
  if (l.status === 'WAME') partes.push(`enviado à mão ${quando(l.enviadoEm)}`);
  if (l.status === 'ENTREGUE') partes.push(`entregue ${quando(l.entregueEm)}`);
  if (l.status === 'LIDA') partes.push(`lido ${quando(l.lidoEm)}`);
  if (l.abertoEm) partes.push(`abriu ${quando(l.abertoEm)}`);
  return (
    <div>
      <span className={l.status === 'ERRO' ? 'text-rose-700' : 'text-slate-700'}>
        {l.status === 'ERRO' ? `erro: ${l.erro ?? ''}` : partes.join(' · ')}
      </span>
      {l.cienciaEm && <div className="font-semibold text-emerald-700">✓ ciência {quando(l.cienciaEm)}</div>}
    </div>
  );
}

export function PainelContracheques({
  filialId,
  comp,
  linhas,
  modelo,
  previa,
}: {
  filialId: string;
  comp: string;
  linhas: LinhaContracheque[];
  modelo: Modelo;
  previa: boolean;
}) {
  const router = useRouter();
  const [ocupado, setOcupado] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [falhas, setFalhas] = useState<Array<{ nome: string; erro?: string; waMe?: string }>>([]);
  const comLink = linhas.filter((l) => l.id);
  const aEnviar = comLink.filter((l) => l.telefone && !l.cienciaEm && (l.status === 'GERADO' || l.status === 'ERRO'));
  const semCelular = linhas.filter((l) => !l.telefone);
  const total = linhas.reduce((s, l) => s + l.liquido, 0);

  async function chamar(corpo: Record<string, unknown>) {
    const r = await fetch('/api/rh/contracheques', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filialId, ...corpo }),
    });
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
    return j;
  }

  async function gerar() {
    setOcupado('gerar');
    setMsg(null);
    try {
      const j = await chamar({ acao: 'gerar', comp });
      setMsg(`Links prontos: ${j.novos} novo(s), ${j.atualizados} atualizado(s). Nenhuma mensagem foi enviada.`);
      router.refresh();
    } catch (e) {
      setMsg(`Erro: ${e instanceof Error ? e.message : e}`);
    } finally {
      setOcupado(null);
    }
  }

  async function criarModelo() {
    setOcupado('modelo');
    setMsg(null);
    try {
      const j = await chamar({ acao: 'modelo', criar: true });
      setMsg(`Modelo ${j.modelo.nome}: ${SITUACAO_MODELO[j.modelo.situacao] ?? j.modelo.situacao}${j.modelo.detalhe ? ` (${j.modelo.detalhe})` : ''}`);
      router.refresh();
    } catch (e) {
      setMsg(`Erro: ${e instanceof Error ? e.message : e}`);
    } finally {
      setOcupado(null);
    }
  }

  async function enviar(ids: string[], rotulo: string) {
    if (!ids.length) return;
    if (!window.confirm(`Enviar o contracheque de ${comp.slice(5)}/${comp.slice(0, 4)} pelo WhatsApp para ${rotulo}?`)) return;
    setOcupado('enviar');
    setMsg(null);
    setFalhas([]);
    try {
      const j = (await chamar({ acao: 'enviar', ids })) as {
        resultados: Array<{ nome: string; ok: boolean; modo?: string; motivo?: string; erro?: string; waMe?: string }>;
      };
      const ok = j.resultados.filter((r) => r.ok).length;
      const ruins = j.resultados.filter((r) => !r.ok);
      setMsg(`${ok} enviado(s) pelo WhatsApp da casa.${ruins.length ? ` ${ruins.length} não foram: use o wa.me abaixo.` : ''}`);
      setFalhas(ruins.map((r) => ({ nome: r.nome, erro: r.erro ?? r.motivo, waMe: r.waMe })));
      router.refresh();
    } catch (e) {
      setMsg(`Erro: ${e instanceof Error ? e.message : e}`);
    } finally {
      setOcupado(null);
    }
  }

  async function marcarWaMe(id: string) {
    try {
      await chamar({ acao: 'wame', id });
      router.refresh();
    } catch {
      /* fica como estava */
    }
  }

  return (
    <div className="space-y-4">
      <section className="grid gap-3 sm:grid-cols-4">
        <div className="rounded-lg border border-slate-200 bg-white p-3">
          <p className="text-xs text-slate-500">Recebem contracheque</p>
          <p className="text-xl font-bold text-slate-900">{linhas.length}</p>
          <p className="text-xs text-slate-500">líquido somado {brl(total)}</p>
        </div>
        <div className="rounded-lg border border-slate-200 bg-white p-3">
          <p className="text-xs text-slate-500">Com link gerado</p>
          <p className="text-xl font-bold text-slate-900">{comLink.length}</p>
          <p className="text-xs text-slate-500">{semCelular.length} sem celular na ficha</p>
        </div>
        <div className="rounded-lg border border-slate-200 bg-white p-3">
          <p className="text-xs text-slate-500">Enviados / ciência</p>
          <p className="text-xl font-bold text-slate-900">
            {linhas.filter((l) => l.status && l.status !== 'GERADO' && l.status !== 'ERRO').length} / {linhas.filter((l) => l.cienciaEm).length}
          </p>
        </div>
        <div className="rounded-lg border border-slate-200 bg-white p-3">
          <p className="text-xs text-slate-500">Modelo do WhatsApp ({modelo.nome})</p>
          <p className="text-sm font-semibold text-slate-800">{SITUACAO_MODELO[modelo.situacao] ?? modelo.situacao}</p>
          {modelo.detalhe && <p className="text-xs text-slate-500">{modelo.detalhe}</p>}
          {modelo.situacao === 'nao_existe' && (
            <button onClick={criarModelo} disabled={!!ocupado} className="mt-1 rounded border border-slate-300 px-2 py-0.5 text-xs hover:bg-slate-50">
              {ocupado === 'modelo' ? 'Criando…' : 'Criar modelo na Meta'}
            </button>
          )}
          <p className="mt-1 text-[11px] text-slate-500">Sem modelo aprovado, só sai pelo WhatsApp da casa para quem falou com ela nas últimas 24 h; os outros, pelo wa.me.</p>
        </div>
      </section>

      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={gerar}
          disabled={!!ocupado}
          className="rounded-md bg-slate-900 px-3 py-1.5 text-sm font-semibold text-white hover:bg-slate-700 disabled:opacity-60"
        >
          {ocupado === 'gerar' ? 'Gerando…' : comLink.length ? '↻ Atualizar links (não envia)' : 'Gerar links (não envia)'}
        </button>
        <button
          onClick={() => enviar(aEnviar.map((l) => l.id!), `${aEnviar.length} pessoa(s)`)}
          disabled={!!ocupado || aEnviar.length === 0 || previa}
          title={previa ? 'O mês ainda não fechou' : undefined}
          className="rounded-md bg-emerald-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
        >
          {ocupado === 'enviar' ? 'Enviando…' : `📲 Enviar para ${aEnviar.length} pelo WhatsApp`}
        </button>
        {msg && <span className="text-sm text-slate-700">{msg}</span>}
      </div>

      {falhas.length > 0 && (
        <ul className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          {falhas.map((f, i) => (
            <li key={i}>
              {f.nome}: {f.erro}{' '}
              {f.waMe && (
                <a href={f.waMe} target="_blank" className="font-semibold underline">
                  mandar pelo wa.me
                </a>
              )}
            </li>
          ))}
        </ul>
      )}

      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50 text-left text-xs uppercase text-slate-500">
              <th className="px-3 py-2">Pessoa</th>
              <th className="px-3 py-2">Celular</th>
              <th className="px-3 py-2 text-right">Proventos</th>
              <th className="px-3 py-2 text-right">Descontos</th>
              <th className="px-3 py-2 text-right">Líquido</th>
              <th className="px-3 py-2">Situação</th>
              <th className="px-3 py-2"></th>
            </tr>
          </thead>
          <tbody>
            {linhas.map((l) => (
              <tr key={l.funcionarioId} className="border-b border-slate-100 align-top">
                <td className="px-3 py-2">
                  <div className="font-medium text-slate-900">{l.nome}</div>
                  <div className="text-xs text-slate-500">
                    {TIPO[l.tipo] ?? l.tipo}{l.empregador ? ` · ${l.empregador}` : ''} · {l.diasComPonto} dia(s) de ponto
                  </div>
                  {l.avisos.map((a, i) => (
                    <div key={i} className="text-xs text-amber-700">⚠ {a}</div>
                  ))}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-slate-700">{l.telefone ? fone(l.telefone) : <span className="text-rose-700">sem celular</span>}</td>
                <td className="px-3 py-2 text-right">{brl(l.proventos)}</td>
                <td className="px-3 py-2 text-right">{brl(l.descontos)}</td>
                <td className="px-3 py-2 text-right font-semibold">{brl(l.liquido)}</td>
                <td className="px-3 py-2 text-xs">
                  <Situacao l={l} />
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-xs">
                  {l.link && (
                    <a href={l.link} target="_blank" className="mr-2 text-sky-700 underline">
                      ver
                    </a>
                  )}
                  {l.waMe && !l.cienciaEm && (
                    <a href={l.waMe} target="_blank" onClick={() => l.id && marcarWaMe(l.id)} className="mr-2 text-emerald-700 underline">
                      wa.me
                    </a>
                  )}
                  {l.id && l.telefone && !l.cienciaEm && !previa && l.status !== 'GERADO' && (
                    <button onClick={() => enviar([l.id!], l.nome)} disabled={!!ocupado} className="text-slate-600 underline">
                      reenviar
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {linhas.length === 0 && (
              <tr>
                <td colSpan={7} className="px-3 py-4 text-center text-slate-500">
                  Ninguém com contracheque neste mês.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
