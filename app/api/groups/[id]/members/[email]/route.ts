import { api, db, pool } from '@/lib/server';
import { groupsReply, myGroup, fail } from '@/lib/groups';

// Leave (yourself), or remove someone (whoever made the group).
export const DELETE = api<{ id: string; email: string }>(async (_req, { me, params }) => {
  const g = await myGroup(me, params.id);
  let email;
  try { email = decodeURIComponent(params.email).trim().toLowerCase(); }
  catch { return fail(400, 'Bad email'); }
  if (email !== me.email && !g.creator) return fail(403, 'You can only remove yourself');
  await db.removeMember(pool, params.id, email);
  return groupsReply(me);
});
