// PONTO PRÓPRIO — loja ↔ nuvem. GET entrega o roster ativo da filial (a loja
// espelha em ponto_funcionario, funciona sem internet); POST recebe o lote
// de batidas (ponto_batida É a fila do lado da loja, cursor por id).
//
// Idempotente: (filial_id, id_local) — reenviar o mesmo lote não duplica.
// Auth: mesma assinatura HMAC dos outros endpoints /api/loja/* (escopo 'ponto').
import { NextResponse, after } from 'next/server';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function confere(partes: string[], sig: string): boolean {
  const seg = process.env.PAGAR_MESA_SECRET;
  if (!seg || seg.length < 16) return false;
  const esperada = createHmac('sha256', seg).update(partes.join('|')).digest('hex');
  const a = Buffer.from(esperada, 'utf8');
  const b = Buffer.from(String(sig || ''), 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function autoriza(f: string, e: number, s: string) {
  return /^[0-9a-f-]{36}$/i.test(f) && e * 1000 >= Date.now() && confere([f, 'ponto', String(e)], s);
}

/** GET ?f&e&s — roster ativo da filial. */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const f = url.searchParams.get('f') ?? '';
  const e = Number(url.searchParams.get('e'));
  const s = url.searchParams.get('s') ?? '';
  if (!autoriza(f, e, s)) return NextResponse.json({ ok: false, erro: 'assinatura inválida' }, { status: 403 });

  const { db, schema } = await import('@concilia/db');
  const { and, eq, or, exists, gte, inArray, isNotNull, isNull } = await import('drizzle-orm');
  const { diasAtrasBr } = await import('@/lib/datas');

  // Roster = lotação principal NESTA filial OU vínculo extra (quem circula
  // entre lojas — ex: segunda na Prainha Bar, terça na Prainha Mar). Um só
  // cadastro/rosto por pessoa; exists() evita duplicar linha por join.
  const pessoas = await db
    .select({
      funcionarioId: schema.funcionario.id,
      nome: schema.funcionario.nome,
      cpf: schema.funcionario.cpf,
      setor: schema.funcionario.setor,
      cargo: schema.funcionario.cargo,
      loginLocal: schema.funcionario.loginLocal,
      faceDescriptor: schema.funcionario.faceDescriptor,
      // gêmeo(a) marcado no /rh/ponto: o tablet pergunta "Quem é você?" em vez
      // de bater direto (loja antiga ignora o campo)
      gemeoDeId: schema.funcionario.gemeoDeId,
      limiteDiasSemana: schema.funcionario.limiteDiasSemana,
      limiteLiberadoDia: schema.funcionario.limiteLiberadoDia,
      // trava de ponto antes da hora (24/10/2026; loja antiga ignora)
      pontoHoraEntrada: schema.funcionario.pontoHoraEntrada,
      pontoHoraFlexivel: schema.funcionario.pontoHoraFlexivel,
      pontoCedoLiberadoDia: schema.funcionario.pontoCedoLiberadoDia,
    })
    .from(schema.funcionario)
    .where(
      and(
        eq(schema.funcionario.ativo, true),
        or(
          eq(schema.funcionario.filialId, f),
          exists(
            db
              .select({ n: schema.funcionarioFilialExtra.id })
              .from(schema.funcionarioFilialExtra)
              .where(
                and(
                  eq(schema.funcionarioFilialExtra.funcionarioId, schema.funcionario.id),
                  eq(schema.funcionarioFilialExtra.filialId, f),
                ),
              ),
          ),
        ),
      ),
    );

  // Correções do RH no /rh/ponto (dias recentes) descem pra loja, senão a
  // próxima batida facial sai com o tipo trocado (entrada no lugar de saída):
  //  - excluidas: batida da loja (id_local) ou incluída na nuvem (nuvem_id)
  //    que o RH excluiu → a loja anula a cópia local;
  //  - corrigidas: origem 'correcao' ativa — inclusão (sem id_local, a loja
  //    grava com nuvem_id e NÃO sobe de volta) ou alteração de batida da loja
  //    (com id_local, a loja atualiza hora/tipo).
  const recentes = await db
    .select({
      id: schema.pontoBatida.id,
      idLocal: schema.pontoBatida.idLocal,
      funcionarioId: schema.pontoBatida.funcionarioId,
      quando: schema.pontoBatida.quando,
      diaOperacional: schema.pontoBatida.diaOperacional,
      tipo: schema.pontoBatida.tipo,
      excluidaEm: schema.pontoBatida.excluidaEm,
    })
    .from(schema.pontoBatida)
    .where(
      and(
        eq(schema.pontoBatida.filialId, f),
        gte(schema.pontoBatida.diaOperacional, diasAtrasBr(3)),
        or(
          isNotNull(schema.pontoBatida.excluidaEm),
          eq(schema.pontoBatida.origem, 'correcao'),
          // Ponto pelo celular (24/10/2026) desce igual à inclusão do RH: a
          // loja grava com nuvem_id e a próxima batida no tablet sai com o
          // tipo certo (saída depois da entrada pelo celular).
          eq(schema.pontoBatida.origem, 'celular'),
        ),
      ),
    );
  const excluidas = recentes.filter((x) => x.excluidaEm);

  // Trava de dias por semana (20/10/2026, quem trabalha sem registro: 2x na
  // semana). A loja só enxerga as batidas DELA; quem circula entre as casas
  // tem os dias das outras aqui — dias operacionais com batida válida nos
  // últimos 8 dias, em qualquer casa. A loja recorta a semana (seg–dom).
  const comLimite = pessoas.filter((p) => p.limiteDiasSemana != null).map((p) => p.funcionarioId);
  const diasPorPessoa = new Map<string, string[]>();
  if (comLimite.length) {
    const dias = await db
      .selectDistinct({ funcionarioId: schema.pontoBatida.funcionarioId, dia: schema.pontoBatida.diaOperacional })
      .from(schema.pontoBatida)
      .where(
        and(
          inArray(schema.pontoBatida.funcionarioId, comLimite),
          gte(schema.pontoBatida.diaOperacional, diasAtrasBr(8)),
          isNull(schema.pontoBatida.excluidaEm),
        ),
      );
    for (const d of dias) {
      const l = diasPorPessoa.get(d.funcionarioId) ?? [];
      l.push(String(d.dia));
      diasPorPessoa.set(d.funcionarioId, l);
    }
  }
  const corrigidas = recentes.filter((x) => !x.excluidaEm);

  // Fora da trava (29/10/2026, lib/rh/trava-semana): registrado desce SEM
  // limite; quem tem escala salva trabalhando hoje desce com o dia de hoje
  // liberado (a loja já entende limite_liberado_dia). Erro aqui não derruba o
  // roster: desce o limite como está gravado.
  const sem = new Set<string>();
  const liberaHoje = new Set<string>();
  const { PONTO_VIRADA_HORA } = await import('@/lib/rh/dia-operacional');
  const { dateToBrYmd } = await import('@/lib/datas');
  const diaPonto = dateToBrYmd(new Date(Date.now() - PONTO_VIRADA_HORA * 3600 * 1000));
  if (comLimite.length) {
    try {
      const { isencoesTravaSemana } = await import('@/lib/rh/trava-semana');
      const x = await isencoesTravaSemana(comLimite, diaPonto);
      for (const id of x.registrados) sem.add(id);
      for (const id of x.naoDiaristas) sem.add(id);
      for (const id of x.escalaNoDia) liberaHoje.add(id);
    } catch (err) {
      console.warn('[ponto] isenção da trava falhou:', err instanceof Error ? err.message : err);
    }
  }

  // Escala de ontem/hoje/amanhã por pessoa (02/12/2026, ponto fora da escala):
  // a loja pergunta "é troca de turno?" quando a pessoa entra num dia de folga
  // e mostra a tela vermelha quando a entrada foge da hora. 'troca' = trabalha
  // no dia por troca de turno (a hora não confere). Sem linha = sem escala.
  const escalaPorPessoa = new Map<string, Record<string, 'folga' | 'trabalha' | 'troca'>>();
  try {
    const { escalasEfetivas } = await import('@/lib/rh/ponto-escala');
    const { somarDias } = await import('@/lib/rh/dia-operacional');
    const esc = await escalasEfetivas(
      pessoas.map((p) => p.funcionarioId),
      somarDias(diaPonto, -1),
      somarDias(diaPonto, 1),
    );
    for (const [fid, dias] of esc) {
      const o: Record<string, 'folga' | 'trabalha' | 'troca'> = {};
      for (const [dia, d] of dias) {
        if (d.folga == null) continue;
        o[dia] = d.folga ? 'folga' : d.porTroca ? 'troca' : 'trabalha';
      }
      escalaPorPessoa.set(fid, o);
    }
  } catch (err) {
    console.warn('[ponto] escala do roster falhou:', err instanceof Error ? err.message : err);
  }

  return NextResponse.json({
    ok: true,
    escala_desde: '2026-12-02',
    excluidas: excluidas.map((x) => ({
      id_local: x.idLocal == null ? null : Number(x.idLocal),
      nuvem_id: x.idLocal == null ? x.id : null,
      funcionario_id: x.funcionarioId,
    })),
    corrigidas: corrigidas.map((x) => ({
      id_local: x.idLocal == null ? null : Number(x.idLocal),
      nuvem_id: x.id,
      funcionario_id: x.funcionarioId,
      quando: x.quando.toISOString(),
      dia_operacional: x.diaOperacional,
      tipo: x.tipo,
    })),
    pessoas: pessoas.map((p) => ({
      funcionario_id: p.funcionarioId,
      face_descriptor: p.faceDescriptor,
      nome: p.nome,
      cpf: p.cpf,
      setor: p.setor,
      cargo: p.cargo,
      login_local: p.loginLocal,
      gemeo_de: p.gemeoDeId,
      limite_dias_semana: sem.has(p.funcionarioId) ? null : (p.limiteDiasSemana ?? null),
      limite_liberado_dia: liberaHoje.has(p.funcionarioId) ? diaPonto : (p.limiteLiberadoDia ?? null),
      dias_semana: diasPorPessoa.get(p.funcionarioId) ?? [],
      // entrada flexível (19/11/2026): a hora é só a prevista — a loja não trava
      hora_entrada: p.pontoHoraFlexivel ? null : (p.pontoHoraEntrada ?? null),
      cedo_liberado_dia: p.pontoCedoLiberadoDia ?? null,
      escala_dias: escalaPorPessoa.get(p.funcionarioId) ?? {},
    })),
  });
}

const Batida = z.object({
  id: z.coerce.number().int().positive(),
  funcionario_id: z.string().uuid(),
  quando: z.string().min(10),
  dia_operacional: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  tipo: z.enum(['entrada', 'saida']),
  dispositivo: z.string().max(120).nullable().optional(),
  login_local: z.string().max(60).nullable().optional(),
  /** "Não sou eu" no tablet antes de subir — chega já excluída. */
  anulada: z.boolean().optional(),
});
const Body = z.object({
  f: z.string(),
  e: z.coerce.number(),
  s: z.string(),
  batidas: z.array(Batida).max(500),
});

/** POST {f,e,s,batidas:[...]} — grava/atualiza o lote e projeta em folha_horas. */
export async function POST(request: Request) {
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ ok: false, erro: 'corpo inválido' }, { status: 400 });
  const { f, e, s, batidas } = parsed.data;
  if (!autoriza(f, e, s)) return NextResponse.json({ ok: false, erro: 'assinatura inválida' }, { status: 403 });
  if (batidas.length === 0) return NextResponse.json({ ok: true, recebidos: 0, ultimo_id: null });

  const { db, schema } = await import('@concilia/db');
  const { and, eq, exists, inArray, or, sql } = await import('drizzle-orm');
  const { projetarPontoEmFolhaHoras } = await import('@/lib/rh/projetar-horas');

  // Descarta batidas de funcionario_id que não pertence a esta filial — loga, não derruba o lote.
  // "Pertence" = mesma regra do roster do GET: lotação principal AQUI ou vínculo
  // extra (quem circula entre lojas bate ponto na outra casa e tem acordo lá).
  const idsUnicos = [...new Set(batidas.map((b) => b.funcionario_id))];
  const pertencem = await db
    .select({ id: schema.funcionario.id })
    .from(schema.funcionario)
    .where(
      and(
        inArray(schema.funcionario.id, idsUnicos),
        or(
          eq(schema.funcionario.filialId, f),
          exists(
            db
              .select({ n: schema.funcionarioFilialExtra.id })
              .from(schema.funcionarioFilialExtra)
              .where(
                and(
                  eq(schema.funcionarioFilialExtra.funcionarioId, schema.funcionario.id),
                  eq(schema.funcionarioFilialExtra.filialId, f),
                ),
              ),
          ),
        ),
      ),
    );
  const idsValidos = new Set(pertencem.map((p) => p.id));

  const validas = batidas.filter(
    (b) => idsValidos.has(b.funcionario_id) && !Number.isNaN(new Date(b.quando).getTime()),
  );
  const rejeitadas = batidas.length - validas.length;
  if (rejeitadas > 0) {
    console.error(`[loja/ponto] ${rejeitadas} batida(s) descartada(s) — funcionario_id sem lotação (principal ou extra) na filial ${f}`);
  }

  if (validas.length > 0) {
    await db
      .insert(schema.pontoBatida)
      .values(
        validas.map((b) => ({
          filialId: f,
          funcionarioId: b.funcionario_id,
          quando: new Date(b.quando),
          diaOperacional: b.dia_operacional,
          tipo: b.tipo,
          origem: 'vendas_local',
          idLocal: b.id,
          dispositivo: b.dispositivo ?? null,
          loginLocal: b.login_local ?? null,
          excluidaEm: b.anulada ? new Date() : null,
        })),
      )
      .onConflictDoUpdate({
        target: [schema.pontoBatida.filialId, schema.pontoBatida.idLocal],
        set: {
          quando: sql`excluded.quando`,
          diaOperacional: sql`excluded.dia_operacional`,
          tipo: sql`excluded.tipo`,
          dispositivo: sql`excluded.dispositivo`,
          loginLocal: sql`excluded.login_local`,
          excluidaEm: sql`COALESCE(${schema.pontoBatida.excluidaEm}, excluded.excluida_em)`,
        },
      });

    // Ponto fora da escala (02/12/2026): a batida fica gravada; a 1ª entrada
    // do dia fora da escala vira pendência ANTES da projeção (a folha já sai
    // contando pela escala) e o gerente é avisado depois da resposta.
    let pendNovas: string[] = [];
    try {
      const { registrarPendenciasEscala } = await import('@/lib/rh/ponto-escala');
      const novas = await registrarPendenciasEscala(
        f,
        validas.filter((b) => !b.anulada).map((b) => ({ funcionarioId: b.funcionario_id, dia: b.dia_operacional })),
        'vendas_local',
        { avisar: false },
      );
      pendNovas = novas.map((n) => n.id);
    } catch (err) {
      console.error('[loja/ponto] pendência da escala falhou:', err);
    }

    const dias = validas.map((b) => b.dia_operacional);
    const diaMin = dias.reduce((m, d) => (d < m ? d : m));
    const diaMax = dias.reduce((m, d) => (d > m ? d : m));
    await projetarPontoEmFolhaHoras(f, diaMin, diaMax).catch((err) =>
      console.error('[loja/ponto] projeção em folha_horas falhou:', err),
    );
    if (pendNovas.length) {
      after(async () => {
        const { avisarPendencias } = await import('@/lib/rh/ponto-escala');
        await avisarPendencias(pendNovas);
      });
    }
  }

  const ultimo = batidas.reduce((m, b) => Math.max(m, b.id), 0);
  return NextResponse.json({ ok: true, recebidos: validas.length, ultimo_id: ultimo });
}
