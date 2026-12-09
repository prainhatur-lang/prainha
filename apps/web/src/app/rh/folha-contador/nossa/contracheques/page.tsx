// /rh/folha-contador/nossa/contracheques — contracheques pelo WhatsApp (dono
// 09/12/2026: "emitir também os contra-cheques pelo WhatsApp de todos, das horas
// registradas, de acordo com a legislação. Só os registrados CLT, intermitente e
// 12 por 36"). Prévia de quem recebe e de quem fica de fora (e por quê), link de
// cada pessoa e a situação do envio (enviado, entregue, lido, ciência).
// Nada sai sozinho: gerar links não manda mensagem; "Enviar" pede confirmação.

import Link from 'next/link';
import { redirect } from 'next/navigation';
import { db, schema } from '@concilia/db';
import { and, eq } from 'drizzle-orm';
import { createClient } from '@/lib/supabase/server';
import { exigirPerm } from '@/lib/exigir-perm';
import { filiaisDoUsuario } from '@/lib/filiais';
import { escolherFilial } from '@/lib/filial-ativa';
import { hojeBr } from '@/lib/datas';
import { AppHeader } from '@/components/app-header';
import { telefonesForaDosEnvios } from '@/lib/whatsapp-nao-enviar';
import { contrachequesDoMes, nomeCompetencia } from '@/lib/rh/contracheque-mes';
import {
  estadoModeloContracheque,
  linkContracheque,
  linkWaMeContracheque,
  textoContracheque,
} from '@/lib/rh/contracheque-envio';
import { PainelContracheques, type LinhaContracheque } from './painel';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

type SP = { filialId?: string; comp?: string };

