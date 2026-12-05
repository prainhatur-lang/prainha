// Contrato de experiência: quando vence, pra decidir renovar ou não.
//
// Dono, 05/12/2026: "preciso que venha no relatório diário quem são as pessoas
// que estão vencendo o contrato de experiência. Quando houver contrato de
// experiência, você precisa saber a data que vence."
//
// De onde vem o prazo:
//  - contrato assinado pelo link de admissão (admissao_convite, modelo
//    'experiencia'): os dias do 1º período e da prorrogação que estão nele;
//  - sem contrato no sistema (admitido pelo contador): o padrão da E.B., 45 dias
//    prorrogáveis por mais 45 — a linha avisa que é o prazo padrão.
// Quem entra na conta: CLT mensal ativo. Intermitente NÃO tem experiência (CLT
// art. 443 §3º — ver "Normas trabalhistas"), nem quem entrou como intermitente e
// virou mensal depois (já era empregado), nem contrato por prazo indeterminado.
//
// O sistema não guarda se a prorrogação foi assinada: avisa as duas datas, cada
// uma na sua vez. Tudo aqui é LEITURA.

import { db } from '@concilia/db';
import { sql } from 'drizzle-orm';
import { historicoVinculo, regimeEm } from './historico-vinculo';

/** Quantos dias antes do vencimento o aviso começa a sair. */
export const EXPERIENCIA_AVISO_DIAS = 10;
/** Padrão da E.B. quando o contrato não está no sistema. */
export const EXPERIENCIA_DIAS_PADRAO = 45;
export const EXPERIENCIA_PRORROGACAO_PADRAO = 45;
/** Teto legal somando a prorrogação (CLT art. 445, parágrafo único). */
export const EXPERIENCIA_TETO_DIAS = 90;

export interface PrazosExperiencia {
  /** último dia do 1º período */
  fim1: string;
  /** último dia da prorrogação (null = contrato sem prorrogação) */
  fim2: string | null;
}

export interface ExperienciaVencendo {
  funcionarioId: string;
  nome: string;
  admissao: string;
  /** o prazo que vence agora (AAAA-MM-DD) */
  vence: string;
  /** dias até vencer (0 = hoje) */
  faltam: number;
  /** 'primeiro' = fim do 1º período (renovar ou não) · 'final' = fim da experiência (efetivar ou encerrar) */
  etapa: 'primeiro' | 'final';
  /** dias corridos do contrato até esse vencimento (45, 90…) */
  diasContrato: number;
  /** fim da prorrogação, quando o que vence é o 1º período e há prorrogação */
  prorrogaAte: string | null;
  /** true = prazo do contrato assinado no sistema; false = padrão 45 + 45, conferir no papel */
  doContrato: boolean;
}

function somarDias(ymd: string, n: number): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function diasEntre(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
}

/** Datas do contrato: o dia da admissão conta (45 dias a partir de 01/11 terminam em 15/12). */
export function prazosExperiencia(admissao: string, dias: number, prorrogacao: number): PrazosExperiencia {
  const d1 = Math.min(Math.max(1, Math.round(dias) || EXPERIENCIA_DIAS_PADRAO), EXPERIENCIA_TETO_DIAS);
  const d2 = Math.min(Math.max(0, Math.round(prorrogacao) || 0), EXPERIENCIA_TETO_DIAS - d1);
  const fim1 = somarDias(admissao, d1 - 1);
  return { fim1, fim2: d2 > 0 ? somarDias(fim1, d2) : null };
}

/** O próximo vencimento a partir de `hoje` (null = a experiência já acabou). */
export function proximoVencimento(
  admissao: string,
  p: PrazosExperiencia,
  hoje: string,
): Pick<ExperienciaVencendo, 'vence' | 'faltam' | 'etapa' | 'diasContrato' | 'prorrogaAte'> | null {
  if (hoje <= p.fim1) {
    return {
      vence: p.fim1,
      faltam: diasEntre(hoje, p.fim1),
      etapa: p.fim2 ? 'primeiro' : 'final',
      diasContrato: diasEntre(admissao, p.fim1) + 1,
      prorrogaAte: p.fim2,
    };
  }
  if (p.fim2 && hoje <= p.fim2) {
    return { vence: p.fim2, faltam: diasEntre(hoje, p.fim2), etapa: 'final', diasContrato: diasEntre(admissao, p.fim2) + 1, prorrogaAte: null };
  }
  return null;
}

/** Quem da casa tem prazo de experiência vencendo em até `EXPERIENCIA_AVISO_DIAS` dias. */
export async function experienciasVencendoDaCasa(filialId: string, hoje: string): Promise<ExperienciaVencendo[]> {
  const desde = somarDias(hoje, -(EXPERIENCIA_TETO_DIAS + 1));
  const res = (await db.execute(sql`
    SELECT f.id, f.nome, f.data_admissao::text AS admissao,
           (SELECT a.termos
              FROM admissao_convite a
             WHERE a.status = 'assinado'
               AND (a.funcionario_id = f.id OR (a.cpf = f.cpf AND a.filial_id = f.filial_id))
             ORDER BY a.assinado_em DESC NULLS LAST
             LIMIT 1) AS termos
      FROM funcionario f
     WHERE f.filial_id = ${filialId}
       AND f.ativo
       AND f.data_desligamento IS NULL
       AND f.regime_salarial = 'clt_mensal'
       AND f.data_admissao >= ${desde}::date
       AND f.data_admissao <= ${hoje}::date
  `)) as unknown;
  const rows = (Array.isArray(res) ? res : ((res as { rows?: unknown[] }).rows ?? [])) as Array<{
    id: string;
    nome: string;
    admissao: string;
    termos: { modelo?: string; expDias?: string | number; expProrrogacao?: string | number } | null;
  }>;
  if (!rows.length) return [];

  // Quem entrou como intermitente e virou mensal depois não está em experiência.
  const hist = await historicoVinculo(rows.map((r) => r.id), hoje).catch(() => new Map());

  const out: ExperienciaVencendo[] = [];
  for (const r of rows) {
    const modelo = r.termos?.modelo ?? null;
    if (modelo && modelo !== 'experiencia') continue; // contrato assinado é de prazo indeterminado ou intermitente
    const h = hist.get(r.id);
    if (h && regimeEm(h, r.admissao) === 'intermitente_hora') continue;
    const doContrato = modelo === 'experiencia';
    const prazos = doContrato
      ? prazosExperiencia(r.admissao, Number(r.termos?.expDias ?? EXPERIENCIA_DIAS_PADRAO), Number(r.termos?.expProrrogacao ?? 0))
      : prazosExperiencia(r.admissao, EXPERIENCIA_DIAS_PADRAO, EXPERIENCIA_PRORROGACAO_PADRAO);
    const prox = proximoVencimento(r.admissao, prazos, hoje);
    if (!prox || prox.faltam > EXPERIENCIA_AVISO_DIAS) continue;
    out.push({ funcionarioId: r.id, nome: r.nome, admissao: r.admissao, doContrato, ...prox });
  }
  return out.sort((a, b) => a.vence.localeCompare(b.vence) || a.nome.localeCompare(b.nome));
}
