/**
 * Endereço público pelo qual o pedido chegou (ex.: "https://app.prainhabar.com").
 *
 * Use isto no lugar de `origemDoPedido(request)` e como base de
 * `new URL('/caminho', ...)` em redirect ou link que sai do servidor.
 *
 * Por quê: na Vercel o `request.url` já vem com o domínio do cabeçalho Host.
 * Rodando o Next em servidor próprio (`next start` atrás de um proxy, como no
 * servidor da Oracle), o `request.url` vem com o endereço INTERNO
 * ("https://localhost:3000"): link de pagamento, de OP e redirect de login
 * sairiam apontando pra localhost. O cabeçalho Host traz o domínio real nos
 * dois ambientes, então o resultado é o mesmo na Vercel e fora dela.
 */
export function origemDoPedido(req: Request): string {
  const host = (req.headers.get('host') ?? '').trim();
  if (!host) return new URL(req.url).origin;
  // Domínio de verdade é sempre HTTPS (a Vercel e o Caddy só atendem assim).
  // O x-forwarded-proto só decide rodando local (next dev atrás de túnel).
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  const xfp = req.headers.get('x-forwarded-proto') ?? '';
  const proto = !local || xfp.includes('https') ? 'https' : 'http';
  return `${proto}://${host}`;
}
