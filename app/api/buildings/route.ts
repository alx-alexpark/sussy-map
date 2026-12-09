// Every building, with its nickname and notes.
import { api, json, buildings, db, pool } from '@/lib/server';

export const GET = api(async () => {
  const edits = await db.allEdits(pool);
  return json(200, {
    buildings: (await buildings()).map(b => ({
      ...b,
      nickname: edits[b.id]?.nickname || '',
      notes: edits[b.id]?.notes || '',
      notesUpdatedAt: edits[b.id]?.notesUpdatedAt || '',
    })),
  });
});
