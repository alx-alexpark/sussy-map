import { api, readJson, db, pool } from '@/lib/server';
import { groupsReply, cleanName, myGroup, fail } from '@/lib/groups';

type P = { id: string };

export const PATCH = api<P>(async (req, { me, params }) => {
  const g = await myGroup(me, params.id);
  if (!g.creator) return fail(403, 'Only whoever made the group can rename it');
  const name = cleanName((await readJson(req)).name);
  if (!name) return fail(400, 'Give the group a name');
  await db.renameGroup(pool, params.id, name);
  return groupsReply(me);
});

export const DELETE = api<P>(async (_req, { me, params }) => {
  const g = await myGroup(me, params.id);
  if (!g.creator) return fail(403, 'Only whoever made the group can delete it');
  await db.deleteGroup(pool, params.id);
  return groupsReply(me);
});
