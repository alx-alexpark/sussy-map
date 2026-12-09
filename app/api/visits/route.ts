// Plans: "I'll be at <building> from <start> to <end>". Seen by you and
// everyone in the groups you pick; each of them gets an email.
import { api, json, fail, readJson, buildingById, visitEmail, db, pool, sendQueuedMail } from '@/lib/server';
import { MAX_VISITS_PER_DAY } from '@/lib/config';

export const GET = api(async (_req, { me }) => json(200, { visits: await db.visitsFor(pool, me.email) }));

export const POST = api(async (req, { me }) => {
  const body = await readJson(req);
  const b = await buildingById(body.buildingId);
  if (!b) return fail(400, 'Unknown building');
  const start = new Date(body.start as string), end = new Date(body.end as string);
  if (isNaN(+start) || isNaN(+end)) return fail(400, 'Give a start and end time');
  if (end <= start) return fail(400, 'The end has to be after the start');
  if (+end - +start > 24 * 3600e3) return fail(400, 'Keep it under 24 hours');
  if (+end <= Date.now()) return fail(400, 'That time has already passed');
  if (+start - Date.now() > 90 * 864e5) return fail(400, 'Only up to 90 days ahead');
  const note = String(body.note ?? '').replace(/\s+/g, ' ').trim().slice(0, 280);
  if (!Array.isArray(body.groupIds)) return fail(400, 'groupIds must be a list');
  const groupIds = [...new Set(body.groupIds.map(String))];
  const mine = new Set((await db.groupsOf(pool, me.email)).map((g: { id: string }) => g.id));
  if (groupIds.some(g => !mine.has(g))) return fail(400, "You can only share with groups you're in");
  if (await db.visitsCreatedSince(pool, me.email, new Date(Date.now() - 864e5)) >= MAX_VISITS_PER_DAY) {
    return fail(429, "That's a lot of plans for one day. Try tomorrow.");
  }
  const nickname = (await db.allEdits(pool))[b.id]?.nickname;
  const place = nickname ? `${nickname} (${b.name})` : b.name;
  const r = await db.addVisit(pool, {
    owner: me.email, buildingId: String(b.id), start, end, note, groupIds,
    email: visitEmail(me.email, place, b, start, end, note),
  });
  sendQueuedMail();
  return json(201, r);
});
