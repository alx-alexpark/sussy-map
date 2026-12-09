import { api, readJson, db, pool, sendQueuedMail, groupAddEmail } from '@/lib/server';
import { groupsReply, cleanName, emailList, checkAddLimit, fail } from '@/lib/groups';

export const GET = api(async (_req, { me }) => groupsReply(me));

export const POST = api(async (req, { me }) => {
  const body = await readJson(req);
  const name = cleanName(body.name);
  if (!name) return fail(400, 'Give the group a name');
  const others = emailList(body.members ?? []).filter(e => e !== me.email);
  await checkAddLimit(me, others.length);
  const id = await db.createGroup(pool, me.email, name);
  const added = await db.addMembers(pool, id, others, me.email, () => groupAddEmail(me.email, name));
  sendQueuedMail();
  return groupsReply(me, 201, { id, added });
});
