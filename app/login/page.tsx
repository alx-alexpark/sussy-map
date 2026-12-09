// Sign in: Yale CAS, through Google. That's the only way in.
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { currentUser } from '@/lib/server';
import Shake from './Shake';

export const metadata = { title: 'sign in' };

export default async function LoginPage() {
  if (await currentUser(await headers())) redirect('/');
  return (
    <main>
      <link rel="stylesheet" href="/login.css" precedence="default" />
      <a className="signin" href="/auth/google">[sign in with CAS]</a>
      <Shake />
    </main>
  );
}
