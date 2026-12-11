// Portaria do evento por adesão (dono, 11/12/2026): "quando as pessoas forem
// chegando, a pessoa consiga dar baixa de quem já pagou... toca lá e dá baixa,
// para não entrar duas pessoas com o mesmo nome". Sem login (o caixa abre pelo
// link); token próprio, diferente do link de inscrição e do painel.

import { notFound } from 'next/navigation';
import { db, schema } from '@concilia/db';
import { eq } from 'drizzle-orm';
import { listaPortaria, reconciliarInscricoes, tituloAdesao } from '@/lib/orcamento-adesao';
import { Portaria } from './portaria';

export const dynamic = 'force-dynamic';

export default async function PortariaPage(props: { params: Promise<{ token: string }> }) {
  const { token } = await props.params;
  if (!token || token.length < 20) notFound();

  const [linha] = await db
    .select({ o: schema.orcamentoEvento, filialNome: schema.filial.nome })
    .from(schema.orcamentoEvento)
    .innerJoin(schema.filial, eq(schema.filial.id, schema.orcamentoEvento.filialId))
    .where(eq(schema.orcamentoEvento.adesaoPortariaToken, token))
    .limit(1);
  if (!linha || !linha.o.adesao) notFound();
  const { o, filialNome } = linha;

  await reconciliarInscricoes(o.id);
  const linhas = await listaPortaria(o.id);
  const [ano, mes, dia] = String(o.dataEvento).slice(0, 10).split('-');

  return (
    <main className="min-h-screen bg-slate-100 px-3 py-4">
      <div className="mx-auto max-w-2xl">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
          {filialNome} · portaria do evento
        </p>
        <h1 className="text-lg font-bold text-slate-900">{tituloAdesao(o)}</h1>
        <p className="text-sm text-slate-600">
          {dia}/{mes}/{ano}
          {o.hora ? ` · ${String(o.hora).slice(0, 5)}` : ''}
        </p>
        <Portaria token={token} inicial={linhas} />
      </div>
    </main>
  );
}
