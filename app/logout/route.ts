// The [log out] button posts here.
import { auth } from '@/lib/auth';
import { ready } from '@/lib/server';

export async function POST(req: Request) {
  await ready();
  const headers = new Headers({ Location: '/login', 'Cache-Control': 'no-store' });
  try {
    const r = await auth.api.signOut({ headers: req.headers, returnHeaders: true });
    for (const c of r.headers.getSetCookie()) headers.append('Set-Cookie', c);
  } catch { /* not signed in: nothing to end */ }
  return new Response(null, { status: 302, headers });
}
