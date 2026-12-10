import { type NextRequest, NextResponse } from 'next/server';
import { createServerClient, type CookieOptions } from '@supabase/ssr';

// Subdomínio amigável da reserva do cliente. reservas.prainhabar.com (root)
// serve a reserva pública do Prainha Bar com URL limpa (sem token na barra).
// O token é o avaliacaoToken da filial Prainha Bar (público, vai na URL mesmo).
const RESERVAS_HOST = 'reservas.prainhabar.com';
const RESERVAS_TOKEN_PRAINHA_BAR =
  '023c8170d59b84fff285540e88584fbf5d00db5606fd1e65deda36fb1df54ac6';

// Subdomínio amigável do delivery. delivery.prainhabar.com (root) abre o
// cardápio público (/delivery). Requer o CNAME no DNS + domínio na Vercel.
const DELIVERY_HOST = 'delivery.prainhabar.com';

// Domínio próprio da Tabuará. tabuara.com.br serve a casa inteira sem sair do
// domínio: a landing (/tabuara), a reserva e o delivery. Antes a reserva
// apontava pra app.prainhabar.com — o cliente saía do site da Tabuará no meio
// do caminho e parecia que tinha caído em outro lugar.
const TABUARA_HOSTS = new Set(['tabuara.com.br', 'www.tabuara.com.br']);
// avaliacaoToken da filial Tabuará (público, vai na URL mesmo).
const TABUARA_RESERVA_TOKEN =
  '6dd10ed01259fc44d1e0c67d1d29bf986ccb22e8a527d0419cc6a4c35a6e534e';
const TABUARA_REWRITES: Record<string, string> = {
  '/': '/tabuara',
  '/reserva': `/reservar/${TABUARA_RESERVA_TOKEN}`,
  '/delivery': '/delivery/tabuara',
  // benefício da 81ª SOEA na Tabuará (até 18/10/2026) — destino do QR do card
  '/soea': '/tabuara/soea',
  // vale-presente comprado no site (só o caminho exato; /presente/<token> segue igual)
  '/presente': '/presentear/tabuara',
};
// Domínio próprio da Prainha Mar e Grill (filial 03): landing + reserva, no
// mesmo esquema da Tabuará.
const PRAINHAMAR_HOSTS = new Set(['prainhamar.com.br', 'www.prainhamar.com.br']);
// avaliacaoToken da filial Prainha Mar (público, vai na URL mesmo).
const PRAINHAMAR_RESERVA_TOKEN =
  'f631c264ae946fc54b3f52c0cb63fc2f0b8f2d94b92c02fc7c6162fa5a8900d3';
const PRAINHAMAR_REWRITES: Record<string, string> = {
  '/': '/prainhamar',
  '/reserva': `/reservar/${PRAINHAMAR_RESERVA_TOKEN}`,
  // delivery próprio da casa sem sair do domínio (igual à Tabuará)
  '/delivery': '/delivery/prainhamar',
  '/presente': '/presentear/mar',
};

// Subdomínio da 81ª SOEA (13 a 18/10/2026): soea.prainhabar.com (root) abre o
// cadastro do benefício dos participantes (/soea). É o destino do QR Code do
// card. Requer o CNAME no DNS + domínio na Vercel.
const SOEA_HOST = 'soea.prainhabar.com';
// Idem pro 27º Jipe Show de Sergipe (até 12/10/2026): jipeshow.prainhabar.com → /jipeshow.
const JIPESHOW_HOST = 'jipeshow.prainhabar.com';

// Domínio do Concilia como produto (SaaS): conciliabr.app (root) abre o site de
// venda (/conheca). Os outros caminhos seguem o app normal.
const CONCILIA_HOSTS = new Set(['conciliabr.app', 'www.conciliabr.app']);

