// Zero-dependency server: password and Yale (Google) login, static files, and
// a JSON API for building nicknames and notes. Data lives in ./data/*.json.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as google from './google.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const BUILDINGS_FILE = path.join(DATA_DIR, 'buildings.json');
const EDITS_FILE = path.join(DATA_DIR, 'edits.json');
const USERS_FILE = path.join(DATA_DIR, 'users.json');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || undefined; // e.g. 127.0.0.1 behind a reverse proxy
const PASSWORD = process.env.MAP_PASSWORD;
const COOKIE_SECURE = process.env.COOKIE_SECURE === '1';
// Set TRUST_PROXY=1 behind a reverse proxy (Caddy, nginx, Fly, Railway…) so the
// login rate limit sees each visitor's IP instead of the proxy's.
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const SESSION_DAYS = 30;

// Yale sign-in through Google: on when GOOGLE_CLIENT_ID is set.
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const GOOGLE_DOMAIN = 'yale.edu';
// Where people reach the site; the callback is PUBLIC_URL/auth/google/callback.
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const GOOGLE_REDIRECT = PUBLIC_URL + '/auth/google/callback';
// Admins can always sign in and manage who else can. More can be added in the app.
const ADMIN_EMAILS = new Set((process.env.ADMIN_EMAILS ?? 'a.x.park@yale.edu')
  .split(/[\s,]+/).map(e => e.trim().toLowerCase()).filter(Boolean));
const getGoogleKey = !GOOGLE_CLIENT_ID ? null
  : process.env.GOOGLE_JWKS_FILE ? google.fileKeySource(process.env.GOOGLE_JWKS_FILE)
  : google.httpKeySource();

if (!PASSWORD && !GOOGLE_CLIENT_ID) {
  console.error('Set MAP_PASSWORD to the shared password (and/or GOOGLE_CLIENT_ID for Yale sign-in), e.g.\n  MAP_PASSWORD=hunter2 npm start');
  process.exit(1);
}

// Sessions are stateless signed tokens, so they survive restarts.
// Changing MAP_PASSWORD (or SESSION_SECRET) logs everyone out.
const SECRET = process.env.SESSION_SECRET ||
  (PASSWORD && crypto.createHash('sha256').update('session:' + PASSWORD).digest('hex'));
if (!SECRET) {
  console.error('Without MAP_PASSWORD, set SESSION_SECRET to a long random string (e.g. `openssl rand -hex 32`).');
  process.exit(1);
}
const COOKIE = 'map_session';
const OIDC_COOKIE = 'map_oidc';

function sign(value) {
  return crypto.createHmac('sha256', SECRET).update(value).digest('base64url');
}
// A session is "exp.sig" (shared password) or "exp.email.sig" (Yale sign-in).
function makeToken(email) {
  const exp = String(Date.now() + SESSION_DAYS * 864e5);
  const body = email ? exp + '.' + Buffer.from(email).toString('base64url') : exp;
  return body + '.' + sign(body);
}
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
// Returns the session ({ email } or { email: null } for the password), or null.
function readToken(token) {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length < 2 || parts.length > 3) return null;
  const sig = parts.pop();
  const body = parts.join('.');
  if (!safeEqual(sig, sign(body)) || !(Number(parts[0]) > Date.now())) return null;
  if (parts.length === 1) return PASSWORD ? { email: null } : null;
  const email = Buffer.from(parts[1], 'base64url').toString('utf8');
  // Removing someone from the list signs them out on their next request.
  return GOOGLE_CLIENT_ID && isAllowed(email) ? { email } : null;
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

// Simple brute-force brake: 10 failed logins per IP per 15 minutes.
const failures = new Map();
function tooManyFailures(ip) {
  const f = failures.get(ip);
  if (!f || f.reset < Date.now()) return false;
  return f.count >= 10;
}
function recordFailure(ip) {
  const f = failures.get(ip);
  if (!f || f.reset < Date.now()) failures.set(ip, { count: 1, reset: Date.now() + 15 * 60e3 });
  else f.count++;
}

// ---------- data ----------
async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
let buildings = [];
let edits = {};
// Who may sign in with Yale: { "netid@yale.edu": { admin, addedBy, addedAt } }.
// ADMIN_EMAILS are always allowed and always admins.
let users = {};
async function loadData() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  buildings = await readJson(BUILDINGS_FILE, []);
  edits = await readJson(EDITS_FILE, {});
  users = await readJson(USERS_FILE, {});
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
const isAdmin = email => !!email && (ADMIN_EMAILS.has(email) || users[email]?.admin === true);
const isAllowed = email => !!email && (ADMIN_EMAILS.has(email) || Object.hasOwn(users, email));
const YALE_EMAIL = /^[a-z0-9._%+-]+@yale\.edu$/;
function userList() {
  const all = new Set([...ADMIN_EMAILS, ...Object.keys(users)]);
  return [...all].sort().map(email => ({
    email, admin: isAdmin(email), fixed: ADMIN_EMAILS.has(email),
    addedBy: users[email]?.addedBy || '', addedAt: users[email]?.addedAt || '',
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
function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'X-Content-Type-Options': 'nosniff', ...headers });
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
async function loginPage(res) {
  let html = await fs.readFile(path.join(PUBLIC_DIR, 'login.html'), 'utf8');
  if (!PASSWORD) html = html.replace(/<!--password-->[\s\S]*?<!--\/password-->/, '');
  if (!GOOGLE_CLIENT_ID) html = html.replace(/<!--google-->[\s\S]*?<!--\/google-->/, '');
  send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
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
  const ip = (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim())
    || req.socket.remoteAddress;

  if (p === '/login' && req.method === 'GET') return loginPage(res);
  if (p === '/login.css') return serveStatic(res, 'login.css');
  if (p === '/login' && req.method === 'POST') {
    if (!PASSWORD) return send(res, 302, '', { Location: '/login' });
    if (tooManyFailures(ip)) return send(res, 302, '', { Location: '/login?e=locked' });
    const form = new URLSearchParams(await readBody(req, 4096));
    if (safeEqual(form.get('password') || '', PASSWORD)) {
      failures.delete(ip);
      return send(res, 302, '', { Location: '/', 'Set-Cookie': sessionCookie(makeToken(), SESSION_DAYS * 86400) });
    }
    recordFailure(ip);
    return send(res, 302, '', { Location: '/login?e=wrong' });
  }

  // ---------- Yale sign-in through Google ----------
  if (p.startsWith('/auth/google')) {
    if (!GOOGLE_CLIENT_ID) return send(res, 404, 'Not found');
    // 1. Off to Google (and from there straight to Yale CAS).
    if (p === '/auth/google' && req.method === 'GET') {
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
<script>document.getElementById('f').submit()</script>`);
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
      if (!isAllowed(email)) {
        console.log(`Yale sign-in by ${email}: not on the list`);
        res.setHeader('Set-Cookie', clear);
        return page(res, 403, `<p><span class="who">${escapeHtml(email)}</span> is not on the list.</p>${back}`);
      }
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
    return json(res, 200, { email: session.email, admin: isAdmin(session.email) });
  }

  // Admins manage who can sign in with Yale.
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
      users[email] = {
        admin: body.admin === true,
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
  if (req.method !== 'GET') return send(res, 405, 'Method not allowed');
  return serveStatic(res, p === '/' ? 'index.html' : p.slice(1));
}

await loadData();
if (GOOGLE_CLIENT_ID) console.log(`Yale sign-in on: ${GOOGLE_REDIRECT}, admins ${[...ADMIN_EMAILS].join(', ') || '(none)'}.`);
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
