// 1. Off to Google with hd=yale.edu, which hands Yale accounts straight to Yale CAS.
import * as google from '@/lib/google.js';
import { auth } from '@/lib/auth';
import { ready } from '@/lib/server';
import { newOidc } from '@/lib/oidc';
import { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_DOMAIN, GOOGLE_REDIRECT } from '@/lib/config';

export async function GET(req: Request) {
  const headers = new Headers({ 'Cache-Control': 'no-store' });

  if (GOOGLE_CLIENT_SECRET) {
    // Better Auth's usual flow: it makes the URL and its own state cookie, and
    // Google comes back to /api/auth/callback/google.
    await ready();
    const r = await auth.api.signInSocial({
      body: { provider: 'google', callbackURL: '/', errorCallbackURL: '/login?e=google' },
      headers: req.headers,
      returnHeaders: true,
    });
    for (const c of r.headers.getSetCookie()) headers.append('Set-Cookie', c);
    headers.set('Location', r.response.url!);
    return new Response(null, { status: 302, headers });
  }

  // No secret: the ID-token flow, finished by ./callback and ./finish.
  const { state, nonce, cookie } = newOidc();
  headers.set('Location', google.authUrl({ clientId: GOOGLE_CLIENT_ID, redirectUri: GOOGLE_REDIRECT, state, nonce, domain: GOOGLE_DOMAIN }));
  headers.set('Set-Cookie', cookie);
  return new Response(null, { status: 302, headers });
}