export default async function ContrachequesPage(props: { searchParams: Promise<SP> }) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect('/login');
  await exigirPerm(user.id, 'folha_equipe.read');

  const filiais = await filiaisDoUsuario(user.id);
  const sp = await props.searchParams;
  const escolhida = await escolherFilial(filiais, sp.filialId);
  if (!escolhida) redirect('/rh/folha-contador');
  const filial = escolhida;

  const mesAtual = hojeBr().slice(0, 7);
  const [ma, mm] = mesAtual.split('-').map(Number);
  const mesPassado = `${mm === 1 ? ma! - 1 : ma}-${String(mm === 1 ? 12 : mm! - 1).padStart(2, '0')}`;
  const comp = sp.comp && /^\d{4}-\d{2}$/.test(sp.comp) && sp.comp <= mesAtual ? sp.comp : mesPassado;
  const previa = comp >= mesAtual;

  const T = schema.contrachequeEnvio;
  const [mes, gravados, modelo] = await Promise.all([
    contrachequesDoMes(filial.id, comp),
    db
      .select({
        id: T.id,
        funcionarioId: T.funcionarioId,
        token: T.token,
        status: T.status,
        modo: T.modo,
        erro: T.erro,
        telefone: T.telefone,
        calculo: T.calculo,
        geradoEm: T.geradoEm,
        enviadoEm: T.enviadoEm,
        entregueEm: T.entregueEm,
        lidoEm: T.lidoEm,
        abertoEm: T.abertoEm,
        cienciaEm: T.cienciaEm,
      })
      .from(T)
      .where(and(eq(T.filialId, filial.id), eq(T.competencia, comp))),
    estadoModeloContracheque(true),
  ]);
  const porPessoa = new Map(gravados.map((g) => [g.funcionarioId, g]));
  const naoEnviar = await telefonesForaDosEnvios(mes.dentro.map((p) => p.telefone).filter((t): t is string => !!t));

  const linhas: LinhaContracheque[] = mes.dentro.map((p) => {
    const g = porPessoa.get(p.funcionarioId);
    const gravadoCalc = g?.calculo as { calc?: { liquido?: number } } | undefined;
    const mudou = !!g && !g.cienciaEm && Math.abs((gravadoCalc?.calc?.liquido ?? 0) - p.foto.calc.liquido) > 0.009;
    const avisos = [...p.avisos];
    if (p.telefone && naoEnviar.has(p.telefone)) avisos.push(`celular na lista "não enviar" (${naoEnviar.get(p.telefone)}); contracheque é do contrato, vai mesmo assim`);
    if (mudou) avisos.push('o cálculo mudou depois que o link foi gerado: gere de novo antes de enviar');
    return {
      id: g?.id ?? null,
      funcionarioId: p.funcionarioId,
      nome: p.nome,
      tipo: p.tipo,
      empregador: p.foto.empregador || mes.casa,
      telefone: p.telefone,
      liquido: p.foto.calc.liquido,
      proventos: p.foto.calc.proventos,
      descontos: p.foto.calc.descontos,
      diasComPonto: p.foto.calc.diasComPonto,
      avisos,
      link: g ? linkContracheque(g.token) : null,
      waMe: g && p.telefone ? linkWaMeContracheque(p.telefone, textoContracheque(p.nome, comp, p.foto.empregador || mes.casa, g.token)) : null,
      status: g?.status ?? null,
      modo: g?.modo ?? null,
      erro: g?.erro ?? null,
      enviadoEm: g?.enviadoEm?.toISOString() ?? null,
      entregueEm: g?.entregueEm?.toISOString() ?? null,
      lidoEm: g?.lidoEm?.toISOString() ?? null,
      abertoEm: g?.abertoEm?.toISOString() ?? null,
      cienciaEm: g?.cienciaEm?.toISOString() ?? null,
    };
  });
  // Link gerado de quem saiu da lista (mudou o regime, por exemplo): continua visível.
  const sobras = gravados.filter((g) => !mes.dentro.some((p) => p.funcionarioId === g.funcionarioId));

  const comps: string[] = [];
  for (let i = 0; i < 6; i++) {
    const d = new Date(Date.UTC(ma!, mm! - 1 - i, 1));
    comps.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }

  return (
    <main className="min-h-screen bg-slate-50">
      <AppHeader userEmail={user.email} />
      <div className="mx-auto max-w-6xl px-4 py-6">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div>
            <Link href={`/rh/folha-contador?filialId=${filial.id}&comp=${comp}`} className="text-xs text-slate-500 hover:underline">
              ← Folha
            </Link>
            <h1 className="text-xl font-bold text-slate-900">📲 Contracheques pelo WhatsApp</h1>
            <p className="text-sm text-slate-600">
              {filial.nome} · {nomeCompetencia(comp)} · só CLT, intermitente e 12x36. Cada pessoa recebe o link do recibo do mês com as horas do ponto e confirma que recebeu.
            </p>
          </div>
          <div className="flex flex-wrap gap-1 text-xs">
            {filiais.length > 1 &&
              filiais.map((f) => (
                <a
                  key={f.id}
                  href={`/rh/folha-contador/nossa/contracheques?filialId=${f.id}&comp=${comp}`}
                  className={`rounded-md border px-2 py-1 ${f.id === filial.id ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-300 bg-white text-slate-700'}`}
                >
                  {f.nome}
                </a>
              ))}
          </div>
        </div>
        <div className="mb-4 flex flex-wrap gap-1 text-xs">
          {comps.map((c) => (
            <a
              key={c}
              href={`/rh/folha-contador/nossa/contracheques?filialId=${filial.id}&comp=${c}`}
              className={`rounded-md border px-2 py-1 ${c === comp ? 'border-emerald-700 bg-emerald-700 text-white' : 'border-slate-300 bg-white text-slate-700'}`}
            >
              {nomeCompetencia(c)}
            </a>
          ))}
        </div>
        {previa && (
          <p className="mb-4 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800">
            {nomeCompetencia(comp)} ainda não fechou: os valores são prévia e mudam até o fim do mês.
          </p>
        )}

        <PainelContracheques filialId={filial.id} comp={comp} linhas={linhas} modelo={modelo} previa={previa} />

        {sobras.length > 0 && (
          <section className="mt-6 rounded-lg border border-slate-200 bg-white p-4">
            <h2 className="text-sm font-semibold text-slate-800">Links gerados de quem saiu da lista</h2>
            <ul className="mt-2 space-y-1 text-sm text-slate-700">
              {sobras.map((g) => (
                <li key={g.id}>
                  {(g.calculo as { nome?: string })?.nome ?? g.funcionarioId} · {g.status}
                  {g.cienciaEm ? ' · ciência dada' : ''} ·{' '}
                  <a href={linkContracheque(g.token)} target="_blank" className="text-sky-700 underline">
                    abrir
                  </a>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="mt-6 rounded-lg border border-slate-200 bg-white p-4">
          <h2 className="text-sm font-semibold text-slate-800">Ficam de fora ({mes.fora.length})</h2>
          {mes.fora.length === 0 ? (
            <p className="mt-1 text-sm text-slate-500">Ninguém.</p>
          ) : (
            <table className="mt-2 w-full text-sm">
              <tbody>
                {mes.fora.map((p) => (
                  <tr key={p.funcionarioId} className="border-b border-slate-100">
                    <td className="py-1 pr-3 text-slate-800">{p.nome}</td>
                    <td className="py-1 text-slate-500">{p.motivo}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      </div>
    </main>
  );
}
