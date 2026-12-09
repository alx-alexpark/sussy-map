// Better Auth's own endpoints: email and password sign-in and sign-up, email
// verification, password resets, sessions. See lib/auth.ts.
import { toNextJsHandler } from 'better-auth/next-js';
import { auth } from '@/lib/auth';
import { ready } from '@/lib/server';

const handler = toNextJsHandler(async (req: Request) => { await ready(); return auth.handler(req); });
export const { GET, POST } = handler;
