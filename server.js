// Server: Yale sign-in (CAS, through Google), static files, and a JSON API for
// building nicknames and notes, groups, and who'll be where when.
// Everything people make is in Postgres (db.js); building data is in DATA_DIR.
// Any Yale account can look; admins make people editors.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as google from './google.js';
import * as db from './db.js';
import { drainOutbox } from './mail.js';

const ROLES = ['viewer', 'editor', 'admin'];
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const BUILDINGS_FILE = path.join(DATA_DIR, 'buildings.json');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || undefined; // e.g. 127.0.0.1 behind a reverse proxy
const COOKIE_SECURE = process.env.COOKIE_SECURE === '1';
const SESSION_DAYS = 30;

// Yale sign-in through Google.
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const GOOGLE_DOMAIN = 'yale.edu';
// Where people reach the site; the callback is PUBLIC_URL/auth/google/callback.
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const GOOGLE_REDIRECT = PUBLIC_URL + '/auth/google/callback';
// Admins can always edit and manage who else can. More can be added in the app.
const ADMIN_EMAILS = new Set((process.env.ADMIN_EMAILS ?? 'a.x.park@yale.edu')
  .split(/[\s,]+/).map(e => e.trim().toLowerCase()).filter(Boolean));
// Email: queued in Postgres, sent over SMTP_URL (see mail.js). With
// MAIL_IN_SERVER=0 the server only queues, and scripts/send-mail.mjs sends.
const SMTP_URL = process.env.SMTP_URL || '';
const MAIL_FROM = process.env.MAIL_FROM || '';
const MAIL_IN_SERVER = process.env.MAIL_IN_SERVER !== '0';
// Per person per day, so nobody can use the map to spam Yale inboxes.
const MAX_VISITS_PER_DAY = 30;
const MAX_ADDS_PER_DAY = 100;
const TZ = 'America/New_York';
const getGoogleKey = process.env.GOOGLE_JWKS_FILE ? google.fileKeySource(process.env.GOOGLE_JWKS_FILE)
  : google.httpKeySource();

if (!GOOGLE_CLIENT_ID) {
  console.error('Set GOOGLE_CLIENT_ID to your Google OAuth client ID (see README), e.g.\n  GOOGLE_CLIENT_ID=123-abc.apps.googleusercontent.com npm start');
  process.exit(1);
}

// Sessions are stateless signed tokens, so they survive restarts. The signing
// secret is SESSION_SECRET, or one made once and kept in DATA_DIR/session-secret.
// Changing it signs everyone out.
async function sessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const file = path.join(DATA_DIR, 'session-secret');
  try { return (await fs.readFile(file, 'utf8')).trim(); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  await fs.mkdir(DATA_DIR, { recursive: true });
  const secret = crypto.randomBytes(32).toString('hex');
  await fs.writeFile(file, secret + '\n', { mode: 0o600, flag: 'wx' });
  return secret;
}
const SECRET = await sessionSecret();
const COOKIE = 'map_session';
const OIDC_COOKIE = 'map_oidc';

