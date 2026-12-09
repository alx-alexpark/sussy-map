// npm test. Checks Yale sign-in with a locally made RSA key standing in for Google's.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import pg from 'pg';
import { authUrl, verifyIdToken, fileKeySource } from '../lib/google.js';
import { resetTestDatabase, TEST_DB } from './db-helper.mjs';
import { ROOT, BUILT, startServer, sessionCookie } from './server-helper.mjs';
const CLIENT_ID = 'test-client.apps.googleusercontent.com';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };

const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
function makeToken(claims = {}, { key = privateKey, header = {} } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64({ alg: 'RS256', kid: 'k1', typ: 'JWT', ...header });
  const p = b64({
    iss: 'https://accounts.google.com', aud: CLIENT_ID, azp: CLIENT_ID, sub: '123',
    email: 'Someone@yale.edu', email_verified: true, hd: 'yale.edu',
    nonce: 'n0nce', iat: now, exp: now + 3600, ...claims,
  });
  const s = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key).toString('base64url');
  return `${h}.${p}.${s}`;
}

const getKey = async kid => (kid === 'k1' ? crypto.createPublicKey({ key: jwk, format: 'jwk' }) : undefined);
const opts = { getKey, clientId: CLIENT_ID, nonce: 'n0nce', domain: 'yale.edu' };

test('accepts a good token and lowercases the email', async () => {
  assert.equal(await verifyIdToken(makeToken(), opts), 'someone@yale.edu');
  assert.equal(await verifyIdToken(makeToken({ iss: 'accounts.google.com' }), opts), 'someone@yale.edu');
});

const bad = {
  'signature from another key': () => makeToken({}, { key: other.privateKey }),
  'unknown kid': () => makeToken({}, { header: { kid: 'nope' } }),
  'alg none': () => makeToken({}, { header: { alg: 'none' } }),
  'alg HS256': () => makeToken({}, { header: { alg: 'HS256' } }),
  'wrong aud': () => makeToken({ aud: 'someone-else' }),
  'wrong iss': () => makeToken({ iss: 'https://evil.example' }),
  'expired': () => makeToken({ exp: Math.floor(Date.now() / 1000) - 120 }),
  'issued in the future': () => makeToken({ iat: Math.floor(Date.now() / 1000) + 600 }),
  'wrong nonce': () => makeToken({ nonce: 'other' }),
  'no nonce': () => makeToken({ nonce: undefined }),
  'email not verified': () => makeToken({ email_verified: false }),
  'no hd (gmail)': () => makeToken({ hd: undefined, email: 'x@gmail.com' }),
  'other hd': () => makeToken({ hd: 'harvard.edu', email: 'x@harvard.edu' }),
  'hd look-alike': () => makeToken({ hd: 'yale.edu.evil.com' }),
  'hd ok but email elsewhere': () => makeToken({ email: 'x@notyale.edu' }),
  'tampered payload': () => {
    const [h, , s] = makeToken().split('.');
    return [h, b64({ email: 'admin@yale.edu', hd: 'yale.edu' }), s].join('.');
  },
  'garbage': () => 'not.a.jwt',
};
for (const [name, mk] of Object.entries(bad)) {
  test(`rejects: ${name}`, async () => { await assert.rejects(verifyIdToken(mk(), opts)); });
}

test('builds the Google URL that lands on Yale CAS', () => {
  const u = new URL(authUrl({ clientId: CLIENT_ID, redirectUri: 'https://map.sus.cx/auth/google/callback', state: 's', nonce: 'n', domain: 'yale.edu' }));
  assert.equal(u.origin + u.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.deepEqual(Object.fromEntries(u.searchParams), {
    client_id: CLIENT_ID, redirect_uri: 'https://map.sus.cx/auth/google/callback',
    response_type: 'id_token', response_mode: 'form_post', scope: 'openid email',
    state: 's', nonce: 'n', hd: 'yale.edu',
  });
});

test('file key source picks up a rewritten file', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jwks-'));
  const file = path.join(dir, 'jwks.json');
  await fs.writeFile(file, JSON.stringify({ keys: [{ ...jwk, kid: 'old' }] }));
  const get = fileKeySource(file);
  assert.ok(await get('old'));
  assert.equal(await get('k1'), undefined);
  await new Promise(r => setTimeout(r, 20));
  await fs.writeFile(file, JSON.stringify({ keys: [jwk] }));
  await fs.utimes(file, new Date(), new Date(Date.now() + 5000));
  assert.ok(await get('k1'));
});

