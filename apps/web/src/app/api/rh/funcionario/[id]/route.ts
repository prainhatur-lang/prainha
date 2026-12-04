// PATCH /api/rh/funcionario/[id] — edita cadastro; ativo:false/dataDesligamento exige funcionario.desligar
// religar:true desfaz o desligamento (mesma permissão de quem desliga).

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { db, schema } from '@concilia/db';
import { and, eq, inArray } from 'drizzle-orm';
import { negarSemPerm } from '@/lib/exigir-perm';
import { garantirVinculoFolhaNasFiliais } from '@/lib/rh/vincular-folha-extras';
import { hojeBr } from '@/lib/datas';
import { refazerEscalaDaCasa, type EscalaRefeita } from '@/lib/rh/escala-refazer';
import { validarCnpj, validarCpf } from '@/lib/nfce/documento';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const Body = z.object({
  nome: z.string().min(1).max(200).optional(),
  cpf: z.string().regex(/^\d{11}$/).nullable().optional(),
  telefone: z.string().max(20).nullable().optional(),
  endereco: z.string().max(2000).nullable().optional(),
  cargo: z.string().max(60).nullable().optional(),
  setor: z.string().max(20).nullable().optional(),
  intervaloPreAssinalado: z.boolean().optional(),
  dataAdmissao: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  regimeSalarial: z.enum(['clt_mensal', 'intermitente_hora']).nullable().optional(),
  salarioBase: z.string().regex(/^\d+(\.\d{1,2})?$/).nullable().optional(),
  /** Registro em carteira (folha do contador): quem registra, cargo e CBO. */
  empresaRegistro: z.string().max(120).nullable().optional(),
  cnpjRegistro: z.string().regex(/^\d{14}$/).nullable().optional(),
  cargoRegistro: z.string().max(80).nullable().optional(),
  cbo: z.string().max(10).nullable().optional(),
  matriculaFolha: z.string().max(20).nullable().optional(),
  precisaRevisao: z.boolean().optional(),
  dataDesligamento: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  motivoDesligamento: z.string().max(200).nullable().optional(),
  ativo: z.boolean().optional(),
  /** Desfaz o desligamento: volta pros ativos com o MESMO cadastro (o CPF é
   *  único, recadastrar a pessoa não passa). Limpa data e motivo e deixa o
   *  rastro na observação. */
  religar: z.boolean().optional(),
  /** Filiais ADICIONAIS (além da lotação principal) onde a pessoa também
   *  bate ponto — quem circula entre lojas. Substitui a lista inteira. */
  filiaisExtras: z.array(z.string().uuid()).max(10).optional(),
  /** Sem `filiaisExtras`: refaz o vínculo da folha (fornecedor + acordo +
   *  conta) nas marcações JÁ gravadas, sem substituir a lista. O formulário
   *  manda isso quando as caixinhas não mudaram. */
  revincularExtras: z.boolean().optional(),
});

async function carregar(id: string, userId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return { status: 400 as const, error: 'id invalido' };
  const [fn] = await db.select().from(schema.funcionario).where(eq(schema.funcionario.id, id)).limit(1);
  if (!fn) return { status: 404 as const, error: 'funcionario nao encontrado' };
  // Acesso pela lotação principal OU por uma filial extra (o gerente da
  // outra casa edita quem circula até lá).
  const extras = await db
    .select({ filialId: schema.funcionarioFilialExtra.filialId })
    .from(schema.funcionarioFilialExtra)
    .where(eq(schema.funcionarioFilialExtra.funcionarioId, id));
  const filiaisDaPessoa = [fn.filialId, ...extras.map((e) => e.filialId)];
  const [link] = await db
    .select({ filialId: schema.usuarioFilial.filialId })
    .from(schema.usuarioFilial)
    .where(and(eq(schema.usuarioFilial.usuarioId, userId), inArray(schema.usuarioFilial.filialId, filiaisDaPessoa)))
    .limit(1);
  if (!link) return { status: 403 as const, error: 'sem acesso' };
  return { status: 200 as const, fn };
}

/** Campos que o login só de consulta (RH do contador) pode alterar. */
const CAMPOS_SALARIO_FUNCAO = ['salarioBase', 'cargo', 'cargoRegistro', 'cbo'] as const;

/** Deixa em `d` só salário e função. Devolve a mensagem de recusa quando o
 *  pedido tenta mudar outra coisa; campo igual ao gravado só é descartado. */