function sign(value) {
  return crypto.createHmac('sha256', SECRET).update(value).digest('base64url');
}
// A session is "exp.email.sig".
function makeToken(email) {
  const body = String(Date.now() + SESSION_DAYS * 864e5) + '.' + Buffer.from(email).toString('base64url');
  return body + '.' + sign(body);
}
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
// Returns the session ({ email }), or null.
function readToken(token) {
  const [exp, email64, sig] = (token || '').split('.');
  if (!sig || !safeEqual(sig, sign(`${exp}.${email64}`)) || !(Number(exp) > Date.now())) return null;
  return { email: Buffer.from(email64, 'base64url').toString('utf8') };
}
function getCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}
function sessionCookie(value, maxAgeSec) {
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}` +
    (COOKIE_SECURE ? '; Secure' : '');
}
// Ties a Google sign-in to the browser that started it (state + nonce), for 10 minutes.
function oidcCookie(value, maxAgeSec) {
  return `${OIDC_COOKIE}=${value}; Path=/auth/google; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}` +
    (COOKIE_SECURE ? '; Secure' : '');
}
function readOidcCookie(req) {
  const v = getCookie(req, OIDC_COOKIE);
  const [state, nonce, exp, sig] = (v || '').split('.');
  if (!sig || !safeEqual(sig, sign(`oidc.${state}.${nonce}.${exp}`)) || !(Number(exp) > Date.now())) return null;
  return { state, nonce };
}

// ---------- data ----------
const pool = db.connect();
let buildings = [];
async function loadData() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try { buildings = JSON.parse(await fs.readFile(BUILDINGS_FILE, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  await db.migrate(pool);
  await db.importJsonFiles(pool, DATA_DIR);
  console.log(`Loaded ${buildings.length} buildings; Postgres ready.`);
  if (!buildings.length) console.warn('No buildings yet: run `npm run import` to fetch them.');
}
// ADMIN_EMAILS are always admins; anyone else is what the users table says (viewer if absent).
async function roleOf(email) {
  if (ADMIN_EMAILS.has(email)) return 'admin';
  return (await db.getUser(pool, email))?.role || 'viewer';
}
const YALE_EMAIL = /^[a-z0-9._%+-]+@yale\.edu$/;
async function userList() {
  const rows = new Map((await db.allUsers(pool)).map(u => [u.email, u]));
  const all = new Set([...ADMIN_EMAILS, ...rows.keys()]);
  return [...all].sort().map(email => ({
    email, role: ADMIN_EMAILS.has(email) ? 'admin' : rows.get(email).role, fixed: ADMIN_EMAILS.has(email),
    addedBy: rows.get(email)?.addedBy || '', addedAt: rows.get(email)?.addedAt || '',
    lastSignIn: rows.get(email)?.lastSignIn || '',
  }));
}
const buildingById = id => buildings.find(b => String(b.id) === String(id));

// ---------- email ----------
const fmt = opts => d => new Intl.DateTimeFormat('en-US', { timeZone: TZ, ...opts }).format(d);
const fmtWhen = fmt({ weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const fmtClock = fmt({ hour: 'numeric', minute: '2-digit' });
const fmtDay = fmt({ year: 'numeric', month: 'numeric', day: 'numeric' });
function visitEmail(owner, place, b, start, end, note) {
  const when = `${fmtWhen(start)} – ${fmtDay(start) === fmtDay(end) ? fmtClock(end) : fmtWhen(end)}`;
  return {
    subject: `${owner} will be at ${place}, ${fmtWhen(start)}`,
    body: `${owner} will be at ${place}\n${when} (New Haven time)\n` + (note ? `\n"${note}"\n` : '') +
      `\nOn the map: ${PUBLIC_URL}/#b=${encodeURIComponent(b.id)}\n\n` +
      `You got this because you're in a group with ${owner} on a sussy baka's guide to yale. ` +
      `Leave the group under [groups] to stop these.\n`,
  };
}
const groupAddEmail = (by, group) => ({
  subject: `${by} added you to "${group}" on the sussy map`,
  body: `${by} added you to the group "${group}" on a sussy baka's guide to yale. ` +
    `People in it share when they'll be in which building, and you'll get an email when they do.\n\n` +
    `See it, or leave, under [groups]: ${PUBLIC_URL}/#groups\n`,
});
let draining = false;
async function sendQueuedMail() {
  if (!SMTP_URL || !MAIL_IN_SERVER || draining) return;
  draining = true;
  try { await drainOutbox(pool, { smtpUrl: SMTP_URL, from: MAIL_FROM }); }
  catch (e) { console.error('sending mail:', e.message); }
  finally { draining = false; }
}

