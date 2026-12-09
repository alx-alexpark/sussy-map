// Admins set someone's role (PUT {role}) or forget them (DELETE).
import { api, json, fail, readJson, userList, db, pool } from '@/lib/server';
import { ADMIN_EMAILS, ROLES, YALE_EMAIL, type Role } from '@/lib/config';

type P = { email: string };
function target(me: { email: string; isAdmin: boolean }, raw: string): string | Response {
  if (!me.isAdmin) return fail(403, 'Admins only');
  let email;
  try { email = decodeURIComponent(raw).trim().toLowerCase(); }
  catch { return fail(400, 'Bad email'); }
  if (!YALE_EMAIL.test(email)) return fail(400, 'Use a full @yale.edu address');
  if (ADMIN_EMAILS.has(email)) return fail(400, 'Set in ADMIN_EMAILS on the server');
  if (email === me.email) return fail(400, "Can't change yourself");
  return email;
}

export const PUT = api<P>(async (req, { me, params }) => {
  const email = target(me, params.email);
  if (typeof email !== 'string') return email;
  const body = await readJson(req);
  if (!ROLES.includes(body.role as Role)) return fail(400, 'Role must be viewer, editor or admin');
  await db.setRole(pool, email, body.role, me.email);
  return json(200, { users: await userList() });
});

export const DELETE = api<P>(async (_req, { me, params }) => {
  const email = target(me, params.email);
  if (typeof email !== 'string') return email;
  await db.forgetUser(pool, email);
  return json(200, { users: await userList() });
});
