import { api, readJson, db, pool, sendQueuedMail, groupAddEmail } from '@/lib/server';
import { groupsReply, emailList, checkAddLimit, myGroup } from '@/lib/groups';

export const POST = api<{ id: string }>(async (req, { me, params }) => {
  const g = await myGroup(me, params.id);
  const emails = emailList((await readJson(req)).emails);
  await checkAddLimit(me, emails.length);
  const added = await db.addMembers(pool, params.id, emails, me.email, () => groupAddEmail(me.email, g.name));
  sendQueuedMail();
  return groupsReply(me, 200, { added });
});
