// What the API route handlers share: who's asking, the building data, JSON in
// and out, and the emails the map sends.
import fs from 'node:fs/promises';
import * as db from './db.js';
import { auth } from './auth';
import { pool, sendQueuedMail } from './pool';
import { ADMIN_EMAILS, BUILDINGS_FILE, DATA_DIR, PUBLIC_URL, TZ, type Role } from './config';

export { pool, sendQueuedMail, db };

// ---------- startup (instrumentation.ts) ----------
type Building = { id: string; name: string; lat: number; lng: number; [k: string]: unknown };
type Shared = { buildings?: Building[]; ready?: Promise<void>; timers?: boolean };
const shared = ((globalThis as { __sussyMapServer?: Shared }).__sussyMapServer ??= {});

async function loadBuildings() {
  try { shared.buildings = JSON.parse(await fs.readFile(BUILDINGS_FILE, 'utf8')); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; shared.buildings = []; }
  return shared.buildings!;
}

// Tables (the map's and Better Auth's), old JSON data, building data. Once per process.
export function ready() {
  return shared.ready ??= (async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await db.migrate(pool);
    const { getMigrations } = await import('better-auth/db/migration');
    const { runMigrations } = await getMigrations(auth.options);
    await runMigrations();
    await db.importJsonFiles(pool, DATA_DIR);
    const buildings = await loadBuildings();
    console.log(`Loaded ${buildings.length} buildings; Postgres ready.`);
    if (!buildings.length) console.warn('No buildings yet: run `npm run import` to fetch them.');
  })();
}

export function startTimers({ mailInServer, smtpUrl, mailFrom }: { mailInServer: boolean; smtpUrl: string; mailFrom: string }) {
  if (shared.timers) return;
  shared.timers = true;
  if (smtpUrl && mailInServer) {
    if (!mailFrom) console.warn('Set MAIL_FROM (e.g. "Sussy Map <map@example.com>") for outgoing email.');
    setInterval(sendQueuedMail, 30e3).unref();
    sendQueuedMail();
  } else if (mailInServer) {
    console.warn('No SMTP_URL: emails wait in the outbox until it is set.');
  }
  setInterval(() => db.pruneOldVisits(pool).catch((e: Error) => console.error(e.message)), 3600e3).unref();
}

export async function buildings(): Promise<Building[]> {
  await ready();
  return shared.buildings ?? loadBuildings();
}
export const buildingById = async (id: unknown) => (await buildings()).find(b => String(b.id) === String(id));

// ---------- who's asking ----------
// ADMIN_EMAILS are always admins; anyone else is what the users table says (viewer if absent).
export async function roleOf(email: string): Promise<Role> {
  if (ADMIN_EMAILS.has(email)) return 'admin';
  return (await db.getUser(pool, email))?.role || 'viewer';
}

// `anonymous`: came in through /sussylogin. They can look at the map and
// nothing else: no editing, no groups, no plans, no email to anyone.
export type Me = { email: string; role: Role; isAdmin: boolean; canEdit: boolean; anonymous: boolean };
export async function currentUser(headers: Headers): Promise<Me | null> {
  await ready();
  const s = await auth.api.getSession({ headers });
  if (!s) return null;
  const email = s.user.email.toLowerCase();
  if (s.user.isAnonymous) return { email, role: 'viewer', isAdmin: false, canEdit: false, anonymous: true };
  const role = await roleOf(email);
  return { email, role, isAdmin: role === 'admin', canEdit: role !== 'viewer', anonymous: false };
}

export async function userList() {
  const rows = new Map<string, { role: Role; addedBy: string; addedAt: string; lastSignIn: string }>(
    (await db.allUsers(pool)).map((u: { email: string }) => [u.email, u]));
  const all = new Set([...ADMIN_EMAILS, ...rows.keys()]);
  return [...all].sort().map(email => ({
    email, role: ADMIN_EMAILS.has(email) ? 'admin' : rows.get(email)!.role, fixed: ADMIN_EMAILS.has(email),
    addedBy: rows.get(email)?.addedBy || '', addedAt: rows.get(email)?.addedAt || '',
    lastSignIn: rows.get(email)?.lastSignIn || '',
  }));
}

// ---------- JSON in and out ----------
export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
export const json = (status: number, obj: unknown) =>
  Response.json(obj, { status, headers: { 'Cache-Control': 'no-store' } });
export const fail = (status: number, error: string) => json(status, { error });

// Only JSON, so a plain HTML form on another site can't post to the API.
export async function readJson(req: Request, limit = 64 * 1024): Promise<Record<string, unknown>> {
  if (!(req.headers.get('content-type') || '').startsWith('application/json')) throw new HttpError(415, 'Expected JSON');
  const text = await readText(req, limit);
  try { return JSON.parse(text || '{}'); }
  catch { throw new HttpError(400, 'Bad JSON'); }
}
export async function readText(req: Request, limit: number) {
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) { reader.cancel(); throw new HttpError(413, 'Body too large'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

type Handler<P> = (req: Request, ctx: { me: Me; params: P }) => Promise<Response>;
// Signed-in API routes: 401 without a session, errors as JSON.
export function api<P = Record<string, string>>(handler: Handler<P>) {
  return async (req: Request, ctx: { params: Promise<P> }) => {
    try {
      const me = await currentUser(req.headers);
      if (!me) return fail(401, 'Not logged in');
      // Anonymous viewers only look: every change is refused, whatever the route.
      if (me.anonymous && req.method !== 'GET' && req.method !== 'HEAD') return fail(403, 'View only');
      return await handler(req, { me, params: await ctx.params });
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (!status) console.error(e);
      return fail(status || 500, status ? (e as Error).message : 'Server error');
    }
  };
}

// ---------- email ----------
const fmt = (opts: Intl.DateTimeFormatOptions) => (d: Date) => new Intl.DateTimeFormat('en-US', { timeZone: TZ, ...opts }).format(d);
const fmtWhen = fmt({ weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const fmtClock = fmt({ hour: 'numeric', minute: '2-digit' });
const fmtDay = fmt({ year: 'numeric', month: 'numeric', day: 'numeric' });
export function visitEmail(owner: string, place: string, b: Building, start: Date, end: Date, note: string) {
  const when = `${fmtWhen(start)} – ${fmtDay(start) === fmtDay(end) ? fmtClock(end) : fmtWhen(end)}`;
  return {
    subject: `${owner} will be at ${place}, ${fmtWhen(start)}`,
    body: `${owner} will be at ${place}\n${when} (New Haven time)\n` + (note ? `\n"${note}"\n` : '') +
      `\nOn the map: ${PUBLIC_URL}/#b=${encodeURIComponent(b.id)}\n\n` +
      `You got this because you're in a group with ${owner} on a sussy baka's guide to yale. ` +
      `Leave the group under [groups] to stop these.\n`,
  };
}
export const groupAddEmail = (by: string, group: string) => ({
  subject: `${by} added you to "${group}" on the sussy map`,
  body: `${by} added you to the group "${group}" on a sussy baka's guide to yale. ` +
    `People in it share when they'll be in which building, and you'll get an email when they do.\n\n` +
    `See it, or leave, under [groups]: ${PUBLIC_URL}/#groups\n`,
});
