// Zero-dependency server: password login, static files, and a JSON API
// for building nicknames and notes. Data lives in ./data/*.json.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const BUILDINGS_FILE = path.join(DATA_DIR, 'buildings.json');
const EDITS_FILE = path.join(DATA_DIR, 'edits.json');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || undefined; // e.g. 127.0.0.1 behind a reverse proxy
const PASSWORD = process.env.MAP_PASSWORD;
const COOKIE_SECURE = process.env.COOKIE_SECURE === '1';
// Set TRUST_PROXY=1 behind a reverse proxy (Caddy, nginx, Fly, Railway…) so the
// login rate limit sees each visitor's IP instead of the proxy's.
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const SESSION_DAYS = 30;

if (!PASSWORD) {
  console.error('Set MAP_PASSWORD to the shared password, e.g.\n  MAP_PASSWORD=hunter2 npm start');
  process.exit(1);
}

// Sessions are stateless signed tokens, so they survive restarts.
// Changing MAP_PASSWORD (or SESSION_SECRET) logs everyone out.
const SECRET = process.env.SESSION_SECRET ||
  crypto.createHash('sha256').update('session:' + PASSWORD).digest('hex');
const COOKIE = 'map_session';

function sign(value) {
  return crypto.createHmac('sha256', SECRET).update(value).digest('base64url');
}
function makeToken() {
  const exp = String(Date.now() + SESSION_DAYS * 864e5);
  return exp + '.' + sign(exp);
}
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function validToken(token) {
  if (!token) return false;
  const [exp, sig] = token.split('.');
  if (!exp || !sig || !safeEqual(sig, sign(exp))) return false;
  return Number(exp) > Date.now();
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
async function loadData() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  buildings = await readJson(BUILDINGS_FILE, []);
  edits = await readJson(EDITS_FILE, {});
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

  if (p === '/login' && req.method === 'GET') return serveStatic(res, 'login.html');
  if (p === '/login.css') return serveStatic(res, 'login.css');
  if (p === '/login' && req.method === 'POST') {
    if (tooManyFailures(ip)) return send(res, 302, '', { Location: '/login?e=locked' });
    const form = new URLSearchParams(await readBody(req, 4096));
    if (safeEqual(form.get('password') || '', PASSWORD)) {
      failures.delete(ip);
      return send(res, 302, '', { Location: '/', 'Set-Cookie': sessionCookie(makeToken(), SESSION_DAYS * 86400) });
    }
    recordFailure(ip);
    return send(res, 302, '', { Location: '/login?e=wrong' });
  }
  if (p === '/logout' && req.method === 'POST') {
    return send(res, 302, '', { Location: '/login', 'Set-Cookie': sessionCookie('', 0) });
  }

  // Everything below needs a session.
  if (!validToken(getCookie(req, COOKIE))) {
    if (p.startsWith('/api/')) return json(res, 401, { error: 'Not logged in' });
    return send(res, 302, '', { Location: '/login' });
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