// ---------- http helpers ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon',
};
// Only our own scripts run: no inline script, no eval, nothing from elsewhere
// except the pinned Leaflet. Nicknames and notes are escaped anyway; this is
// the second line in case something slips through.
const LEAFLET = 'https://unpkg.com/leaflet@1.9.4/dist/';
const COMIC_MONO = 'https://cdn.jsdelivr.net/npm/comic-mono@0.0.1/';
const CSP = [
  "default-src 'self'",
  `script-src 'self' ${LEAFLET}leaflet.js`,
  `style-src 'self' ${LEAFLET}leaflet.css ${COMIC_MONO}`,
  `font-src ${COMIC_MONO}`,
  // Map tiles and Yale's building photos.
  "img-src 'self' data: https:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': CSP,
  'X-Frame-Options': 'DENY',
  // OpenStreetMap's tile servers want to see which site is asking.
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  ...(PUBLIC_URL.startsWith('https://') && { 'Strict-Transport-Security': 'max-age=31536000' }),
};
function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end(body);
}
const escapeHtml = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
// A bare page in the login page's style, for the few words Yale sign-in needs.
function page(res, status, bodyHtml) {
  send(res, status, `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>…</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/comic-mono@0.0.1/index.css">
<link rel="stylesheet" href="/login.css"></head><body>${bodyHtml}</body></html>`,
  { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
}
function json(res, status, obj) {
  send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
}
async function readBody(req, limit = 64 * 1024) {
  let size = 0; const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('Body too large'), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}
async function readJsonBody(req) {
  if (!(req.headers['content-type'] || '').startsWith('application/json'))
    throw Object.assign(new Error('Expected JSON'), { status: 415 });
  try { return JSON.parse(await readBody(req) || '{}'); }
  catch (e) { throw e.status ? e : Object.assign(new Error('Bad JSON'), { status: 400 }); }
}
async function serveStatic(res, rel) {
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 404, 'Not found');
  try {
    const data = await fs.readFile(file);
    send(res, 200, data, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  } catch { send(res, 404, 'Not found'); }
}

// ---------- routes ----------
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const isGet = req.method === 'GET' || req.method === 'HEAD';

  if (p === '/login' && isGet) return serveStatic(res, 'login.html');
  if (p === '/login.css') return serveStatic(res, 'login.css');
  if (p === '/login.js') return serveStatic(res, 'login.js');

  // ---------- Yale sign-in through Google ----------
  if (p.startsWith('/auth/google')) {
    // 1. Off to Google (and from there straight to Yale CAS).
    if (p === '/auth/google' && isGet) {
      const state = crypto.randomBytes(16).toString('base64url');
      const nonce = crypto.randomBytes(16).toString('base64url');
      const exp = String(Date.now() + 10 * 60e3);
      const cookie = `${state}.${nonce}.${exp}.${sign(`oidc.${state}.${nonce}.${exp}`)}`;
      return send(res, 302, '', {
        Location: google.authUrl({ clientId: GOOGLE_CLIENT_ID, redirectUri: GOOGLE_REDIRECT, state, nonce, domain: GOOGLE_DOMAIN }),
        'Set-Cookie': oidcCookie(cookie, 600), 'Cache-Control': 'no-store',
      });
    }
    // 2. Google posts the ID token here. That's a cross-site POST, so our
    // SameSite=Lax cookie isn't sent with it: bounce the fields to step 3 from
    // our own page, which is same-site, so the cookie comes along.
    if (p === '/auth/google/callback' && req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req, 16 * 1024));
      const fields = ['id_token', 'state', 'error'].filter(k => form.has(k))
        .map(k => `<input type="hidden" name="${k}" value="${escapeHtml(form.get(k))}">`).join('');
      return page(res, 200, `<form id="f" method="post" action="/auth/google/finish">${fields}
<noscript><button>[continue]</button></noscript></form>
<script src="/login.js"></script>`);
    }
    // 3. Check the token against this browser's state and nonce.
    if (p === '/auth/google/finish' && req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req, 16 * 1024));
      const expected = readOidcCookie(req);
      const clear = oidcCookie('', 0);
      const back = '<p><a href="/login">[back]</a></p>';
      if (form.get('error')) return page(res, 400, `<p>${escapeHtml(form.get('error'))}</p>${back}`);
      if (!expected || !safeEqual(form.get('state') || '', expected.state)) {
        return send(res, 302, '', { Location: '/login?e=expired', 'Set-Cookie': clear });
      }
      let email;
      try {
        email = await google.verifyIdToken(form.get('id_token'), {
          getKey: getGoogleKey, clientId: GOOGLE_CLIENT_ID, nonce: expected.nonce, domain: GOOGLE_DOMAIN,
        });
      } catch (e) {
        console.warn('Yale sign-in failed:', e.message);
        return send(res, 302, '', { Location: '/login?e=google', 'Set-Cookie': clear });
      }
      // Everyone who signs in shows up in [people], as a viewer until an admin says otherwise.
      await db.recordSignIn(pool, email);
      return send(res, 302, '', {
        Location: '/', 'Set-Cookie': [clear, sessionCookie(makeToken(email), SESSION_DAYS * 86400)],
      });
    }
    return send(res, 404, 'Not found');
  }

  if (p === '/logout' && req.method === 'POST') {
    return send(res, 302, '', { Location: '/login', 'Set-Cookie': sessionCookie('', 0) });
  }

  // Everything below needs a session.
  const session = readToken(getCookie(req, COOKIE));
  if (!session) {
    if (p.startsWith('/api/')) return json(res, 401, { error: 'Not logged in' });
    return send(res, 302, '', { Location: '/login' });
  }

  const role = await roleOf(session.email);
  const isAdmin = role === 'admin', canEdit = role !== 'viewer';

  if (p === '/api/me' && req.method === 'GET') {
    return json(res, 200, { email: session.email, role, admin: isAdmin, editor: canEdit });
  }

  // Admins see everyone and set their roles.
  if (p === '/api/users' || p.startsWith('/api/users/')) {
    if (!isAdmin) return json(res, 403, { error: 'Admins only' });
    if (p === '/api/users' && req.method === 'GET') return json(res, 200, { users: await userList() });
    let email;
    try { email = decodeURIComponent(p.slice('/api/users/'.length)).trim().toLowerCase(); }
    catch { return json(res, 400, { error: 'Bad email' }); }
    if (!YALE_EMAIL.test(email)) return json(res, 400, { error: 'Use a full @yale.edu address' });
    if (ADMIN_EMAILS.has(email)) return json(res, 400, { error: 'Set in ADMIN_EMAILS on the server' });
    if (email === session.email) return json(res, 400, { error: "Can't change yourself" });
    if (req.method === 'PUT') {
      const body = await readJsonBody(req);
      if (!ROLES.includes(body.role)) return json(res, 400, { error: 'Role must be viewer, editor or admin' });
      await db.setRole(pool, email, body.role, session.email);
      return json(res, 200, { users: await userList() });
    }
    if (req.method === 'DELETE') {
      await db.forgetUser(pool, email);
      return json(res, 200, { users: await userList() });
    }
    return json(res, 405, { error: 'Method not allowed' });
  }

  if (p === '/api/buildings' && req.method === 'GET') {
    const edits = await db.allEdits(pool);
    return json(res, 200, {
      buildings: buildings.map(b => ({
        ...b,
        nickname: edits[b.id]?.nickname || '',
        notes: edits[b.id]?.notes || '',
        notesUpdatedAt: edits[b.id]?.notesUpdatedAt || '',
      })),
    });
  }

  const m = p.match(/^\/api\/buildings\/([^/]+)\/(nickname|notes)$/);
  if (m) {
    const [, id, kind] = m;
    if (!buildingById(id)) return json(res, 404, { error: 'Unknown building' });
    if (req.method !== 'PUT') return json(res, 405, { error: 'Method not allowed' });
    if (!canEdit) return json(res, 403, { error: 'Viewers can only look. Ask an admin to make you an editor.' });
    const body = await readJsonBody(req);

    if (kind === 'nickname') {
      const nickname = String(body.nickname ?? '').trim().slice(0, 100);
      await db.setNickname(pool, id, nickname);
      return json(res, 200, { nickname });
    }
    // Notes: one markdown document per building. If someone else saved since
    // this client loaded it, refuse and send theirs back instead of overwriting.
    const notes = String(body.notes ?? '').replace(/\s+$/, '').slice(0, 50000);
    const r = await db.saveNotes(pool, id, notes, String(body.baseUpdatedAt ?? ''));
    if (!r.ok) return json(res, 409, { error: 'Someone else edited these notes', notes: r.notes, notesUpdatedAt: r.notesUpdatedAt });
    return json(res, 200, { notes: r.notes, notesUpdatedAt: r.notesUpdatedAt });
  }

  // ---------- groups: anyone signed in (viewers too) ----------
  // Anyone can make a group. Members add people, who are in right away (and
  // get an email); anyone can leave; whoever made it can remove people,
  // rename it and delete it.
  //   GET    /api/groups                     groups I'm in
  //   POST   /api/groups {name, members}     make one
  //   PATCH  /api/groups/<id> {name}         rename (creator)
  //   DELETE /api/groups/<id>                delete (creator)
  //   POST   /api/groups/<id>/members {emails}
  //   DELETE /api/groups/<id>/members/<email>   leave (yourself) or remove (creator)
  const groupsReply = async (status = 200, extra = {}) =>
    json(res, status, { groups: await db.groupsOf(pool, session.email), ...extra });
  const cleanName = n => String(n ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
  // Checks a list of addresses; returns [emails] or sends a 400 and returns null.
  const emailList = list => {
    if (!Array.isArray(list)) { json(res, 400, { error: 'Give a list of emails' }); return null; }
    const emails = [...new Set(list.map(e => String(e).trim().toLowerCase()).filter(Boolean))];
    const bad = emails.filter(e => !YALE_EMAIL.test(e) || e.length > 254);
    if (bad.length) { json(res, 400, { error: `Use full @yale.edu addresses: ${bad.join(', ')}` }); return null; }
    if (emails.length > db.MAX_GROUP_MEMBERS) { json(res, 400, { error: `Groups can have up to ${db.MAX_GROUP_MEMBERS} people` }); return null; }
    return emails;
  };
  const underAddLimit = async n => n === 0 ||
    await db.emailsQueuedSince(pool, session.email, 'group-add', new Date(Date.now() - 864e5)) + n <= MAX_ADDS_PER_DAY;

  if (p === '/api/groups' && req.method === 'GET') return groupsReply();
  if (p === '/api/groups' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const name = cleanName(body.name);
    if (!name) return json(res, 400, { error: 'Give the group a name' });
    const emails = emailList(body.members ?? []);
    if (!emails) return;
    const others = emails.filter(e => e !== session.email);
    if (!await underAddLimit(others.length)) return json(res, 429, { error: "That's a lot of people added today. Try tomorrow." });
    const id = await db.createGroup(pool, session.email, name);
    const added = await db.addMembers(pool, id, others, session.email, () => groupAddEmail(session.email, name));
    sendQueuedMail();
    return groupsReply(201, { id, added });
  }
  const gm = p.match(/^\/api\/groups\/(\d+)(?:\/members(?:\/([^/]+))?)?$/);
  if (gm) {
    const [, id, who] = gm;
    const isMembers = p.includes('/members');
    const g = await db.getGroup(pool, id);
    // Groups you aren't in don't exist, as far as you can tell.
    if (!g || !await db.isMember(pool, id, session.email)) return json(res, 404, { error: 'No such group' });
    const creator = g.created_by === session.email;

    if (!isMembers && req.method === 'PATCH') {
      if (!creator) return json(res, 403, { error: 'Only whoever made the group can rename it' });
      const name = cleanName((await readJsonBody(req)).name);
      if (!name) return json(res, 400, { error: 'Give the group a name' });
      await db.renameGroup(pool, id, name);
      return groupsReply();
    }
    if (!isMembers && req.method === 'DELETE') {
      if (!creator) return json(res, 403, { error: 'Only whoever made the group can delete it' });
      await db.deleteGroup(pool, id);
      return groupsReply();
    }
    if (isMembers && !who && req.method === 'POST') {
      const emails = emailList((await readJsonBody(req)).emails);
      if (!emails) return;
      if (!await underAddLimit(emails.length)) return json(res, 429, { error: "That's a lot of people added today. Try tomorrow." });
      const added = await db.addMembers(pool, id, emails, session.email, () => groupAddEmail(session.email, g.name));
      sendQueuedMail();
      return groupsReply(200, { added });
    }
    if (isMembers && who && req.method === 'DELETE') {
      let email;
      try { email = decodeURIComponent(who).trim().toLowerCase(); }
      catch { return json(res, 400, { error: 'Bad email' }); }
      if (email !== session.email && !creator) return json(res, 403, { error: 'You can only remove yourself' });
      await db.removeMember(pool, id, email);
      return groupsReply();
    }
    return json(res, 405, { error: 'Method not allowed' });
  }

  // ---------- visits: "I'll be at <building> from <start> to <end>" ----------
  // Seen by you and everyone in the groups you pick; each of them gets an email.
  if (p === '/api/visits' && req.method === 'GET') {
    return json(res, 200, { visits: await db.visitsFor(pool, session.email) });
  }
  if (p === '/api/visits' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const b = buildingById(body.buildingId);
    if (!b) return json(res, 400, { error: 'Unknown building' });
    const start = new Date(body.start), end = new Date(body.end);
    if (isNaN(start) || isNaN(end)) return json(res, 400, { error: 'Give a start and end time' });
    if (end <= start) return json(res, 400, { error: 'The end has to be after the start' });
    if (end - start > 24 * 3600e3) return json(res, 400, { error: 'Keep it under 24 hours' });
    if (end <= Date.now()) return json(res, 400, { error: 'That time has already passed' });
    if (start - Date.now() > 90 * 864e5) return json(res, 400, { error: 'Only up to 90 days ahead' });
    const note = String(body.note ?? '').replace(/\s+/g, ' ').trim().slice(0, 280);
    if (!Array.isArray(body.groupIds)) return json(res, 400, { error: 'groupIds must be a list' });
    const groupIds = [...new Set(body.groupIds.map(String))];
    const mine = new Set((await db.groupsOf(pool, session.email)).map(g => g.id));
    if (groupIds.some(g => !mine.has(g))) return json(res, 400, { error: "You can only share with groups you're in" });
    if (await db.visitsCreatedSince(pool, session.email, new Date(Date.now() - 864e5)) >= MAX_VISITS_PER_DAY) {
      return json(res, 429, { error: "That's a lot of plans for one day. Try tomorrow." });
    }
    const nickname = (await db.allEdits(pool))[b.id]?.nickname;
    const place = nickname ? `${nickname} (${b.name})` : b.name;
    const r = await db.addVisit(pool, {
      owner: session.email, buildingId: String(b.id), start, end, note, groupIds,
      email: visitEmail(session.email, place, b, start, end, note),
    });
    sendQueuedMail();
    return json(res, 201, r);
  }
  const vm = p.match(/^\/api\/visits\/(\d+)$/);
  if (vm) {
    if (req.method !== 'DELETE') return json(res, 405, { error: 'Method not allowed' });
    if (!await db.deleteVisit(pool, session.email, vm[1])) return json(res, 404, { error: 'No such plan of yours' });
    return json(res, 200, { ok: true });
  }

  if (p.startsWith('/api/')) return json(res, 404, { error: 'Not found' });
  if (!isGet) return send(res, 405, 'Method not allowed');
  return serveStatic(res, p === '/' ? 'index.html' : p.slice(1));
}

