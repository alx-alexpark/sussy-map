// Security headers on every response. Only our own scripts run: each page gets
// a fresh nonce that Next puts on its scripts, and nothing inline or from
// elsewhere is allowed. Nicknames and notes are escaped anyway; this is the
// second line in case something slips through.
import { NextResponse, type NextRequest } from 'next/server';

const COMIC_MONO = 'https://cdn.jsdelivr.net/npm/comic-mono@0.0.1/';
const dev = process.env.NODE_ENV !== 'production';

export function proxy(req: NextRequest) {
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64');
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ''}`,
    // Leaflet positions the map with style attributes; Next adds none of its own in production.
    // (`next dev` injects styles inline, hence the exception there.)
    `style-src 'self' ${dev ? "'unsafe-inline'" : `'nonce-${nonce}'`} ${COMIC_MONO}`,
    `font-src ${COMIC_MONO}`,
    // Map tiles and Yale's building photos.
    "img-src 'self' data: https:",
    `connect-src 'self'${dev ? ' ws:' : ''}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');

  // Next reads the nonce from the request's CSP header and puts it on its scripts.
  const headers = new Headers(req.headers);
  headers.set('x-nonce', nonce);
  headers.set('content-security-policy', csp);
  const res = NextResponse.next({ request: { headers } });

  res.headers.set('Content-Security-Policy', csp);
  res.headers.set('X-Content-Type-Options', 'nosniff');
  res.headers.set('X-Frame-Options', 'DENY');
  // OpenStreetMap's tile servers want to see which site is asking.
  res.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  const publicUrl = process.env.PUBLIC_URL || process.env.BETTER_AUTH_URL || '';
  if (publicUrl.startsWith('https://')) res.headers.set('Strict-Transport-Security', 'max-age=31536000');
  return res;
}

export const config = {
  matcher: [{ source: '/((?!_next/static|_next/image).*)' }],
};
