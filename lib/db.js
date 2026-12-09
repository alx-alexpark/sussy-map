// Postgres: everything people make (nicknames, notes, roles, groups, visits,
// queued email). Building data stays in DATA_DIR/buildings.json: it's a copy of
// Yale's map, re-downloadable at any time.
//
// Connection: DATABASE_URL, or the usual PGHOST/PGDATABASE/PGUSER/... variables
// (the NixOS module uses PGHOST=/run/postgresql with peer auth, no password).
import fs from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';

// Schema changes go at the end of this list, never edited in place: each runs
// once, in order, and the number of the last one is kept in schema_version.
const MIGRATIONS = [
  `CREATE TABLE users (
     email        text PRIMARY KEY,
     role         text NOT NULL DEFAULT 'viewer' CHECK (role IN ('viewer', 'editor', 'admin')),
     added_by     text NOT NULL DEFAULT '',
     added_at     timestamptz NOT NULL DEFAULT now(),
     last_sign_in timestamptz
   );
   CREATE TABLE edits (
     building_id      text PRIMARY KEY,
     nickname         text NOT NULL DEFAULT '',
     notes            text NOT NULL DEFAULT '',
     notes_updated_at text NOT NULL DEFAULT ''   -- ISO time; the notes' version for edit conflicts
   );
   -- Groups of people to share plans with. Anyone can make one; members
   -- are added right away and can leave whenever.
   CREATE TABLE groups (
     id         bigserial PRIMARY KEY,
     name       text NOT NULL,
     created_by text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now()
   );
   CREATE TABLE group_members (
     group_id bigint NOT NULL REFERENCES groups ON DELETE CASCADE,
     email    text NOT NULL,
     added_by text NOT NULL,
     added_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (group_id, email)
   );
   CREATE INDEX group_members_email ON group_members (email);
   -- "I'll be at <building> from <start> to <end>", shown to whoever is in visit_groups' groups.
   CREATE TABLE visits (
     id          bigserial PRIMARY KEY,
     owner       text NOT NULL,
     building_id text NOT NULL,
     starts_at   timestamptz NOT NULL,
     ends_at     timestamptz NOT NULL CHECK (ends_at > starts_at),
     note        text NOT NULL DEFAULT '',
     created_at  timestamptz NOT NULL DEFAULT now()
   );
   CREATE INDEX visits_owner ON visits (owner, ends_at);
   CREATE TABLE visit_groups (
     visit_id bigint NOT NULL REFERENCES visits ON DELETE CASCADE,
     group_id bigint NOT NULL REFERENCES groups ON DELETE CASCADE,
     PRIMARY KEY (visit_id, group_id)
   );
   CREATE INDEX visit_groups_group ON visit_groups (group_id);
   -- Email waiting to go out. The server has no network under NixOS, so a
   -- separate sender (scripts/send-mail.mjs, or the server itself when it can
   -- reach SMTP) works through this.
   CREATE TABLE outbox (
     id         bigserial PRIMARY KEY,
     to_email   text NOT NULL,
     subject    text NOT NULL,
     body       text NOT NULL,
     kind       text NOT NULL,          -- 'visit' | 'group-add', for rate limits
     sender     text NOT NULL,          -- who caused it
     created_at timestamptz NOT NULL DEFAULT now(),
     next_try   timestamptz NOT NULL DEFAULT now(),
     attempts   int NOT NULL DEFAULT 0,
     last_error text,
     sent_at    timestamptz
   );
   CREATE INDEX outbox_due ON outbox (next_try) WHERE sent_at IS NULL;
   CREATE INDEX outbox_sender ON outbox (sender, created_at);`,
];

export function connect(connectionString = process.env.DATABASE_URL) {
  const pool = new pg.Pool(connectionString ? { connectionString } : {});
  pool.on('error', e => console.error('postgres:', e.message));
  return pool;
}