// ---------- the whole flow, against the built app (npm run build) ----------
const serverSkip = !TEST_DB ? 'set TEST_DATABASE_URL' : !BUILT ? 'run `npm run build` first' : false;
test('server: anyone at Yale can look, sign-ins become viewers, admins set roles', { skip: serverSkip }, async t => {
  await resetTestDatabase();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sussy-'));
  await fs.writeFile(path.join(dir, 'buildings.json'), JSON.stringify([{ id: '1', name: 'Sterling', lat: 41.3, lng: -72.9 }]));
  await fs.writeFile(path.join(dir, 'jwks.json'), JSON.stringify({ keys: [jwk] }));
  const base = await startServer(t, {
    DATA_DIR: dir, GOOGLE_CLIENT_ID: CLIENT_ID, PUBLIC_URL: 'https://map.example',
    GOOGLE_JWKS_FILE: path.join(dir, 'jwks.json'), ADMIN_EMAILS: 'boss@yale.edu', DATABASE_URL: TEST_DB,
  });

  const req = (p, o = {}) => fetch(base + p, { redirect: 'manual', ...o });
  const form = (p, fields, cookie) => req(p, {
    method: 'POST', body: new URLSearchParams(fields),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie && { Cookie: cookie }) },
  });
  const cookieOf = (res, name) => res.headers.getSetCookie().map(c => c.split(';')[0]).find(c => c.startsWith(name + '=') && c.length > name.length + 1);
  const as = cookie => (p, o = {}) => req(p, { ...o, headers: { Cookie: cookie, ...(o.headers || {}) } });
  const putJson = (who, p, body) => who(p, { method: 'PUT', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  const postAuth = (p, body) => req('/api/auth' + p, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', Origin: 'https://map.example' },
  });

  // The login page is only CAS: no passwords.
  const login = await (await req('/login')).text();
  assert.match(login, /href="\/auth\/google">\[sign in with CAS\]/);
  assert.doesNotMatch(login, /password/i);
  // Security headers on every response; the relay script is reachable signed out.
  for (const res of [await req('/login'), await req('/api/me'), await req('/relay.js')]) {
    const csp = res.headers.get('content-security-policy');
    assert.match(csp, /script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'(;|$)/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.equal(res.headers.get('strict-transport-security'), 'max-age=31536000');
  }
  // Next's own scripts carry the page's nonce.
  const nonce = /'nonce-([^']+)'/.exec((await req('/login')).headers.get('content-security-policy'))[1];
  assert.equal((await req('/relay.js')).status, 200);
  // No SUSSY_PASSPHRASE: no back door.
  assert.equal((await req('/sussylogin')).status, 404);
  assert.equal((await form('/sussylogin/enter', { passphrase: '' })).status, 404);
  assert.equal((await req('/api/me')).status, 401);
  assert.equal((await req('/')).headers.get('location'), '/login');
  assert.equal((await req('/auth/google')).status, 302);
  assert.ok(nonce);
  // The session secret was made and kept.
  assert.match(await fs.readFile(path.join(dir, 'session-secret'), 'utf8'), /^[0-9a-f]{64}\n$/);
  // Nobody can post an ID token straight at Better Auth, skipping state and nonce.
  assert.equal((await postAuth('/sign-in/social', { provider: 'google', idToken: { token: makeToken() } })).status, 404);

  async function signIn(email, tweak = {}) {
    const start = await req('/auth/google');
    assert.equal(start.status, 302);
    const loc = new URL(start.headers.get('location'));
    assert.equal(loc.searchParams.get('hd'), 'yale.edu');
    assert.equal(loc.searchParams.get('redirect_uri'), 'https://map.example/auth/google/callback');
    const oidc = cookieOf(start, 'map_oidc');
    assert.match(start.headers.get('set-cookie'), /Path=\/auth\/google; HttpOnly; SameSite=Lax/);
    const state = loc.searchParams.get('state');
    const idToken = makeToken({ email, sub: email, nonce: loc.searchParams.get('nonce'), ...tweak });
    // Google's cross-site POST: we only echo it back from our own page.
    const relay = await form('/auth/google/callback', { id_token: idToken, state });
    assert.equal(relay.status, 200);
    const relayHtml = await relay.text();
    assert.match(relayHtml, /action="\/auth\/google\/finish"/);
    assert.match(relayHtml, /<script nonce="[^"]+" src="\/relay\.js"><\/script>/);
    return form('/auth/google/finish', { id_token: idToken, state: tweak.state ?? state }, tweak.cookie ?? oidc);
  }

  // Admin from ADMIN_EMAILS gets in and can edit.
  const boss = await signIn('boss@yale.edu');
  assert.equal(boss.status, 302);
  assert.equal(boss.headers.get('location'), '/');
  const asBoss = as(sessionCookie(boss));
  assert.deepEqual(await (await asBoss('/api/me')).json(), { email: 'boss@yale.edu', role: 'admin', admin: true, editor: true });
  assert.equal((await putJson(asBoss, '/api/buildings/1/nickname', { nickname: 'the library' })).status, 200);
  // Signed in, the map page renders and the login page sends you to it.
  assert.equal((await asBoss('/')).status, 200);
  assert.equal((await asBoss('/login')).headers.get('location'), '/');

  // Anyone else at Yale gets in and can look, but not edit.
  const visitor = await signIn('visitor@yale.edu');
  assert.equal(visitor.status, 302);
  const asVisitor = as(sessionCookie(visitor));
  assert.deepEqual(await (await asVisitor('/api/me')).json(), { email: 'visitor@yale.edu', role: 'viewer', admin: false, editor: false });
  const seen = await (await asVisitor('/api/buildings')).json();
  assert.equal(seen.buildings[0].nickname, 'the library');
  assert.equal((await putJson(asVisitor, '/api/buildings/1/nickname', { nickname: 'mine' })).status, 403);
  assert.equal((await putJson(asVisitor, '/api/buildings/1/notes', { notes: 'hi', baseUpdatedAt: '' })).status, 403);
  assert.equal((await asVisitor('/api/users')).status, 403);

  // Non-Yale accounts, wrong state, missing cookie, a nonce from another sign-in: refused.
  assert.equal((await signIn('x@gmail.com', { hd: undefined })).headers.get('location'), '/login?e=google');
  assert.equal((await signIn('boss@yale.edu', { state: 'forged' })).headers.get('location'), '/login?e=expired');
  assert.equal((await signIn('boss@yale.edu', { cookie: '' })).headers.get('location'), '/login?e=expired');
  assert.equal((await signIn('boss@yale.edu', { nonce: 'replayed' })).headers.get('location'), '/login?e=google');

  // The visitor showed up in the list as a viewer.
  let list = (await (await asBoss('/api/users')).json()).users;
  assert.deepEqual(list.map(u => [u.email, u.role, u.fixed, u.addedBy]), [['boss@yale.edu', 'admin', true, 'signed in'], ['visitor@yale.edu', 'viewer', false, 'signed in']]);
  assert.ok(list[1].lastSignIn);

  // Admin makes the visitor an editor: now they can edit, but not manage people.
  const put = (who, body) => putJson(asBoss, `/api/users/${encodeURIComponent(who)}`, body);
  assert.equal((await put('Visitor@yale.edu', { role: 'editor' })).status, 200);
  assert.equal((await put('visitor@yale.edu', { role: 'owner' })).status, 400);
  assert.equal((await put('x@gmail.com', { role: 'editor' })).status, 400);
  assert.equal((await put('boss@yale.edu', { role: 'viewer' })).status, 400);
  assert.equal((await putJson(asVisitor, '/api/buildings/1/notes', { notes: 'quiet', baseUpdatedAt: '' })).status, 200);
  assert.equal((await asVisitor('/api/users')).status, 403);
  // Form posts can't hit the JSON API.
  assert.equal((await asBoss('/api/users/z%40yale.edu', { method: 'PUT', body: 'admin=true', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })).status, 415);

  // Admin, then back to viewer: they can't edit any more, but can still look.
  await put('visitor@yale.edu', { role: 'admin' });
  assert.deepEqual(await (await asVisitor('/api/me')).json(), { email: 'visitor@yale.edu', role: 'admin', admin: true, editor: true });
  await put('visitor@yale.edu', { role: 'viewer' });
  assert.equal((await putJson(asVisitor, '/api/buildings/1/nickname', { nickname: 'mine' })).status, 403);
  assert.equal((await asVisitor('/api/buildings')).status, 200);

  // Adding someone before they've signed in makes them whatever role is given.
  assert.equal((await put('later@yale.edu', { role: 'editor' })).status, 200);
  assert.equal((await signIn('later@yale.edu')).status, 302);
  const saved = (await (await asBoss('/api/users')).json()).users.find(u => u.email === 'later@yale.edu');
  assert.equal(saved.role, 'editor');
  assert.equal(saved.addedBy, 'boss@yale.edu');
  assert.ok(saved.lastSignIn);

  // Forgetting someone drops them from the list; signing in again brings them back as a viewer.
  assert.equal((await asBoss('/api/users/later%40yale.edu', { method: 'DELETE' })).status, 200);
  await signIn('later@yale.edu');
  list = (await (await asBoss('/api/users')).json()).users;
  assert.equal(list.find(u => u.email === 'later@yale.edu').role, 'viewer');

  // Forged session cookies are refused; logging out ends the session.
  const [name] = sessionCookie(boss).split('=');
  assert.equal((await req('/api/me', { headers: { Cookie: `${name}=forged.AAAA` } })).status, 401);
  const out = await asVisitor('/logout', { method: 'POST' });
  assert.equal(out.headers.get('location'), '/login');
  assert.equal((await asVisitor('/api/me')).status, 401);

  // No passwords: Better Auth's email sign-up and sign-in are off.
  const pw = { email: 'pw@yale.edu', password: 'long enough password', name: 'x' };
  assert.ok((await postAuth('/sign-up/email', pw)).status >= 400);
  assert.ok((await postAuth('/sign-in/email', pw)).status >= 400);
  assert.equal(sessionCookie(await postAuth('/sign-in/email', pw)), undefined);
});

