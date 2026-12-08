// Feriado trabalhado (dono 08/12/2026): quem trabalhou no feriado ganha uma
// folga em até 60 dias (CCT SINDHOTRE). O gerente escolhe o dia aqui e ele vira
// folga na escala do mês. Sem folga no prazo, a folha mensal paga as horas do
// feriado em dobro. Intermitente não tem folga: o adicional sai na folha do mês.
// Regra e conta em lib/rh/feriado-trabalhado.ts.

import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { exigirPerm } from '@/lib/exigir-perm';
import { podeUsuario } from '@/lib/permissoes-runtime';
import { filiaisDoUsuario } from '@/lib/filiais';
import { escolherFilial } from '@/lib/filial-ativa';
import { AppHeader } from '@/components/app-header';
import { hojeBr } from '@/lib/datas';
import {
  detectarFeriadosTrabalhados,
  listarFeriadosDaCasa,
  FERIADO_AVISO_DIAS,
  FERIADO_PRAZO_DIAS,
} from '@/lib/rh/feriado-trabalhado';
import { ListaFeriados } from './lista';

export const dynamic = 'force-dynamic';

interface SP {
  filialId?: string;
}

export default async function FeriadosPage(props: { searchParams: Promise<SP> }) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect('/login');
  await exigirPerm(user.id, 'folha_equipe.read');

  const filiais = await filiaisDoUsuario(user.id);
  const sp = await props.searchParams;
  const filialSelecionada = await escolherFilial(filiais, sp.filialId);
  if (!filialSelecionada) {
    return (
      <main className="min-h-screen bg-slate-50">
        <AppHeader userEmail={user.email} />
        <p className="mx-auto max-w-3xl px-6 py-10 text-sm text-slate-500">Nenhuma filial disponível.</p>
      </main>
    );
  }
  const filial = filialSelecionada;
  const hoje = hojeBr();

  // Quem trabalhou no feriado sai do ponto a cada abertura da tela. Extra —
  // falhou, a lista mostra o que já estava gravado.
  const detectado = await detectarFeriadosTrabalhados({ hoje, filialId: filial.id }).catch((e) => {
    console.error('[feriados] detectar:', e);
    return null;
  });
  const [linhas, podeEditar] = await Promise.all([
    listarFeriadosDaCasa(filial.id),
    podeUsuario(user.id, 'funcionario.update'),
  ]);

  return (
    <main className="min-h-screen bg-slate-50">
      <AppHeader userEmail={user.email} />
      <section className="mx-auto max-w-6xl px-4 py-8">
        <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-slate-900">Feriado trabalhado — folga ou dobro</h1>
            <p className="mt-1 text-sm text-slate-600">
              {filial.nome} · quem trabalhou no feriado ganha 1 folga em até {FERIADO_PRAZO_DIAS} dias. Sem folga
              no prazo, a folha do mês paga as horas do feriado em dobro. Intermitente recebe o adicional na folha do
              mês do feriado. O relatório diário avisa {FERIADO_AVISO_DIAS} dias antes de vencer.
            </p>
          </div>
          <a
            href={`/rh/escala-mensal?filialId=${filial.id}`}
            className="rounded-md border border-slate-200 bg-white px-3 py-1.5 text-sm text-slate-600 hover:bg-slate-50"
          >
            Escala do mês
          </a>
        </div>

        {filiais.length > 1 && (
          <div className="mb-4 flex flex-wrap gap-2">
            {filiais.map((f) => {
              const active = f.id === filial.id;
              return (
                <a
                  key={f.id}
                  href={`?filialId=${f.id}`}
                  className={`rounded-md border px-3 py-1.5 text-sm ${
                    active
                      ? 'border-blue-500 bg-blue-50 text-blue-700 font-medium'
                      : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  {f.nome}
                </a>
              );
            })}
          </div>
        )}

        {detectado === null && (
          <p className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
            Não consegui ler o ponto agora: a lista abaixo é a que já estava gravada.
          </p>
        )}

        <ListaFeriados linhas={linhas} hoje={hoje} podeEditar={podeEditar} />
      </section>
    </main>
  );
}
