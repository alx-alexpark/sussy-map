// Groups: anyone signed in (viewers too) can make one. Members add people, who
// are in right away (and get an email); anyone can leave; whoever made it can
// remove people, rename it and delete it.
//   GET    /api/groups                     groups I'm in
//   POST   /api/groups {name, members}     make one
//   PATCH  /api/groups/<id> {name}         rename (creator)
//   DELETE /api/groups/<id>                delete (creator)
//   POST   /api/groups/<id>/members {emails}
//   DELETE /api/groups/<id>/members/<email>   leave (yourself) or remove (creator)
import { HttpError, json, fail, db, pool, type Me } from './server';
import { MAX_ADDS_PER_DAY, YALE_EMAIL } from './config';

export const groupsReply = async (me: Me, status = 200, extra = {}) =>
  json(status, { groups: await db.groupsOf(pool, me.email), ...extra });

export const cleanName = (n: unknown) => String(n ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);

// Checks a list of addresses; returns them lowercased, or throws a 400.
export function emailList(list: unknown): string[] {
  if (!Array.isArray(list)) throw new HttpError(400, 'Give a list of emails');
  const emails = [...new Set(list.map(e => String(e).trim().toLowerCase()).filter(Boolean))];
  const bad = emails.filter(e => !YALE_EMAIL.test(e) || e.length > 254);
  if (bad.length) throw new HttpError(400, `Use full @yale.edu addresses: ${bad.join(', ')}`);
  if (emails.length > db.MAX_GROUP_MEMBERS) throw new HttpError(400, `Groups can have up to ${db.MAX_GROUP_MEMBERS} people`);
  return emails;
}

export async function checkAddLimit(me: Me, n: number) {
  if (n === 0) return;
  const today = await db.emailsQueuedSince(pool, me.email, 'group-add', new Date(Date.now() - 864e5));
  if (today + n > MAX_ADDS_PER_DAY) throw new HttpError(429, "That's a lot of people added today. Try tomorrow.");
}

// The group, if I'm in it. Groups you aren't in don't exist, as far as you can tell.
export async function myGroup(me: Me, id: string) {
  if (!/^\d+$/.test(id)) throw new HttpError(404, 'No such group');
  const g = await db.getGroup(pool, id);
  if (!g || !await db.isMember(pool, id, me.email)) throw new HttpError(404, 'No such group');
  return { ...g, creator: g.created_by === me.email } as { id: string; name: string; created_by: string; creator: boolean };
}

export { fail };
