// Documento do orçamento de evento — pronto pra imprimir / salvar em PDF.

import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { exigirPerm } from '@/lib/exigir-perm';
import { podeUsuario } from '@/lib/permissoes-runtime';
import { filiaisDoUsuario } from '@/lib/filiais';
import { db, schema } from '@concilia/db';
import { eq } from 'drizzle-orm';
import { numeroOrcamento, type StatusOrcamento } from '@/lib/orcamentos';
import { DocOrcamento } from '../doc-orcamento';
import { DocActions } from './doc-actions';
import { LinkAceiteBox } from './link-aceite-box';
import { ConferenciaBox } from './conferencia-box';
import { hojeBr } from '@/lib/datas';
import { recebimentosDoOrcamento } from '@/lib/orcamentos-server';
import { RecebimentosBox } from './recebimentos-box';
import { AdesaoBox } from './adesao-box';
import { reconciliarInscricoes, resumoAdesao } from '@/lib/orcamento-adesao';

export const dynamic = 'force-dynamic';

export default async function OrcamentoDocPage(props: {
  params: Promise<{ id: string }>;
}) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect('/login');
  await exigirPerm(user.id, 'orcamento.read');
  const podeEditar = await podeUsuario(user.id, 'orcamento.update');
  const podeDeletar = await podeUsuario(user.id, 'orcamento.delete');

  const { id } = await props.params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();

  const [o] = await db
    .select()
    .from(schema.orcamentoEvento)
    .where(eq(schema.orcamentoEvento.id, id))
    .limit(1);
  if (!o) notFound();

  const filiais = await filiaisDoUsuario(user.id);
  const filial = filiais.find((f) => f.id === o.filialId);
  if (!filial) redirect('/orcamentos');

  // Origin real do request (localhost em dev, app.prainhabar.com em prod).
  const h = await headers();
  const host = h.get('host') ?? 'app.prainhabar.com';
  const proto = host.startsWith('localhost') || host.startsWith('127.') ? 'http' : 'https';
  const linkAceite = o.aceiteToken ? `${proto}://${host}/orcamento/${o.aceiteToken}` : null;

  // Recebido × saldo + link de cartão do que falta (só quem edita orçamento).
  const recebimentos = podeEditar ? await recebimentosDoOrcamento(o) : null;
  const [, mesEv, diaEv] = String(o.dataEvento).slice(0, 10).split('-');

  // Evento por adesão: reconfere os Pix abertos e monta a lista de quem pagou.
  if (o.adesao) await reconciliarInscricoes(o.id).catch(() => null);
  const resumoDaAdesao = o.adesao || o.adesaoToken ? await resumoAdesao(o.id) : null;
  const base = `${proto}://${host}`;

  return (
    <main className="min-h-screen bg-slate-100 print:bg-white">
      <DocActions
        id={o.id}
        status={(o.status as StatusOrcamento) ?? 'aberto'}
        podeEditar={podeEditar}
        podeDeletar={podeDeletar}
      />

      {linkAceite && (
        <LinkAceiteBox
          url={linkAceite}
          clienteTelefone={o.clienteTelefone}
          filialNome={filial.nome}
          numero={numeroOrcamento(o.numero)}
          entradaValor={o.entradaValor == null ? null : Number(o.entradaValor)}
          aceiteNome={o.aceiteNome}
          aceiteEm={o.aceiteEm ? o.aceiteEm.toISOString() : null}
          pagamentoStatus={o.pagamentoStatus}
          pagoEm={o.pagoEm ? o.pagoEm.toISOString() : null}
        />
      )}

      {recebimentos && (
        <RecebimentosBox
          orcamentoId={o.id}
          inicial={recebimentos}
          descricaoPadrao={`Evento ${diaEv}/${mesEv} — orçamento nº ${numeroOrcamento(o.numero)}`}
          nomePadrao={o.clienteNome ?? ''}
          telefonePadrao={o.clienteTelefone ?? ''}
        />
      )}

      <AdesaoBox
        id={o.id}
        podeEditar={podeEditar}
        filialNome={filial.nome}
        ativo={o.adesao}
        titulo={o.adesaoTitulo}
        tituloPadrao={`Evento ${o.clienteNome}`}
        valor={o.adesaoValor == null ? null : Number(o.adesaoValor)}
        valorPessoa={o.valorPessoa == null ? null : Number(o.valorPessoa)}
        whatsapp={o.adesaoWhatsapp}
        limite={o.adesaoLimite}
        encerrada={o.adesaoEncerrada}
        linkInscricao={o.adesaoToken ? `${base}/orcamento/adesao/${o.adesaoToken}` : null}
        linkPainel={o.adesaoPainelToken ? `${base}/orcamento/painel/${o.adesaoPainelToken}` : null}
        linkPortaria={o.adesaoPortariaToken ? `${base}/orcamento/portaria/${o.adesaoPortariaToken}` : null}
        resumo={resumoDaAdesao}
      />

      {String(o.dataEvento) <= hojeBr() && (
        <ConferenciaBox id={o.id} podeEditar={podeEditar} />
      )}

      <DocOrcamento
        o={o}
        filialNome={filial.nome}
        filialCnpj={filial.cnpj}
        linkAceite={linkAceite}
      />
    </main>
  );
}