test('server: refuses to start without GOOGLE_CLIENT_ID', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sussy-'));
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
    cwd: ROOT, env: { ...process.env, PORT: '0', DATA_DIR: dir, GOOGLE_CLIENT_ID: '' }, stdio: 'ignore',
  });
  assert.equal(await new Promise(r => srv.on('exit', r)), 1);
});

test('server: with a client secret, Better Auth runs the usual code flow', { skip: serverSkip }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sussy-'));
  const base = await startServer(t, {
    DATA_DIR: dir, GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: 'shh', PUBLIC_URL: 'https://map.example',
    DATABASE_URL: TEST_DB, BETTER_AUTH_SECRET: crypto.randomBytes(32).toString('hex'),
  });
  const start = await fetch(base + '/auth/google', { redirect: 'manual' });
  assert.equal(start.status, 302);
  const loc = new URL(start.headers.get('location'));
  assert.equal(loc.origin + loc.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(loc.searchParams.get('response_type'), 'code');
  assert.equal(loc.searchParams.get('hd'), 'yale.edu');
  assert.equal(loc.searchParams.get('redirect_uri'), 'https://map.example/api/auth/callback/google');
  assert.ok(loc.searchParams.get('state'));
  assert.ok(start.headers.getSetCookie().length, 'Better Auth keeps its state in a cookie');
  // Its callback is on, but a made-up code goes nowhere.
  const cb = await fetch(base + '/api/auth/callback/google?code=x&state=forged', { redirect: 'manual' });
  assert.equal(cb.status, 302);
  assert.doesNotMatch(cb.headers.getSetCookie().join(), /session_token=[^;]/);
  // Still no posting ID tokens straight at Better Auth.
  assert.equal((await fetch(base + '/api/auth/sign-in/social', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } })).status, 404);
});

