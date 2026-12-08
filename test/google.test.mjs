// npm test. Checks Yale sign-in with a locally made RSA key standing in for Google's.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { authUrl, verifyIdToken, fileKeySource } from '../google.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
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

// ---------- the whole flow, against a real server ----------
test('server: sign in, allowlist, admin API, revocation', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sussy-'));
  await fs.writeFile(path.join(dir, 'buildings.json'), '[]');
  await fs.writeFile(path.join(dir, 'jwks.json'), JSON.stringify({ keys: [jwk] }));
  const port = 4000 + Math.floor(Math.random() * 1000);
  const base = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: {
      ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir,
      MAP_PASSWORD: 'pw', GOOGLE_CLIENT_ID: CLIENT_ID, PUBLIC_URL: 'https://map.example',
      GOOGLE_JWKS_FILE: path.join(dir, 'jwks.json'), ADMIN_EMAILS: 'boss@yale.edu',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => srv.kill());
  await new Promise(r => srv.stdout.on('data', d => String(d).includes('Map running') && r()));

  const req = (p, o = {}) => fetch(base + p, { redirect: 'manual', ...o });
  const form = (p, fields, cookie) => req(p, {
    method: 'POST', body: new URLSearchParams(fields),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie && { Cookie: cookie }) },
  });
  const cookieOf = (res, name) => res.headers.getSetCookie().map(c => c.split(';')[0]).find(c => c.startsWith(name + '=') && c.length > name.length + 1);

  // Login page offers both.
  const login = await (await req('/login')).text();
  assert.match(login, /href="\/auth\/google">\[sign in with CAS\]/);
  assert.match(login, /name="password"/);

  async function signIn(email, tweak = {}) {
    const start = await req('/auth/google');
    assert.equal(start.status, 302);
    const loc = new URL(start.headers.get('location'));
    assert.equal(loc.searchParams.get('hd'), 'yale.edu');
    assert.equal(loc.searchParams.get('redirect_uri'), 'https://map.example/auth/google/callback');
    const oidc = cookieOf(start, 'map_oidc');
    assert.match(start.headers.get('set-cookie'), /Path=\/auth\/google; HttpOnly; SameSite=Lax/);
    const state = loc.searchParams.get('state');
    const idToken = makeToken({ email, nonce: loc.searchParams.get('nonce'), ...tweak });
    // Google's cross-site POST: we only echo it back from our own page.
    const relay = await form('/auth/google/callback', { id_token: idToken, state });
    assert.equal(relay.status, 200);
    assert.match(await relay.text(), /action="\/auth\/google\/finish"/);
    return form('/auth/google/finish', { id_token: idToken, state: tweak.state ?? state }, tweak.cookie ?? oidc);
  }

  // Admin from ADMIN_EMAILS gets in.
  const boss = await signIn('boss@yale.edu');
  assert.equal(boss.status, 302);
  assert.equal(boss.headers.get('location'), '/');
  const bossCookie = cookieOf(boss, 'map_session');
  assert.ok(bossCookie);
  const asBoss = (p, o = {}) => req(p, { ...o, headers: { Cookie: bossCookie, ...(o.headers || {}) } });
  assert.deepEqual(await (await asBoss('/api/me')).json(), { email: 'boss@yale.edu', admin: true });
  assert.equal((await asBoss('/api/buildings')).status, 200);

  // Someone not on the list is turned away, with no session.
  const stranger = await signIn('stranger@yale.edu');
  assert.equal(stranger.status, 403);
  assert.equal(cookieOf(stranger, 'map_session'), undefined);

  // Wrong state, missing cookie, a nonce from another sign-in: all refused.
  assert.equal((await signIn('boss@yale.edu', { state: 'forged' })).headers.get('location'), '/login?e=expired');
  assert.equal((await signIn('boss@yale.edu', { cookie: '' })).headers.get('location'), '/login?e=expired');
  assert.equal((await signIn('boss@yale.edu', { nonce: 'replayed' })).headers.get('location'), '/login?e=google');
  assert.equal((await signIn('boss@yale.edu', { hd: undefined })).headers.get('location'), '/login?e=google');

  // Admin adds the stranger; now they get in, but can't manage people.
  const put = (who, body) => asBoss(`/api/users/${encodeURIComponent(who)}`, {
    method: 'PUT', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
  });
  assert.equal((await put('Stranger@yale.edu', { admin: false })).status, 200);
  assert.equal((await put('x@gmail.com', {})).status, 400);
  assert.equal((await put('boss@yale.edu', { admin: false })).status, 400);
  const s2 = await signIn('stranger@yale.edu');
  assert.equal(s2.status, 302);
  const strangerCookie = cookieOf(s2, 'map_session');
  assert.equal((await req('/api/users', { headers: { Cookie: strangerCookie } })).status, 403);
  // Form posts can't hit the JSON API.
  assert.equal((await req('/api/users/z%40yale.edu', { method: 'PUT', body: 'admin=true', headers: { Cookie: bossCookie, 'Content-Type': 'application/x-www-form-urlencoded' } })).status, 415);

  // Make them admin, then remove them: their session stops working at once.
  await put('stranger@yale.edu', { admin: true });
  assert.deepEqual(await (await req('/api/me', { headers: { Cookie: strangerCookie } })).json(), { email: 'stranger@yale.edu', admin: true });
  const list = await (await asBoss('/api/users')).json();
  assert.deepEqual(list.users.map(u => [u.email, u.admin, u.fixed]), [['boss@yale.edu', true, true], ['stranger@yale.edu', true, false]]);
  assert.equal((await asBoss('/api/users/stranger%40yale.edu', { method: 'DELETE' })).status, 200);
  assert.equal((await req('/api/me', { headers: { Cookie: strangerCookie } })).status, 401);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'users.json'), 'utf8')), {});

  // The shared password still works, and isn't an admin.
  const pw = await form('/login', { password: 'pw' });
  const pwCookie = cookieOf(pw, 'map_session');
  assert.deepEqual(await (await req('/api/me', { headers: { Cookie: pwCookie } })).json(), { email: null, admin: false });
  assert.equal((await req('/api/users', { headers: { Cookie: pwCookie } })).status, 403);

  // A forged email session cookie is refused.
  const [exp] = bossCookie.split('=')[1].split('.');
  const forged = `map_session=${exp}.${Buffer.from('boss@yale.edu').toString('base64url')}.AAAA`;
  assert.equal((await req('/api/me', { headers: { Cookie: forged } })).status, 401);
});

test('server: Google off when GOOGLE_CLIENT_ID is unset', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sussy-'));
  const port = 5000 + Math.floor(Math.random() * 1000);
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir, MAP_PASSWORD: 'pw', GOOGLE_CLIENT_ID: '' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => srv.kill());
  await new Promise(r => srv.stdout.on('data', d => String(d).includes('Map running') && r()));
  const html = await (await fetch(`http://127.0.0.1:${port}/login`)).text();
  assert.doesNotMatch(html, /sign in/);
  assert.match(html, /name="password"/);
  assert.equal((await fetch(`http://127.0.0.1:${port}/auth/google`, { redirect: 'manual' })).status, 404);
});