await loadData();
console.log(`Yale sign-in: ${GOOGLE_REDIRECT}, admins ${[...ADMIN_EMAILS].join(', ') || '(none)'}.`);
if (SMTP_URL && MAIL_IN_SERVER) {
  if (!MAIL_FROM) console.warn('Set MAIL_FROM (e.g. "Sussy Map <map@example.com>") for outgoing email.');
  setInterval(sendQueuedMail, 30e3).unref();
  sendQueuedMail();
} else if (MAIL_IN_SERVER) {
  console.warn('No SMTP_URL: emails wait in the outbox until it is set.');
}
setInterval(() => db.pruneOldVisits(pool).catch(e => console.error(e.message)), 3600e3).unref();
const server = http.createServer((req, res) => {
  handle(req, res).catch(err => {
    if (!err.status) console.error(err);
    if (!res.headersSent) json(res, err.status || 500, { error: err.status ? err.message : 'Server error' });
  });
});
// systemd socket activation: systemd opens the socket and passes it as fd 3,
// so the service itself can run with no network access at all.
if (process.env.LISTEN_FDS && Number(process.env.LISTEN_PID) === process.pid) {
  server.listen({ fd: 3 }, () => console.log('Map running on the socket from systemd'));
} else {
  server.listen(PORT, HOST, () => console.log(`Map running at http://${HOST || 'localhost'}:${PORT}`));
}