export async function proxy(request: NextRequest) {
  const hostname = (request.headers.get('host') ?? '').split(':')[0];
  // Instância dos clientes do SaaS (CONCILIA_INSTANCIA=clientes): o vercel.json
  // é o mesmo do Prainha, então os crons chegariam aqui também. Não rodam.
  if (process.env.CONCILIA_INSTANCIA === 'clientes' && request.nextUrl.pathname.startsWith('/api/cron/')) {
    return NextResponse.json({ ok: true, pulado: 'instancia-clientes' });
  }
  // www → domínio sem www (dono 22/11/2026: "voltei pra colocar o guaraná e
  // a coca e ele cancelou todo o meu pedido"). A sacola do delivery fica no
  // navegador, e www.prainhamar.com.br e prainhamar.com.br são "sites"
  // diferentes pra ele: quem montou a sacola num e voltou pelo outro achava a
  // sacola vazia. Mesmas páginas, um endereço só.
  if (hostname === 'www.prainhamar.com.br' || hostname === 'www.tabuara.com.br') {
    const url = request.nextUrl.clone();
    url.hostname = hostname.slice(4);
    url.port = '';
    // em servidor próprio (Oracle) o nextUrl vem como http interno; na Vercel já é https
    url.protocol = 'https';
    return NextResponse.redirect(url, 308);
  }
  if (CONCILIA_HOSTS.has(hostname) && request.nextUrl.pathname === '/') {
    const url = request.nextUrl.clone();
    url.pathname = '/conheca';
    return NextResponse.rewrite(url);
  }
  if (hostname === SOEA_HOST && request.nextUrl.pathname === '/') {
    const url = request.nextUrl.clone();
    url.pathname = '/soea';
    return NextResponse.rewrite(url);
  }
  if (hostname === JIPESHOW_HOST && request.nextUrl.pathname === '/') {
    const url = request.nextUrl.clone();
    url.pathname = '/jipeshow';
    return NextResponse.rewrite(url);
  }
  if (hostname === RESERVAS_HOST && request.nextUrl.pathname === '/') {
    const url = request.nextUrl.clone();
    url.pathname = `/reservar/${RESERVAS_TOKEN_PRAINHA_BAR}`;
    return NextResponse.rewrite(url);
  }
  if (hostname === DELIVERY_HOST && request.nextUrl.pathname === '/') {
    const url = request.nextUrl.clone();
    url.pathname = '/delivery';
    return NextResponse.rewrite(url);
  }
  if (TABUARA_HOSTS.has(hostname)) {
    const destino = TABUARA_REWRITES[request.nextUrl.pathname];
    if (destino) {
      const url = request.nextUrl.clone();
      url.pathname = destino;
      return NextResponse.rewrite(url);
    }
  }
  if (PRAINHAMAR_HOSTS.has(hostname)) {
    // QR do cardápio impresso da casa aponta pra /cardapio: cai direto na seção.
    if (request.nextUrl.pathname === '/cardapio') {
      const url = request.nextUrl.clone();
      url.pathname = '/';
      url.hash = 'cardapio';
      return NextResponse.redirect(url);
    }
    const destino = PRAINHAMAR_REWRITES[request.nextUrl.pathname];
    if (destino) {
      const url = request.nextUrl.clone();
      url.pathname = destino;
      return NextResponse.rewrite(url);
    }
  }

  let response = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll: (
          cookiesToSet: { name: string; value: string; options?: CookieOptions }[],
        ) => {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            response.cookies.set(name, value, options),
          );
        },
      },
    },
  );

  // Atualiza sessao automaticamente
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const path = request.nextUrl.pathname;

  // Usuário SÓ LEITURA (dono 09/11/2026: contador vê o RH todo e não altera
  // nada). A marca fica em app_metadata.somente_leitura, que só o service role
  // grava (user_metadata o próprio usuário edita). Barra toda gravação: API,
  // server action e POST de página. Fica liberado o seletor de casa (cookie).
  // A troca de senha vai direto pro Supabase e não passa por aqui.
  if (
    user?.app_metadata?.somente_leitura === true &&
    !['GET', 'HEAD', 'OPTIONS'].includes(request.method) &&
    path !== '/api/filial-ativa' &&
    // Guias de imposto pelo link do contador (INSS, FGTS, DARF…): a rota vale
    // pelo token assinado do link (?t=), sem login — o contador logado no RH
    // com o usuário de consulta tomava 403 ao subir a guia (dono 19/11/2026).
    !path.startsWith('/api/contador/impostos/') &&
    // Salário e função pela ficha (dono 04/12/2026: o RH do contador acessa o
    // funcionário, confere a documentação e altera salário e função). Só o
    // PATCH do cadastro passa; a rota aceita desse login apenas esses campos
    // e exige a permissão funcionario.salario_funcao.
    !(request.method === 'PATCH' && /^\/api\/rh\/funcionario\/[0-9a-f-]{36}$/i.test(path)) &&
    // Empréstimo consignado pela ficha (dono 04/12/2026: "ele precisa incluir" —
    // é o contador que recebe a lista do Emprega Brasil). A rota exige a
    // permissão funcionario.consignado e só lança/encerra contrato.
    !(request.method === 'POST' && path === '/api/rh/consignado')
  ) {
    return NextResponse.json(
      { error: 'Usuário só de consulta: não pode alterar informações.' },
      { status: 403 },
    );
  }
  const isAuthRoute = path.startsWith('/login') || path.startsWith('/auth') || path.startsWith('/signup');
  // APIs tem auth propria (Bearer token, etc) - middleware nao deve interceptar
  const isApiRoute = path.startsWith('/api/');
  // /op/[token] e /cozinheiro/[token] sao acessos publicos via link com
  // token (sem login). Cozinheiro nao tem conta no sistema.
  const isOpPublica = path.startsWith('/op/');
  const isCozinheiroPublico = path.startsWith('/cozinheiro/');
  // /nota-boleto/[token] eh pagina mobile pra enviar foto do boleto da NFe
  // (compartilhada via WhatsApp/SMS, sem login).
  const isNotaBoletoPublico = path.startsWith('/nota-boleto/');
  // /nota-chave eh a camera do celular que le a chave de acesso do DANFE
  // (QR da Entrada de notas; sem login — o link eh assinado com HMAC e
  // vence em 24 h). /zxing/ eh o leitor de codigo de barras do iPhone (.wasm)
  // que essa pagina carrega.
  const isNotaChavePublico = path === '/nota-chave' || path.startsWith('/zxing/');
  // /atestado-celular: foto do atestado pelo celular (link assinado, sem login)
  const isAtestadoCelularPublico = path === '/atestado-celular';
  // /contador/impostos: o contador sobe as guias de imposto (link assinado, sem login)
  const isContadorImpostosPublico = path === '/contador/impostos';
  // /pedido-celular: foto do pedido sem nota pelo celular (QR da Entrada de notas; link assinado, sem login)
  const isPedidoCelularPublico = path === '/pedido-celular';
  // /agente-release/* sao bundles do agente local baixados pelo PowerShell
  // direto do PC da filial (.ps1 atualizador) — sem sessao do navegador.
  const isAgenteRelease = path.startsWith('/agente-release/');
  // /avaliar/[token] eh a pagina publica de avaliacao do cliente (QR na mesa).
  // O token na URL identifica a filial; sem login.
  const isAvaliarPublico = path.startsWith('/avaliar/');
  // /reservar/[token] eh a pagina publica de reserva do cliente (sem login).
  const isReservarPublico = path.startsWith('/reservar/');
  // /cotacao/preencher/[token] eh a pagina publica do FORNECEDOR responder a
  // cotacao (link enviado no WhatsApp; token = autenticacao, sem login).
  const isCotacaoPublica = path.startsWith('/cotacao/preencher/');
  // /pagar-mesa eh o cliente pagando a conta da mesa no cartao, vindo do QR.
  // Sem login: quem autoriza eh a assinatura HMAC nos parametros (a propria
  // pagina recusa link adulterado ou vencido). Existe porque o servidor da
  // loja roda em HTTP e nao pode capturar cartao.
  const isPagarMesaPublico = path === '/pagar-mesa';
  // /orcamento/[token] (singular; o painel interno eh /orcamentos) eh a
  // pagina publica do orcamento de evento: cliente aceita o contrato e paga
  // a entrada via Pix. Token na URL identifica o orcamento; sem login.
  const isOrcamentoPublico = path.startsWith('/orcamento/');
  // Link de pagamento avulso por cartão: o cliente abre /cobranca/<token> sem login.
  const isCobrancaPublica = path.startsWith('/cobranca/');
  // /delivery é o cardápio/checkout público de pedidos online (sem login).
  // O painel interno é /delivery-admin (protegido, fora desta lista).
  const isDeliveryPublico = path === '/delivery' || path.startsWith('/delivery/');
  // /trabalhe é o cadastro público do banco de talentos (link mandado pela
  // Nina no WhatsApp; sem login). O painel interno é /talentos (protegido).
  const isTrabalhePublico = path === '/trabalhe';
  // /tabuara é a página pública de apresentação da filial Tabuará (sem login).
  const isTabuaraPublico = path === '/tabuara' || path.startsWith('/tabuara/');
  const isPrainhaMarPublico = path === '/prainhamar' || path.startsWith('/prainhamar/');
  // /canal/[token] (ouvidoria) e /clima/[token] (eNPS) são páginas públicas
  // anônimas — sem login (o token identifica a filial). NUNCA compartilham
  // token com /avaliar/ (aquele está em QR de mesa, visível a qualquer
  // cliente; estes são só pra funcionário).
  const isCanalPublico = path.startsWith('/canal/');
  const isClimaPublico = path.startsWith('/clima/');
  // /cartao/[token] é o cartão fidelidade do cliente (link mandado no zap;
  // o token é a senha do cartão, sem login). O painel é /fidelidade.
  const isCartaoPublico = path.startsWith('/cartao/') || path === '/cartao-prainha';
  // /presente/[token] é o vale-presente (jantar de presente) — Pix e, pago,
  // o voucher QUITADO que o casal mostra na casa. Token na URL; sem login.
  // /presentear/[casa] é a vitrine do site (escolhe o valor e gera o vale).
  const isPresentePublico = path.startsWith('/presente/') || path.startsWith('/presentear/');
  const isPublicRoute =
    path === '/' ||
    isPresentePublico ||
    isAuthRoute ||
    isApiRoute ||
    isOpPublica ||
    isCozinheiroPublico ||
    isNotaBoletoPublico ||
    isNotaChavePublico ||
    isAtestadoCelularPublico ||
    isContadorImpostosPublico ||
    isPedidoCelularPublico ||
    isAgenteRelease ||
    isAvaliarPublico ||
    isReservarPublico ||
    isCotacaoPublica ||
    isPagarMesaPublico ||
    isOrcamentoPublico ||
    isCobrancaPublica ||
    isDeliveryPublico ||
    isTrabalhePublico ||
    isTabuaraPublico ||
    isPrainhaMarPublico ||
    isCanalPublico ||
    isClimaPublico ||
    isCartaoPublico ||
    // /soea é o cadastro público do benefício da 81ª SOEA (soea.prainhabar.com).
    path === '/soea' ||
    // /conheca: site de venda do Concilia (SaaS) — formulário grava em /api/conheca.
    path === '/conheca' ||
    path === '/jipeshow' ||
    // Termos e Privacidade públicos (exigidos pelo cadastro do app no TikTok)
    // + arquivo de verificação de URL do TikTok (tiktokXXXX.txt na raiz).
    // /marcas: logos das 3 casas pra baixar (quem tem o link). Arquivos em public/marcas.
    path === '/marcas' ||
    path.startsWith('/marcas/') ||
    path === '/termos' ||
    path === '/privacidade' ||
    // Política do app da maquininha (Concilia Garçom), pedida pela loja da Cielo.
    path === '/privacidade/maquininha' ||
    // Termos de uso do mesmo app, pedidos pela loja pública da Cielo.
    path === '/termos/maquininha' ||
    /^\/tiktok[A-Za-z0-9_-]*\.txt$/.test(path) ||
    // /convite/[token] é o link do botão do convite de campanha (zap): registra
    // o toque e redireciona pro site da casa. O painel é /campanha (protegido).
    path.startsWith('/convite/') ||
    // recibo avulso enviado pelo celular (link assinado, sem login)
    path.startsWith('/recibo/') ||
    // comprovante de pagamento mandado pro contador por e-mail (link assinado)
    path.startsWith('/comprovante-pagamento/') ||
    // contracheque do mês pelo WhatsApp (token na URL, sem login; 09/12/2026)
    path.startsWith('/contracheque/');

  if (!user && !isPublicRoute) {
    const url = request.nextUrl.clone();
    url.pathname = '/login';
    url.searchParams.set('redirect', path);
    return NextResponse.redirect(url);
  }

  // Senha provisória (criada/resetada pelo admin): só sai de /minha-conta
  // depois de trocar. A flag some no updateUser da própria tela.
  if (user?.user_metadata?.trocar_senha && !isPublicRoute && path !== '/minha-conta') {
    const url = request.nextUrl.clone();
    url.pathname = '/minha-conta';
    url.search = '';
    url.searchParams.set('primeiro', '1');
    return NextResponse.redirect(url);
  }

  if (user && isAuthRoute) {
    // Já logado: respeita o ?redirect= (link que passou pelo /login) em vez
    // de sempre largar no dashboard. Só caminho interno ("/x", nunca "//host").
    const destino = request.nextUrl.searchParams.get('redirect');
    const url = request.nextUrl.clone();
    url.search = '';
    url.pathname = destino && destino.startsWith('/') && !destino.startsWith('//') ? destino : '/dashboard';
    return NextResponse.redirect(url);
  }

  return response;
}

export const config = {
  matcher: [
    /*
     * Roda em todas as rotas, exceto:
     * - _next/static, _next/image
     * - arquivos estaticos (svg, png, etc)
     */
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
