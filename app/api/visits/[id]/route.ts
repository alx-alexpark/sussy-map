import { api, json, fail, db, pool } from '@/lib/server';

// Cancel one of your own plans (no email is sent).
export const DELETE = api<{ id: string }>(async (_req, { me, params }) => {
  if (!/^\d+$/.test(params.id) || !await db.deleteVisit(pool, me.email, params.id)) return fail(404, 'No such plan of yours');
  return json(200, { ok: true });
});
