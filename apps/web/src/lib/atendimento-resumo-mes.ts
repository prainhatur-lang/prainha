// Resumo do mês do atendimento por WhatsApp (dono, 04/12/2026: "coloca essa
// informação no sistema, na parte dos atendimentos, em cima, atendimentos no
// mês"). Conta pelas mensagens gravadas em atendimento_mensagem, mês no
// horário de Brasília:
//  - pessoas atendidas = conversas (uma por telefone e casa) em que o
//    atendente virtual respondeu no mês;
//  - atendimentos = pessoa × dia em que ele respondeu;
//  - com a equipe = pessoas que também receberam mensagem de gente da casa.

import { sql } from 'drizzle-orm';
import { db } from '@concilia/db';

export interface ResumoMesCasa {
  filialId: string;
  nome: string;
  /** pessoas que escreveram no mês */
  escreveram: number;
  /** pessoas que o atendente virtual respondeu */
  pessoas: number;
  /** pessoa × dia com resposta do atendente virtual */
  atendimentos: number;
  msgsVirtual: number;
  msgsCliente: number;
  msgsEquipe: number;
  /** pessoas que também falaram com a equipe */
  comEquipe: number;
  /** escreveram e ninguém respondeu no mês */
  semResposta: number;
}

/** `mes` = "2026-11". Devolve uma linha por casa que teve movimento. */
export async function resumoMesAtendimento(filialIds: string[], mes: string): Promise<ResumoMesCasa[]> {
  if (!filialIds.length || !/^\d{4}-\d{2}$/.test(mes)) return [];
  const ini = `${mes}-01`;
  const ids = sql.join(filialIds.map((id) => sql`${id}::uuid`), sql`, `);
  const linhas = (await db.execute(sql`
    WITH m AS (
      SELECT m.conversa_id, m.direcao, m.autor, c.filial_id,
             (m.criado_em AT TIME ZONE 'America/Sao_Paulo')::date AS d
        FROM atendimento_mensagem m
        JOIN atendimento_conversa c ON c.id = m.conversa_id
       WHERE c.filial_id IN (${ids})
         AND m.criado_em >= (${ini}::date)::timestamp AT TIME ZONE 'America/Sao_Paulo'
         AND m.criado_em <  ((${ini}::date + interval '1 month'))::timestamp AT TIME ZONE 'America/Sao_Paulo'
    ), p AS (
      SELECT filial_id, conversa_id,
             bool_or(direcao = 'entrada') AS escreveu,
             bool_or(autor = 'bot') AS virtual,
             bool_or(direcao = 'saida' AND autor <> 'bot') AS equipe,
             count(DISTINCT d) FILTER (WHERE autor = 'bot') AS dias_virtual,
             count(*) FILTER (WHERE autor = 'bot') AS n_virtual,
             count(*) FILTER (WHERE direcao = 'entrada') AS n_cliente,
             count(*) FILTER (WHERE direcao = 'saida' AND autor <> 'bot') AS n_equipe
        FROM m GROUP BY 1, 2
    )
    SELECT f.id AS filial_id, f.nome,
           count(*) FILTER (WHERE escreveu)::int AS escreveram,
           count(*) FILTER (WHERE virtual)::int AS pessoas,
           coalesce(sum(dias_virtual), 0)::int AS atendimentos,
           coalesce(sum(n_virtual), 0)::int AS msgs_virtual,
           coalesce(sum(n_cliente), 0)::int AS msgs_cliente,
           coalesce(sum(n_equipe), 0)::int AS msgs_equipe,
           count(*) FILTER (WHERE equipe)::int AS com_equipe,
           count(*) FILTER (WHERE escreveu AND NOT virtual AND NOT equipe)::int AS sem_resposta
      FROM p JOIN filial f ON f.id = p.filial_id
     GROUP BY f.id, f.nome
     ORDER BY f.nome
  `)) as unknown as Array<Record<string, string | number>>;
  return linhas.map((l) => ({
    filialId: String(l.filial_id),
    nome: String(l.nome),
    escreveram: Number(l.escreveram),
    pessoas: Number(l.pessoas),
    atendimentos: Number(l.atendimentos),
    msgsVirtual: Number(l.msgs_virtual),
    msgsCliente: Number(l.msgs_cliente),
    msgsEquipe: Number(l.msgs_equipe),
    comEquipe: Number(l.com_equipe),
    semResposta: Number(l.sem_resposta),
  }));
}
