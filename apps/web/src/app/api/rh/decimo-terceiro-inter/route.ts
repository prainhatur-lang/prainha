// GET /api/rh/decimo-terceiro-inter?ano=AAAA&parcela=1|2&data=AAAA-MM-DD&conta=<conta do pagador>[&empresa=EB|PRAINHA]
// 13º no modelo "Folha de pagamento" do Inter, um lote por empresa que paga —
// igual ao arquivo do salário (/api/rh/folha-pagamento-inter). Entra quem tem
// conta a pagar do 13º em aberto e conta Inter no próprio CPF. Só leitura: não
// dá baixa nem lança (a baixa é depois que o lote sair do Inter).

import { NextResponse } from 'next/server';
import { gerarArquivoFolhaInter } from '@/lib/rh/arquivo-folha-inter-xlsx';
import { exigirPermApi } from '@/lib/exigir-perm';
import { filiaisDoUsuario } from '@/lib/filiais';
import { PAGADOR_FOLHA } from '@/lib/rh/arquivo-pagamento-folha';
import { linhasDecimoTerceiroInter } from '@/lib/rh/decimo-terceiro-arquivo-inter';
import { hojeBr } from '@/lib/datas';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: Request) {
  const auth = await exigirPermApi('folha_equipe.read');
  if (auth.error) return auth.error;
  const sp = new URL(req.url).searchParams;
  const ano = Number(sp.get('ano'));
  if (!Number.isInteger(ano) || ano < 2026 || ano > 2100) return NextResponse.json({ error: 'ano inválido' }, { status: 400 });
  const parcela = sp.get('parcela') === '2' ? 2 : 1;
  const hoje = hojeBr();
  const data = sp.get('data') || hoje;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return NextResponse.json({ error: 'data inválida (AAAA-MM-DD)' }, { status: 400 });
  if (data < hoje) return NextResponse.json({ error: 'O Inter não aceita data de débito antes de hoje.' }, { status: 400 });
  const contaPagador = (sp.get('conta') ?? '').trim();
  if (!contaPagador) {
    return NextResponse.json(
      { error: 'Preencha a conta corrente do Inter da empresa que paga (campo "Conta"). Sem ela o Inter recusa o arquivo.' },
      { status: 400 },
    );
  }
  const empresa = sp.get('empresa') === 'PRAINHA' ? 'PRAINHA' : 'EB';
  const pagador = PAGADOR_FOLHA[empresa];

  const filiais = await filiaisDoUsuario(auth.user.id);
  const { pagar } = await linhasDecimoTerceiroInter(
    ano,
    parcela,
    empresa,
    filiais.map((f) => f.id),
  );
  if (pagar.length === 0) {
    return NextResponse.json(
      { error: `Nenhum 13º em aberto da ${pagador.curto} com conta Inter (parcela ${parcela} de ${ano}).` },
      { status: 404 },
    );
  }
  const linhas = pagar.map((l) => ({ nome: l.nome.toUpperCase(), cpf: l.cpf, conta: l.conta!, valor: l.valor }));
  const total = Math.round(linhas.reduce((t, l) => t + l.valor, 0) * 100) / 100;
  const buf = gerarArquivoFolhaInter({ nome: pagador.nome, cnpj: pagador.cnpj, conta: contaPagador, total }, linhas, data);
  return new NextResponse(new Uint8Array(buf), {
    headers: {
      'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'content-disposition': `attachment; filename="13-inter${empresa === 'PRAINHA' ? '-prainha' : '-eb'}-${parcela}a-parcela-${ano}.xlsx"`,
      'cache-control': 'no-store',
    },
  });
}
