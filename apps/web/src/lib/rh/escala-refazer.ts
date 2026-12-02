// Entrou ou saiu → a escala se refaz (dono 30/11/2026: "Subiu o documento, mas
// ontem você esperava ele no trabalho. Então, a partir do momento que alguém
// entrar ou sair, tem que refazer toda a escala").
//
// Até aqui a saída só virava AVISO (escala-pendencias): quem saiu continuava
// marcado pra trabalhar em rh_escala_dia, e tudo que lê a escala (ponto, banco
// de horas, VT, faltas da rescisão) seguia esperando a pessoa. Agora:
//
//   saída    todo dia de trabalho DEPOIS do desligamento vira folga. Os dias de
//            hoje em diante ficam marcados `vago` — o furo continua aparecendo
//            em Pendências da escala com quem pode cobrir (o gerente decide).
//   volta    quem foi religado recupera os dias que ainda estavam vagos.
//   entrada  CLT mensal admitido nos últimos 30 dias, sem nenhum dia de escala
//            pela frente, entra pela sugestão (folga fixa + domingo da CCT) nos
//            meses em que a casa já tem escala salva. Intermitente e diarista
//            não: trabalham por chamada, a escala deles é do gerente.
//            Sem folga fixa (sem jornada fixa nem ponto pra saber o dia) a
//            sugestão sai sem folga na semana — essa NÃO se salva (dono
//            02/12/2026: o Jefferson ganhou 30 dias seguidos de trabalho). A
//            pessoa fica em `semFolga` e em Pendências da escala ("sem escala
//            salva") até o gerente marcar a folga na grade.
//
// Idempotente; pode ser chamada quantas vezes for (rota do desligamento, tela
// da escala, resumo diário).

import { db, schema } from '@concilia/db';
import { sql, type SQL } from 'drizzle-orm';
import { somarDias } from '@/lib/rh/dia-operacional';
import { montarEscalaMes } from '@/lib/rh/escala-mensal';

export interface EscalaRefeita {
  /** Quem saiu e foi tirado da escala (só dias de hoje em diante). */
  saidas: Array<{ funcionarioId: string; nome: string; cargo: string | null; desligamento: string | null; dias: string[] }>;
  /** Quem voltou e recuperou os dias que estavam vagos. */
  voltas: Array<{ funcionarioId: string; nome: string; dias: number }>;
  /** Quem entrou e ganhou escala pela sugestão. */
  entradas: Array<{ funcionarioId: string; nome: string; cargo: string | null; admissao: string; de: string; ate: string; dias: number }>;
  /** Quem entrou mas ficou sem escala: sem folga fixa, a sugestão não teria folga
   *  na semana. Não é mudança — é aviso pro gerente marcar a folga na grade. */
  semFolga: Array<{ funcionarioId: string; nome: string; cargo: string | null; admissao: string }>;
}

export function escalaMudou(r: EscalaRefeita | null | undefined): boolean {
  return !!r && r.saidas.length + r.voltas.length + r.entradas.length > 0;
}

async function q<T>(query: SQL): Promise<T[]> {
  return (await db.execute(query)) as unknown as T[];
}