export async function migrate(pool) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    // Only one server migrates at a time.
    await c.query('SELECT pg_advisory_xact_lock(7171717)');
    await c.query('CREATE TABLE IF NOT EXISTS schema_version (version int NOT NULL)');
    const { rows } = await c.query('SELECT version FROM schema_version');
    let version = rows[0]?.version ?? 0;
    if (!rows.length) await c.query('INSERT INTO schema_version VALUES (0)');
    for (; version < MIGRATIONS.length; version++) await c.query(MIGRATIONS[version]);
    await c.query('UPDATE schema_version SET version = $1', [version]);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK'); throw e; }
  finally { c.release(); }
}

// Brings in data/edits.json and data/users.json from before Postgres, once:
// only into empty tables, and the files are renamed *.imported afterwards.
export async function importJsonFiles(pool, dataDir) {
  const read = async f => {
    try { return JSON.parse(await fs.readFile(path.join(dataDir, f), 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  };
  const done = f => fs.rename(path.join(dataDir, f), path.join(dataDir, f + '.imported'));
  const empty = async t => (await pool.query(`SELECT NOT EXISTS (SELECT 1 FROM ${t}) AS e`)).rows[0].e;

  const edits = await read('edits.json');
  if (edits && await empty('edits')) {
    for (const [id, e] of Object.entries(edits)) {
      await pool.query('INSERT INTO edits VALUES ($1, $2, $3, $4)', [
        id, String(e.nickname || ''), typeof e.notes === 'string' ? e.notes : '',
        typeof e.notes === 'string' ? String(e.notesUpdatedAt || '') : '',
      ]);
    }
    await done('edits.json');
    console.log(`Imported ${Object.keys(edits).length} buildings' edits from edits.json.`);
  }
  const users = await read('users.json');
  if (users && await empty('users')) {
    for (const [email, u] of Object.entries(users)) {
      const role = ['viewer', 'editor', 'admin'].includes(u.role) ? u.role : u.admin ? 'admin' : 'editor';
      await pool.query('INSERT INTO users VALUES ($1, $2, $3, coalesce($4::timestamptz, now()), $5)', [
        email, role, u.addedBy || '', u.addedAt || null, u.lastSignIn || null,
      ]);
    }
    await done('users.json');
    console.log(`Imported ${Object.keys(users).length} people from users.json.`);
  }
}

const iso = d => d ? new Date(d).toISOString() : '';

// ---------- people ----------
export async function getUser(pool, email) {
  return (await pool.query('SELECT * FROM users WHERE email = $1', [email])).rows[0] || null;
}
export async function recordSignIn(pool, email) {
  await pool.query(`INSERT INTO users (email, added_by, last_sign_in) VALUES ($1, 'signed in', now())
    ON CONFLICT (email) DO UPDATE SET last_sign_in = now()`, [email]);
}
export async function allUsers(pool) {
  return (await pool.query('SELECT * FROM users ORDER BY email')).rows.map(u => ({
    email: u.email, role: u.role, addedBy: u.added_by, addedAt: iso(u.added_at), lastSignIn: iso(u.last_sign_in),
  }));
}
export async function setRole(pool, email, role, by) {
  await pool.query(`INSERT INTO users (email, role, added_by) VALUES ($1, $2, $3)
    ON CONFLICT (email) DO UPDATE SET role = $2`, [email, role, by]);
}
export async function forgetUser(pool, email) {
  await pool.query('DELETE FROM users WHERE email = $1', [email]);
}

// ---------- nicknames and notes ----------
/** @returns {Promise<Record<string, { nickname: string, notes: string, notesUpdatedAt: string }>>} */
export async function allEdits(pool) {
  const out = {};
  for (const r of (await pool.query('SELECT * FROM edits')).rows) {
    out[r.building_id] = { nickname: r.nickname, notes: r.notes, notesUpdatedAt: r.notes_updated_at };
  }
  return out;
}
export async function setNickname(pool, id, nickname) {
  await pool.query(`INSERT INTO edits (building_id, nickname) VALUES ($1, $2)
    ON CONFLICT (building_id) DO UPDATE SET nickname = $2`, [id, nickname]);
}
// Saves only if nobody else has since `base` (the version the client loaded).
// Returns { ok: true, notes, notesUpdatedAt } or { ok: false, <the current notes> }.
export async function saveNotes(pool, id, notes, base) {
  const now = new Date().toISOString();
  let { rows } = await pool.query(`UPDATE edits SET notes = $2, notes_updated_at = $3
    WHERE building_id = $1 AND notes_updated_at = $4 RETURNING notes, notes_updated_at`, [id, notes, now, base]);
  // No notes yet, and the client knew that: the building may have no row at all.
  if (!rows.length && base === '') {
    ({ rows } = await pool.query(`INSERT INTO edits (building_id, notes, notes_updated_at) VALUES ($1, $2, $3)
      ON CONFLICT (building_id) DO UPDATE SET notes = $2, notes_updated_at = $3 WHERE edits.notes_updated_at = ''
      RETURNING notes, notes_updated_at`, [id, notes, now]));
  }
  if (rows.length) return { ok: true, notes: rows[0].notes, notesUpdatedAt: rows[0].notes_updated_at };
  const cur = (await pool.query('SELECT notes, notes_updated_at FROM edits WHERE building_id = $1', [id])).rows[0];
  return { ok: false, notes: cur?.notes || '', notesUpdatedAt: cur?.notes_updated_at || '' };
}

// ---------- groups ----------
export const MAX_GROUP_MEMBERS = 50;
// Groups I'm in, with their members: [{ id, name, createdBy, mine, members: [email] }].
export async function groupsOf(pool, me) {
  const { rows } = await pool.query(`SELECT g.id, g.name, g.created_by,
      array_agg(m2.email ORDER BY m2.email) AS members
    FROM groups g JOIN group_members m ON m.group_id = g.id AND m.email = $1
    JOIN group_members m2 ON m2.group_id = g.id
    GROUP BY g.id ORDER BY lower(g.name), g.id`, [me]);
  return rows.map(g => ({ id: String(g.id), name: g.name, createdBy: g.created_by, mine: g.created_by === me, members: g.members }));
}
export async function isMember(client, groupId, email) {
  return (await client.query('SELECT 1 FROM group_members WHERE group_id = $1 AND email = $2', [groupId, email])).rows.length > 0;
}
export async function createGroup(pool, me, name) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const { rows: [g] } = await c.query('INSERT INTO groups (name, created_by) VALUES ($1, $2) RETURNING id', [name, me]);
    await c.query('INSERT INTO group_members (group_id, email, added_by) VALUES ($1, $2, $2)', [g.id, me]);
    await c.query('COMMIT');
    return String(g.id);
  } catch (e) { await c.query('ROLLBACK'); throw e; }
  finally { c.release(); }
}
export async function renameGroup(pool, groupId, name) {
  await pool.query('UPDATE groups SET name = $2 WHERE id = $1', [groupId, name]);
}
export async function getGroup(pool, groupId) {
  return (await pool.query('SELECT * FROM groups WHERE id = $1', [groupId])).rows[0] || null;
}
// Adds people to a group (the caller checked `by` is a member), and queues a
// "you were added" email to each one who is new. Returns who was new.
export async function addMembers(pool, groupId, emails, by, emailFor) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT 1 FROM groups WHERE id = $1 FOR UPDATE', [groupId]); // one add at a time per group
    const count = Number((await c.query('SELECT count(*) FROM group_members WHERE group_id = $1', [groupId])).rows[0].count);
    const { rows } = await c.query(`INSERT INTO group_members (group_id, email, added_by)
      SELECT $1, unnest($2::text[]), $3 ON CONFLICT DO NOTHING RETURNING email`, [groupId, emails, by]);
    if (count + rows.length > MAX_GROUP_MEMBERS) {
      throw Object.assign(new Error(`Groups can have up to ${MAX_GROUP_MEMBERS} people`), { status: 400 });
    }
    const added = rows.map(r => r.email);
    for (const to of added) await queue(c, { to, sender: by, kind: 'group-add', ...emailFor(to) });
    await c.query('COMMIT');
    return added;
  } catch (e) { await c.query('ROLLBACK'); throw e; }
  finally { c.release(); }
}
// Removes someone; a group nobody is left in is deleted, with its plans' links to it.
export async function removeMember(pool, groupId, email) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('DELETE FROM group_members WHERE group_id = $1 AND email = $2', [groupId, email]);
    await c.query('DELETE FROM groups g WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM group_members WHERE group_id = g.id)', [groupId]);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK'); throw e; }
  finally { c.release(); }
}
export async function deleteGroup(pool, groupId) {
  await pool.query('DELETE FROM groups WHERE id = $1', [groupId]);
}

