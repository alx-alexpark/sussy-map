// The /sussylogin form posts here. Right passphrase: an anonymous Better Auth
// session (lib/auth.ts), which the API treats as view-only (lib/server.ts).
import { notFound } from 'next/navigation';
import { auth } from '@/lib/auth';
import { ready, readText } from '@/lib/server';
import { checkPassphrase } from '@/lib/sussy';
import { SUSSY_PASSPHRASE } from '@/lib/config';

const redirect = (location: string, cookies: string[] = []) => {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' });
  for (const c of cookies) headers.append('Set-Cookie', c);
  return new Response(null, { status: 303, headers });
};

export async function POST(req: Request) {
  if (!SUSSY_PASSPHRASE) notFound();
  await ready();
  const given = new URLSearchParams(await readText(req, 4096)).get('passphrase') || '';
  const result = await checkPassphrase(given);
  if (result !== 'ok') return redirect(`/sussylogin?e=${result}`);
  try {
    const { headers } = await auth.api.signInAnonymous({ headers: req.headers, returnHeaders: true });
    return redirect('/', headers.getSetCookie());
  } catch {
    return redirect('/'); // already signed in anonymously
  }
}