test('server: /sussylogin lets a passphrase look, and only look', { skip: serverSkip }, async t => {
  await resetTestDatabase();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sussy-'));
  await fs.writeFile(path.join(dir, 'buildings.json'), JSON.stringify([{ id: '1', name: 'Sterling', lat: 41.3, lng: -72.9 }]));
  const base = await startServer(t, {
    DATA_DIR: dir, GOOGLE_CLIENT_ID: CLIENT_ID, PUBLIC_URL: 'https://map.example', DATABASE_URL: TEST_DB,
    SUSSY_PASSPHRASE: 'correct horse battery staple', ADMIN_EMAILS: 'boss@yale.edu',
  });
  const req = (p, o = {}) => fetch(base + p, { redirect: 'manual', ...o });
  const enter = passphrase => req('/sussylogin/enter', {
    method: 'POST', body: new URLSearchParams({ passphrase }),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });

  const page = await req('/sussylogin');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /name="passphrase"/);
  // Not linked from the sign-in page.
  assert.doesNotMatch(await (await req('/login')).text(), /sussylogin/);
  // Better Auth's own anonymous sign-in is off: the passphrase is the only way.
  assert.equal((await req('/api/auth/sign-in/anonymous', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } })).status, 404);

  const wrong = await enter('incorrect');
  assert.equal(wrong.status, 303);
  assert.equal(wrong.headers.get('location'), '/sussylogin?e=wrong');
  assert.equal(sessionCookie(wrong), undefined);

  const right = await enter('correct horse battery staple');
  assert.equal(right.headers.get('location'), '/');
  const cookie = sessionCookie(right);
  assert.ok(cookie);
  const as = (method, p, body) => req(p, {
    method, headers: { Cookie: cookie, ...(body && { 'Content-Type': 'application/json' }) }, body: body && JSON.stringify(body),
  });
  // Looks: the map and its data.
  assert.equal((await as('GET', '/')).status, 200);
  assert.equal((await (await as('GET', '/api/me')).json()).role, 'viewer');
  assert.equal((await (await as('GET', '/api/buildings')).json()).buildings[0].name, 'Sterling');
  // Changes nothing, and can't make anyone get email.
  assert.equal((await as('PUT', '/api/buildings/1/nickname', { nickname: 'x' })).status, 403);
  assert.equal((await as('PUT', '/api/buildings/1/notes', { notes: 'x', baseUpdatedAt: '' })).status, 403);
  assert.equal((await as('POST', '/api/groups', { name: 'g', members: ['a@yale.edu'] })).status, 403);
  assert.equal((await as('POST', '/api/visits', { buildingId: '1', start: new Date(Date.now() + 36e5), end: new Date(Date.now() + 72e5), groupIds: [] })).status, 403);
  assert.equal((await as('GET', '/api/users')).status, 403);
  // And doesn't show up in [people].
  const db = new pg.Client({ connectionString: TEST_DB });
  await db.connect();
  try { assert.equal((await db.query('SELECT count(*)::int AS n FROM users')).rows[0].n, 0); }
  finally { await db.end(); }
});
