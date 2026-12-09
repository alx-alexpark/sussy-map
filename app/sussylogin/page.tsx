// The back door: a passphrase (SUSSY_PASSPHRASE) for an anonymous, view-only
// look at the map. No link to it anywhere; without the setting it's a 404.
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { currentUser } from '@/lib/server';
import { SUSSY_PASSPHRASE } from '@/lib/config';
import Shake from '../login/Shake';

export const metadata = { title: 'ඞ', robots: { index: false, follow: false } };

export default async function SussyLogin() {
  if (!SUSSY_PASSPHRASE) notFound();
  if (await currentUser(await headers())) redirect('/');
  return (
    <main>
      <link rel="stylesheet" href="/login.css" precedence="default" />
      <form method="post" action="/sussylogin/enter" className="sussy">
        <label className="signin">&gt; <input name="passphrase" type="password" autoComplete="off"
          aria-label="passphrase" autoFocus required /></label>
      </form>
      <Shake />
    </main>
  );
}