// ---------- visits ----------
const visitOut = (r, me) => ({
  id: String(r.id), owner: r.owner, mine: r.owner === me, buildingId: r.building_id,
  start: iso(r.starts_at), end: iso(r.ends_at), note: r.note,
  // Names of the groups it's shared with that I can see (all of them, if it's mine).
  groups: r.group_names || [],
});
// Plans that haven't ended: mine, and ones shared with a group I'm in now.
export async function visitsFor(pool, me) {
  const { rows } = await pool.query(`SELECT v.*,
      (SELECT array_agg(g.name ORDER BY lower(g.name)) FROM visit_groups vg JOIN groups g ON g.id = vg.group_id
        WHERE vg.visit_id = v.id AND (v.owner = $1 OR EXISTS
          (SELECT 1 FROM group_members m WHERE m.group_id = g.id AND m.email = $1))) AS group_names
    FROM visits v
    WHERE v.ends_at > now() AND (v.owner = $1 OR EXISTS
      (SELECT 1 FROM visit_groups vg JOIN group_members m ON m.group_id = vg.group_id
        WHERE vg.visit_id = v.id AND m.email = $1))
    ORDER BY v.starts_at, v.id`, [me]);
  return rows.map(r => visitOut(r, me));
}
// Adds a plan shared with `groupIds` (the caller checked the owner is in each)
// and queues one email to everyone in them but the owner. All or nothing.
// Returns { visit, emailed: [email] }.
export async function addVisit(pool, { owner, buildingId, start, end, note, groupIds, email }) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const { rows: [v] } = await c.query(`INSERT INTO visits (owner, building_id, starts_at, ends_at, note)
      VALUES ($1, $2, $3, $4, $5) RETURNING *`, [owner, buildingId, start, end, note]);
    let emailed = [];
    if (groupIds.length) {
      await c.query('INSERT INTO visit_groups (visit_id, group_id) SELECT $1, unnest($2::bigint[])', [v.id, groupIds]);
      emailed = (await c.query(`SELECT DISTINCT email FROM group_members
        WHERE group_id = ANY($1::bigint[]) AND email <> $2 ORDER BY email`, [groupIds, owner])).rows.map(r => r.email);
      for (const to of emailed) await queue(c, { to, sender: owner, kind: 'visit', ...email });
    }
    const names = (await c.query('SELECT name FROM groups WHERE id = ANY($1::bigint[]) ORDER BY lower(name)', [groupIds])).rows.map(r => r.name);
    await c.query('COMMIT');
    return { visit: visitOut({ ...v, group_names: names }, owner), emailed };
  } catch (e) { await c.query('ROLLBACK'); throw e; }
  finally { c.release(); }
}
export async function deleteVisit(pool, owner, id) {
  const { rowCount } = await pool.query('DELETE FROM visits WHERE id = $1 AND owner = $2', [id, owner]);
  return rowCount > 0;
}
export async function visitsCreatedSince(pool, owner, since) {
  return Number((await pool.query('SELECT count(*) FROM visits WHERE owner = $1 AND created_at > $2',
    [owner, since])).rows[0].count);
}
export async function pruneOldVisits(pool) {
  await pool.query(`DELETE FROM visits WHERE ends_at < now() - interval '7 days'`);
}

// ---------- outbox ----------
export async function queue(client, { to, subject, body, kind, sender }) {
  await client.query('INSERT INTO outbox (to_email, subject, body, kind, sender) VALUES ($1, $2, $3, $4, $5)',
    [to, subject, body, kind, sender]);
}
export async function emailsQueuedSince(pool, sender, kind, since) {
  return Number((await pool.query('SELECT count(*) FROM outbox WHERE sender = $1 AND kind = $2 AND created_at > $3',
    [sender, kind, since])).rows[0].count);
}
