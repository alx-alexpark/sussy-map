// PUT /api/buildings/<id>/nickname {nickname}
// PUT /api/buildings/<id>/notes {notes, baseUpdatedAt}   (editors and admins)
import { api, json, fail, readJson, buildingById, db, pool } from '@/lib/server';

export const PUT = api<{ id: string; kind: string }>(async (req, { me, params }) => {
  const { id, kind } = params;
  if (kind !== 'nickname' && kind !== 'notes') return fail(404, 'Not found');
  if (!await buildingById(id)) return fail(404, 'Unknown building');
  if (!me.canEdit) return fail(403, 'Viewers can only look. Ask an admin to make you an editor.');
  const body = await readJson(req);

  if (kind === 'nickname') {
    const nickname = String(body.nickname ?? '').trim().slice(0, 100);
    await db.setNickname(pool, id, nickname);
    return json(200, { nickname });
  }
  // Notes: one markdown document per building. If someone else saved since
  // this client loaded it, refuse and send theirs back instead of overwriting.
  const notes = String(body.notes ?? '').replace(/\s+$/, '').slice(0, 50000);
  const r = await db.saveNotes(pool, id, notes, String(body.baseUpdatedAt ?? ''));
  if (!r.ok) return json(409, { error: 'Someone else edited these notes', notes: r.notes, notesUpdatedAt: r.notesUpdatedAt });
  return json(200, { notes: r.notes, notesUpdatedAt: r.notesUpdatedAt });
});