export async function refazerEscalaDaCasa(filialId: string, hoje: string, usuarioId: string | null): Promise<EscalaRefeita> {
  const out: EscalaRefeita = { saidas: [], voltas: [], entradas: [], semFolga: [] };
  const quem = usuarioId ? sql`${usuarioId}::uuid` : sql`NULL`;

  // --- Saída: depois do desligamento ninguém é esperado -------------------
  const tirados = await q<{ id: string; nome: string; cargo: string | null; dd: string | null; dia: string }>(sql`
    UPDATE rh_escala_dia e
       SET folga = true, vago = (e.dia >= ${hoje}::date), atualizado_em = now(), atualizado_por = ${quem}
      FROM funcionario f
     WHERE f.id = e.funcionario_id
       AND f.filial_id = ${filialId}
       AND e.filial_id = ${filialId}
       AND (f.data_desligamento IS NOT NULL OR NOT f.ativo)
       AND NOT e.folga
       AND (f.data_desligamento IS NULL OR e.dia > f.data_desligamento)
       AND (f.data_desligamento IS NOT NULL OR e.dia >= ${hoje}::date)
    RETURNING f.id::text AS id, f.nome, f.cargo, f.data_desligamento::text AS dd, e.dia::text AS dia
  `);
  const porPessoa = new Map<string, EscalaRefeita['saidas'][number]>();
  for (const t of tirados) {
    if (t.dia < hoje) continue; // dia que já passou: só deixa de contar como esperado
    const p = porPessoa.get(t.id) ?? { funcionarioId: t.id, nome: t.nome, cargo: t.cargo, desligamento: t.dd, dias: [] };
    p.dias.push(t.dia);
    porPessoa.set(t.id, p);
  }
  for (const p of porPessoa.values()) {
    p.dias.sort();
    out.saidas.push(p);
  }

  // --- Volta: religado recupera o que ainda estava vago -------------------
  const voltaram = await q<{ id: string; nome: string }>(sql`
    UPDATE rh_escala_dia e
       SET folga = false, vago = false, atualizado_em = now(), atualizado_por = ${quem}
      FROM funcionario f
     WHERE f.id = e.funcionario_id
       AND f.filial_id = ${filialId}
       AND e.filial_id = ${filialId}
       AND e.vago
       AND f.ativo
       AND (f.data_desligamento IS NULL OR e.dia <= f.data_desligamento)
    RETURNING f.id::text AS id, f.nome
  `);
  const voltas = new Map<string, { funcionarioId: string; nome: string; dias: number }>();
  for (const v of voltaram) {
    const p = voltas.get(v.id) ?? { funcionarioId: v.id, nome: v.nome, dias: 0 };
    p.dias++;
    voltas.set(v.id, p);
  }
  out.voltas.push(...voltas.values());

  // --- Entrada: CLT mensal novo, sem escala pela frente -------------------
  const novos = await q<{ id: string; nome: string; cargo: string | null; da: string }>(sql`
    SELECT f.id::text AS id, f.nome, f.cargo, f.data_admissao::text AS da
      FROM funcionario f
     WHERE f.filial_id = ${filialId}
       AND f.ativo
       AND f.data_desligamento IS NULL
       AND f.regime_salarial = 'clt_mensal'
       AND f.data_admissao >= ${somarDias(hoje, -30)}::date
       AND NOT EXISTS (
         SELECT 1 FROM rh_escala_dia e
          WHERE e.funcionario_id = f.id AND e.dia >= GREATEST(${hoje}::date, f.data_admissao)
       )
  `);
  if (novos.length) {
    // Meses (o de hoje e o seguinte) em que a casa já tem escala salva pela frente.
    const meses = await q<{ mes: string }>(sql`
      SELECT DISTINCT to_char(e.dia, 'YYYY-MM') AS mes
        FROM rh_escala_dia e
       WHERE e.filial_id = ${filialId}
         AND e.dia >= ${hoje}::date
         AND e.dia < (date_trunc('month', ${hoje}::date) + interval '2 months')::date
       ORDER BY 1
    `);
    const valores: (typeof schema.rhEscalaDia.$inferInsert)[] = [];
    const resumo = new Map<string, EscalaRefeita['entradas'][number]>();
    const semFolga = new Map<string, EscalaRefeita['semFolga'][number]>();
    for (const { mes } of meses) {
      const escala = await montarEscalaMes(filialId, mes, hoje);
      for (const n of novos) {
        const pessoa = escala.pessoas.find((p) => p.funcionarioId === n.id);
        if (!pessoa) continue;
        // Sem folga fixa a sugestão não tem folga na semana: não salva, avisa.
        if (pessoa.folgaFixa == null) {
          semFolga.set(n.id, { funcionarioId: n.id, nome: n.nome, cargo: n.cargo, admissao: n.da });
          continue;
        }
        const inicio = n.da > hoje ? n.da : hoje;
        for (const [dia, folga] of Object.entries(pessoa.sugestao)) {
          if (dia < inicio) continue;
          valores.push({ funcionarioId: n.id, dia, filialId, folga, atualizadoPor: usuarioId });
          const r = resumo.get(n.id) ?? { funcionarioId: n.id, nome: n.nome, cargo: n.cargo, admissao: n.da, de: dia, ate: dia, dias: 0 };
          if (dia < r.de) r.de = dia;
          if (dia > r.ate) r.ate = dia;
          r.dias++;
          resumo.set(n.id, r);
        }
      }
    }
    if (valores.length) {
      await db.insert(schema.rhEscalaDia).values(valores).onConflictDoNothing();
      out.entradas.push(...resumo.values());
    }
    for (const s of semFolga.values()) if (!resumo.has(s.funcionarioId)) out.semFolga.push(s);
  }

  return out;
}
