// 3. Check the ID token against this browser's state and nonce, then have
// Better Auth sign in with it (lib/auth.ts checks the token again, fully).
import { auth } from '@/lib/auth';
import { ready, readText } from '@/lib/server';
import { readOidc, oidcCookie, safeEqual } from '@/lib/oidc';
import { barePage, escapeHtml } from '@/lib/bare-page';

const redirect = (location: string, cookies: string[]) => {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' });
  for (const c of cookies) headers.append('Set-Cookie', c);
  return new Response(null, { status: 302, headers });
};

export async function POST(req: Request) {
  await ready();
  const form = new URLSearchParams(await readText(req, 16 * 1024));
  const expected = readOidc(req.headers.get('cookie'));
  const clear = oidcCookie('', 0);
  if (form.get('error')) return barePage(400, `<p>${escapeHtml(form.get('error'))}</p><p><a href="/login">[back]</a></p>`);
  if (!expected || !safeEqual(form.get('state') || '', expected.state)) return redirect('/login?e=expired', [clear]);

  try {
    const { headers } = await auth.api.signInSocial({
      body: { provider: 'google', idToken: { token: form.get('id_token') || '', nonce: expected.nonce }, callbackURL: '/' },
      headers: req.headers,
      returnHeaders: true,
    });
    return redirect('/', [clear, ...headers.getSetCookie()]);
  } catch (e) {
    console.warn('Yale sign-in refused:', (e as Error).message);
    return redirect('/login?e=google', [clear]);
  }
}
