// Zero-dependency server: Yale sign-in (CAS, through Google), static files, and
// a JSON API for building nicknames and notes. Data lives in ./data/*.json.
// Any Yale account can look; admins make people editors (users.json).
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as google from './google.js';

const ROLES = ['viewer', 'editor', 'admin'];
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const BUILDINGS_FILE = path.join(DATA_DIR, 'buildings.json');
const EDITS_FILE = path.join(DATA_DIR, 'edits.json');
const USERS_FILE = path.join(DATA_DIR, 'users.json');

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
async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
let buildings = [];
let edits = {};
// Everyone who has signed in, or been added by an admin:
// { "netid@yale.edu": { role: "viewer" | "editor" | "admin", addedBy, addedAt, lastSignIn } }.
// ADMIN_EMAILS are always admins.
let users = {};
async function loadData() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  buildings = await readJson(BUILDINGS_FILE, []);
  edits = await readJson(EDITS_FILE, {});
  users = await readJson(USERS_FILE, {});
  // Older lists were editors only, with an admin flag.
  for (const u of Object.values(users)) if (!ROLES.includes(u.role)) { u.role = u.admin ? 'admin' : 'editor'; delete u.admin; }
  // Notes used to be a list of separate notes; those are dropped.
  for (const e of Object.values(edits)) if (typeof e.notes !== 'string') { e.notes = ''; e.notesUpdatedAt = ''; }
  console.log(`Loaded ${buildings.length} buildings, edits for ${Object.keys(edits).length}.`);
  if (!buildings.length) console.warn('No buildings yet: run `npm run import` to fetch them.');
}
// Serialize writes and write atomically so a crash never leaves half a file.
let writeChain = Promise.resolve();
function saveEdits() {
  writeChain = writeChain.then(async () => {
    const tmp = EDITS_FILE + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(edits, null, 2));
    await fs.rename(tmp, EDITS_FILE);
  });
  return writeChain;
}
let usersChain = Promise.resolve();
function saveUsers() {
  usersChain = usersChain.then(async () => {
    const tmp = USERS_FILE + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(users, null, 2));
    await fs.rename(tmp, USERS_FILE);
  });
  return usersChain;
}
const roleOf = email => ADMIN_EMAILS.has(email) ? 'admin'
  : Object.hasOwn(users, email || '') ? users[email].role : 'viewer';
const isAdmin = email => roleOf(email) === 'admin';
const canEdit = email => roleOf(email) !== 'viewer';
const YALE_EMAIL = /^[a-z0-9._%+-]+@yale\.edu$/;
function userList() {
  const all = new Set([...ADMIN_EMAILS, ...Object.keys(users)]);
  return [...all].sort().map(email => ({
    email, role: roleOf(email), fixed: ADMIN_EMAILS.has(email),
    addedBy: users[email]?.addedBy || '', addedAt: users[email]?.addedAt || '',
    lastSignIn: users[email]?.lastSignIn || '',
  }));
}
const buildingIds = () => new Set(buildings.map(b => String(b.id)));
function editFor(id) {
  return edits[id] || (edits[id] = { nickname: '', notes: '', notesUpdatedAt: '' });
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
      const now = new Date().toISOString();
      users[email] ??= { role: 'viewer', addedBy: 'signed in', addedAt: now };
      users[email].lastSignIn = now;
      await saveUsers();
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

  if (p === '/api/me' && req.method === 'GET') {
    return json(res, 200, { email: session.email, role: roleOf(session.email), admin: isAdmin(session.email), editor: canEdit(session.email) });
  }

  // Admins see everyone and set their roles.
  if (p === '/api/users' || p.startsWith('/api/users/')) {
    if (!isAdmin(session.email)) return json(res, 403, { error: 'Admins only' });
    if (p === '/api/users' && req.method === 'GET') return json(res, 200, { users: userList() });
    let email;
    try { email = decodeURIComponent(p.slice('/api/users/'.length)).trim().toLowerCase(); }
    catch { return json(res, 400, { error: 'Bad email' }); }
    if (!YALE_EMAIL.test(email)) return json(res, 400, { error: 'Use a full @yale.edu address' });
    if (ADMIN_EMAILS.has(email)) return json(res, 400, { error: 'Set in ADMIN_EMAILS on the server' });
    if (email === session.email) return json(res, 400, { error: "Can't change yourself" });
    if (req.method === 'PUT') {
      const body = await readJsonBody(req);
      if (!ROLES.includes(body.role)) return json(res, 400, { error: 'Role must be viewer, editor or admin' });
      users[email] = {
        ...users[email],
        role: body.role,
        addedBy: users[email]?.addedBy || session.email,
        addedAt: users[email]?.addedAt || new Date().toISOString(),
      };
      await saveUsers();
      return json(res, 200, { users: userList() });
    }
    if (req.method === 'DELETE') {
      delete users[email];
      await saveUsers();
      return json(res, 200, { users: userList() });
    }
    return json(res, 405, { error: 'Method not allowed' });
  }

  if (p === '/api/buildings' && req.method === 'GET') {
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
    if (!buildingIds().has(id)) return json(res, 404, { error: 'Unknown building' });
    if (req.method !== 'PUT') return json(res, 405, { error: 'Method not allowed' });
    if (!canEdit(session.email)) return json(res, 403, { error: 'Viewers can only look. Ask an admin to make you an editor.' });
    const body = await readJsonBody(req);
    const e = editFor(id);

    if (kind === 'nickname') {
      e.nickname = String(body.nickname ?? '').trim().slice(0, 100);
      await saveEdits();
      return json(res, 200, { nickname: e.nickname });
    }
    // Notes: one markdown document per building. If someone else saved since
    // this client loaded it, refuse and send theirs back instead of overwriting.
    if ((body.baseUpdatedAt ?? '') !== (e.notesUpdatedAt ?? '')) {
      return json(res, 409, { error: 'Someone else edited these notes', notes: e.notes, notesUpdatedAt: e.notesUpdatedAt });
    }
    e.notes = String(body.notes ?? '').replace(/\s+$/, '').slice(0, 50000);
    e.notesUpdatedAt = new Date().toISOString();
    await saveEdits();
    return json(res, 200, { notes: e.notes, notesUpdatedAt: e.notesUpdatedAt });
  }

  if (p.startsWith('/api/')) return json(res, 404, { error: 'Not found' });
  if (!isGet) return send(res, 405, 'Method not allowed');
  return serveStatic(res, p === '/' ? 'index.html' : p.slice(1));
}

await loadData();
console.log(`Yale sign-in: ${GOOGLE_REDIRECT}, admins ${[...ADMIN_EMAILS].join(', ') || '(none)'}.`);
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