function restringirASalarioEFuncao(
  d: z.infer<typeof Body>,
  fn: typeof schema.funcionario.$inferSelect,
): string | null {
  const msg = 'Seu acesso altera só salário e função (cargo, cargo na carteira e CBO). Os outros dados do cadastro são só consulta.';
  if (d.ativo === false || d.dataDesligamento !== undefined || d.religar || d.filiaisExtras !== undefined) return msg;
  const igual = (a: unknown, b: unknown) => String(a ?? '').trim() === String(b ?? '').trim();
  const atual = fn as unknown as Record<string, unknown>;
  const pedido = d as Record<string, unknown>;
  for (const k of Object.keys(pedido)) {
    if ((CAMPOS_SALARIO_FUNCAO as readonly string[]).includes(k)) continue;
    // Marcas que o formulário sempre manda e não são dado da pessoa.
    if (k === 'precisaRevisao' || k === 'revincularExtras' || k === 'ativo') { delete pedido[k]; continue; }
    if (pedido[k] !== undefined && !igual(pedido[k], atual[k])) return msg;
    delete pedido[k];
  }
  // Salário igual em valor (1670 × 1670.00) não conta como mudança.
  if (d.salarioBase != null && fn.salarioBase != null && Number(d.salarioBase) === Number(fn.salarioBase)) {
    delete d.salarioBase;
  }
  // Sem regime não há salário: o formulário manda null e não é pra apagar nada.
  if (d.salarioBase === null && !fn.regimeSalarial) delete d.salarioBase;
  return null;
}

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  const { id } = await params;
  const check = await carregar(id, user.id);
  if (check.status !== 200) return NextResponse.json({ error: check.error }, { status: check.status });

  const json = await req.json().catch(() => null);
  const parsed = Body.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: 'body invalido', details: parsed.error.flatten() }, { status: 400 });
  }
  const d = parsed.data;

  const ehDesligamento = d.ativo === false || d.dataDesligamento !== undefined || d.religar === true;
  // Login só de consulta (RH do contador): altera SÓ salário e função (dono
  // 04/12/2026). O formulário manda o cadastro inteiro: o que veio igual ao
  // gravado é ignorado; qualquer outro campo diferente é recusado.
  const soConsulta = user.app_metadata?.somente_leitura === true;
  if (soConsulta) {
    const semPermConsulta = await negarSemPerm(user.id, 'funcionario.salario_funcao');
    if (semPermConsulta) return semPermConsulta;
    const recusa = restringirASalarioEFuncao(d, check.fn);
    if (recusa) return NextResponse.json({ error: recusa }, { status: 403 });
    console.log(
      `[funcionario] salário/função alterado pelo login de consulta ${user.email} em ${check.fn.nome} (${id}):`,
      JSON.stringify(d),
    );
  } else {
    const semPerm = await negarSemPerm(user.id, ehDesligamento ? 'funcionario.desligar' : 'funcionario.update');
    if (semPerm) return semPerm;
  }

  const set: Record<string, unknown> = { atualizadoEm: new Date() };
  if (d.nome !== undefined) set.nome = d.nome.trim();
  // Cadastro não aceita documento errado (dono 26/11/2026). Só barra quando o
  // número enviado MUDOU: quem já está com documento errado segue editável nos
  // outros campos, e a correção (número certo) passa.
  if (d.cpf && d.cpf !== check.fn.cpf && !validarCpf(d.cpf)) {
    return NextResponse.json({ error: 'CPF não confere (dígito verificador). Confira os números com o documento: cadastro não aceita CPF errado.' }, { status: 400 });
  }
  if (d.cnpjRegistro && d.cnpjRegistro !== check.fn.cnpjRegistro && !validarCnpj(d.cnpjRegistro)) {
    return NextResponse.json({ error: 'CNPJ não confere (dígito verificador). Confira os números: cadastro não aceita CNPJ errado.' }, { status: 400 });
  }
  if (d.cpf !== undefined) set.cpf = d.cpf;
  if (d.telefone !== undefined) set.telefone = d.telefone;
  if (d.endereco !== undefined) set.endereco = d.endereco;
  if (d.cargo !== undefined) set.cargo = d.cargo;
  if (d.setor !== undefined) set.setor = d.setor;
  if (d.intervaloPreAssinalado !== undefined) set.intervaloPreAssinalado = d.intervaloPreAssinalado;
  if (d.dataAdmissao !== undefined) set.dataAdmissao = d.dataAdmissao;
  if (d.regimeSalarial !== undefined) set.regimeSalarial = d.regimeSalarial;
  if (d.salarioBase !== undefined) set.salarioBase = d.salarioBase;
  if (d.empresaRegistro !== undefined) set.empresaRegistro = d.empresaRegistro;
  if (d.cnpjRegistro !== undefined) set.cnpjRegistro = d.cnpjRegistro;
  if (d.cargoRegistro !== undefined) set.cargoRegistro = d.cargoRegistro;
  if (d.cbo !== undefined) set.cbo = d.cbo;
  if (d.matriculaFolha !== undefined) set.matriculaFolha = d.matriculaFolha;
  if (d.precisaRevisao !== undefined) set.precisaRevisao = d.precisaRevisao;
  if (d.dataDesligamento !== undefined) set.dataDesligamento = d.dataDesligamento;
  if (d.motivoDesligamento !== undefined) set.motivoDesligamento = d.motivoDesligamento;
  if (d.ativo !== undefined) set.ativo = d.ativo;

  if (d.religar) {
    if (check.fn.ativo) {
      return NextResponse.json({ error: 'esse funcionário já está ativo' }, { status: 400 });
    }
    // Data e motivo saem juntos: custo CLT e Cliente VIP tratam data de
    // desligamento preenchida como "já saiu", mesmo com ativo = true.
    set.ativo = true;
    set.dataDesligamento = null;
    set.motivoDesligamento = null;
    const dmy = (iso: string) => iso.split('-').reverse().join('/');
    const antes = check.fn.dataDesligamento
      ? ` (estava desligado desde ${dmy(check.fn.dataDesligamento)}${
          check.fn.motivoDesligamento ? `: ${check.fn.motivoDesligamento}` : ''
        })`
      : '';
    set.observacao = [check.fn.observacao, `religado em ${dmy(hojeBr())}${antes}`].filter(Boolean).join(' · ');
  }

  if (Object.keys(set).length === 1 && d.filiaisExtras === undefined && !d.revincularExtras) {
    return NextResponse.json({ error: 'nada pra atualizar' }, { status: 400 });
  }

  // Não deixa marcar a própria filial principal como "extra" — é redundante
  // e quebraria a leitura de quem "circula" vs quem só trabalha ali.
  const filiaisExtras = d.filiaisExtras?.filter((fid) => fid !== check.fn.filialId);
  if (filiaisExtras && filiaisExtras.length > 0) {
    const validas = await db
      .select({ id: schema.filial.id })
      .from(schema.filial)
      .where(inArray(schema.filial.id, filiaisExtras));
    if (validas.length !== filiaisExtras.length) {
      return NextResponse.json({ error: 'filial inválida na lista de extras' }, { status: 400 });
    }
  }

  try {
    let vinculos: Awaited<ReturnType<typeof garantirVinculoFolhaNasFiliais>> = [];
    await db.transaction(async (tx) => {
      if (Object.keys(set).length > 1) {
        await tx.update(schema.funcionario).set(set).where(eq(schema.funcionario.id, id));
      }
      if (filiaisExtras !== undefined) {
        await tx.delete(schema.funcionarioFilialExtra).where(eq(schema.funcionarioFilialExtra.funcionarioId, id));
        if (filiaisExtras.length > 0) {
          await tx
            .insert(schema.funcionarioFilialExtra)
            .values(filiaisExtras.map((filialId) => ({ funcionarioId: id, filialId })));
          // Desmarcar não desativa o vínculo de folha da outra casa: pode
          // haver histórico e ajuste lançado lá. Baixa manual: em /rh/funcionarios,
          // na outra loja, "fora da folha semanal".
          vinculos = await garantirVinculoFolhaNasFiliais(tx, id, filiaisExtras);
        }
      } else if (d.revincularExtras) {
        const gravadas = await tx
          .select({ filialId: schema.funcionarioFilialExtra.filialId })
          .from(schema.funcionarioFilialExtra)
          .where(eq(schema.funcionarioFilialExtra.funcionarioId, id));
        const lista = gravadas.map((g) => g.filialId).filter((fid) => fid !== check.fn.filialId);
        if (lista.length > 0) vinculos = await garantirVinculoFolhaNasFiliais(tx, id, lista);
      }
    });
    // Entrou ou saiu → a escala se refaz (30/11/2026). Extra: falhou, o cadastro já
    // foi salvo — a tela da escala e o resumo diário refazem de novo.
    let escala: EscalaRefeita | null = null;
    if (ehDesligamento || d.dataAdmissao !== undefined || d.regimeSalarial !== undefined) {
      escala = await refazerEscalaDaCasa(check.fn.filialId, hojeBr(), user.id).catch((e) => {
        console.error('[funcionario] refazer escala:', e);
        return null;
      });
    }
    return NextResponse.json({ id, ok: true, vinculos, escala });
  } catch (e) {
    const msg = (e as Error).message ?? '';
    if (msg.includes('uq_funcionario_cpf')) {
      return NextResponse.json({ error: 'já existe um funcionário com esse CPF' }, { status: 409 });
    }
    throw e;
  }
}
