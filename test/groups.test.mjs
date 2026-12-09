// Groups, plans ("i'll be at <building> from .. to .."), their emails, and the
// move from JSON files to Postgres. A fake SMTP server catches the email.
//   TEST_DATABASE_URL=postgres://... npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildMessage, sendMail } from '../mail.js';
import { resetTestDatabase, TEST_DB } from './db-helper.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
function idToken(email, nonce) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' });
  const p = b64({ iss: 'https://accounts.google.com', aud: CLIENT_ID, sub: email, email, email_verified: true, hd: 'yale.edu', nonce, iat: now, exp: now + 3600 });
  return `${h}.${p}.${crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url')}`;
}

// A tiny SMTP server: says yes to everything and keeps each message.
function fakeSmtp() {
  const got = [];
  const server = net.createServer(sock => {
    sock.setEncoding('utf8');
    let buf = '', data = null, msg = {};
    sock.write('220 fake ESMTP\r\n');
    sock.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (data !== null) {
          if (line === '.') { got.push({ ...msg, data: data.join('\r\n') }); data = null; msg = {}; sock.write('250 ok\r\n'); }
          else data.push(line);
          continue;
        }
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === 'EHLO') sock.write('250-fake\r\n250 AUTH PLAIN\r\n');
        else if (verb === 'AUTH') { msg.auth = Buffer.from(line.split(' ')[2], 'base64').toString(); sock.write('235 ok\r\n'); }
        else if (verb === 'MAIL') { msg.from = line; sock.write('250 ok\r\n'); }
        else if (verb === 'RCPT') {
          msg.to = /<(.*)>/.exec(line)[1];
          sock.write(msg.to.startsWith('bounce') ? '550 no such user\r\n' : '250 ok\r\n');
        }
        else if (verb === 'DATA') { data = []; sock.write('354 go\r\n'); }
        else if (verb === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); }
        else sock.write('250 ok\r\n');
      }
    });
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ got, port: server.address().port, close: () => server.close() })));
}
const bodyOf = m => Buffer.from(m.data.split('\r\n\r\n').slice(1).join('').replace(/\r\n/g, ''), 'base64').toString();
const header = (m, name) => new RegExp(`^${name}: (.*)$`, 'mi').exec(m.data)?.[1];
const until = async (cond, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 50))) if (cond()) return;
  throw new Error('timed out waiting');
};

test('sendMail talks SMTP, and refuses plain text to a remote host without STARTTLS', async () => {
  const smtp = await fakeSmtp();
  try {
    await sendMail(`smtp://me%40x.com:p%40ss@127.0.0.1:${smtp.port}`, { from: 'Map <map@x.com>', to: 'a@yale.edu', subject: 'héllo', text: 'line 1\n.line 2' });
    assert.equal(smtp.got.length, 1);
    assert.equal(smtp.got[0].to, 'a@yale.edu');
    assert.equal(smtp.got[0].auth, '\0me@x.com\0p@ss');
    assert.match(smtp.got[0].from, /<map@x\.com>/);
    assert.equal(header(smtp.got[0], 'Subject'), `=?UTF-8?B?${Buffer.from('héllo').toString('base64')}?=`);
    assert.equal(bodyOf(smtp.got[0]), 'line 1\r\n.line 2');
    await assert.rejects(sendMail(`smtp://127.0.0.1:${smtp.port}`, { from: 'map@x.com', to: 'bounce@yale.edu', subject: 's', text: 't' }),
      e => e.permanent === true);
  } finally { smtp.close(); }
  // No line breaks get into headers.
  const msg = buildMessage({ from: 'a@x.com', to: 'b@yale.edu', subject: 'hi\r\nBcc: evil@x.com', text: 'x' });
  assert.doesNotMatch(msg, /^Bcc:/m);
});

test('server: groups, plans, and the emails they send', { skip: !TEST_DB && 'set TEST_DATABASE_URL' }, async t => {
  await resetTestDatabase();
  const smtp = await fakeSmtp();
  t.after(() => smtp.close());
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sussy-'));
  await fs.writeFile(path.join(dir, 'buildings.json'), JSON.stringify([
    { id: '1', name: 'Sterling Memorial Library', lat: 41.3, lng: -72.9 },
    { id: '2', name: 'Bass Library', lat: 41.3, lng: -72.9 },
  ]));
  // Data from before Postgres comes along.
  await fs.writeFile(path.join(dir, 'edits.json'), JSON.stringify({ 1: { nickname: 'SML', notes: 'quiet', notesUpdatedAt: '2026-01-01T00:00:00.000Z' } }));
  await fs.writeFile(path.join(dir, 'users.json'), JSON.stringify({ 'ed@yale.edu': { role: 'editor', addedBy: 'boss@yale.edu', addedAt: '2026-01-01T00:00:00.000Z' } }));
  await fs.writeFile(path.join(dir, 'jwks.json'), JSON.stringify({ keys: [jwk] }));
  const port = 5000 + Math.floor(Math.random() * 1000);
  const base = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: {
      ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir, SESSION_SECRET: 's',
      GOOGLE_CLIENT_ID: CLIENT_ID, PUBLIC_URL: 'https://map.example', GOOGLE_JWKS_FILE: path.join(dir, 'jwks.json'),
      ADMIN_EMAILS: 'boss@yale.edu', DATABASE_URL: TEST_DB,
      SMTP_URL: `smtp://127.0.0.1:${smtp.port}`, MAIL_FROM: 'Sussy Map <map@example.com>',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => srv.kill());
  await new Promise(r => srv.stdout.on('data', d => String(d).includes('Map running') && r()));

  async function signIn(email) {
    const start = await fetch(base + '/auth/google', { redirect: 'manual' });
    const loc = new URL(start.headers.get('location'));
    const oidc = start.headers.getSetCookie()[0].split(';')[0];
    const res = await fetch(base + '/auth/google/finish', {
      method: 'POST', redirect: 'manual',
      body: new URLSearchParams({ id_token: idToken(email, loc.searchParams.get('nonce')), state: loc.searchParams.get('state') }),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: oidc },
    });
    const cookie = res.headers.getSetCookie().map(c => c.split(';')[0]).find(c => /^map_session=./.test(c));
    return async (method, p, body) => {
      const r = await fetch(base + p, {
        method, headers: { Cookie: cookie, ...(body && { 'Content-Type': 'application/json' }) },
        body: body && JSON.stringify(body),
      });
      return { status: r.status, ...await r.json() };
    };
  }
  const ann = await signIn('ann@yale.edu');
  const bo = await signIn('bo@yale.edu');
  const cy = await signIn('cy@yale.edu');
  const ed = await signIn('ed@yale.edu');

  // The JSON files were imported, and moved aside so it only happens once.
  assert.equal((await ann('GET', '/api/buildings')).buildings[0].nickname, 'SML');
  assert.equal((await ed('GET', '/api/me')).role, 'editor');
  await assert.rejects(fs.access(path.join(dir, 'edits.json')));
  await fs.access(path.join(dir, 'edits.json.imported'));
  // Notes still refuse to overwrite someone else's newer save.
  assert.equal((await ed('PUT', '/api/buildings/1/notes', { notes: 'x', baseUpdatedAt: 'old' })).status, 409);
  const saved = await ed('PUT', '/api/buildings/1/notes', { notes: 'louder', baseUpdatedAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(saved.status, 200);
  assert.equal((await ed('PUT', '/api/buildings/2/notes', { notes: 'new', baseUpdatedAt: '' })).status, 200);
  assert.equal((await ed('PUT', '/api/buildings/2/notes', { notes: 'again', baseUpdatedAt: '' })).status, 409);

  // Ann makes a group with Bo: Bo is in right away and gets told by email.
  let r = await ann('POST', '/api/groups', { name: '  suite\n mates ', members: ['BO@yale.edu', 'ann@yale.edu'] });
  assert.equal(r.status, 201);
  assert.deepEqual(r.added, ['bo@yale.edu']);
  assert.deepEqual(r.groups.map(g => [g.name, g.mine, g.members]), [['suite mates', true, ['ann@yale.edu', 'bo@yale.edu']]]);
  const suite = r.id;
  await until(() => smtp.got.length === 1);
  assert.equal(smtp.got[0].to, 'bo@yale.edu');
  assert.match(bodyOf(smtp.got[0]), /ann@yale\.edu added you to the group "suite mates"/);
  assert.match(bodyOf(smtp.got[0]), /https:\/\/map\.example\/#groups/);
  assert.equal((await bo('GET', '/api/groups')).groups[0].mine, false);
  // Only Yale addresses; not into groups you aren't in.
  assert.equal((await ann('POST', '/api/groups', { name: 'x', members: ['a@gmail.com'] })).status, 400);
  assert.equal((await ann('POST', '/api/groups', { name: '', members: [] })).status, 400);
  assert.equal((await cy('POST', `/api/groups/${suite}/members`, { emails: ['cy@yale.edu'] })).status, 404);
  assert.equal((await cy('GET', '/api/groups')).groups.length, 0);
  // Any member can add people. A second group of Ann's, just with Cy.
  assert.deepEqual((await bo('POST', `/api/groups/${suite}/members`, { emails: ['ed@yale.edu'] })).added, ['ed@yale.edu']);
  const club = (await ann('POST', '/api/groups', { name: 'club', members: ['cy@yale.edu'] })).id;
  await until(() => smtp.got.length === 3);

  // A plan shared with both groups: everyone but Ann hears about it, once each.
  const start = new Date(Date.now() + 3600e3), end = new Date(Date.now() + 2 * 3600e3);
  r = await ann('POST', '/api/visits', { buildingId: '1', start, end, note: 'come say hi', groupIds: [suite, club] });
  assert.equal(r.status, 201);
  assert.deepEqual(r.emailed, ['bo@yale.edu', 'cy@yale.edu', 'ed@yale.edu']);
  assert.deepEqual(r.visit.groups, ['club', 'suite mates']);
  await until(() => smtp.got.length === 6);
  const planMail = smtp.got.slice(3);
  assert.deepEqual(planMail.map(m => m.to).sort(), ['bo@yale.edu', 'cy@yale.edu', 'ed@yale.edu']);
  assert.match(header(planMail[0], 'Subject'), /^ann@yale\.edu will be at SML \(Sterling Memorial Library\)/);
  assert.match(bodyOf(planMail[0]), /"come say hi"/);
  assert.match(bodyOf(planMail[0]), /https:\/\/map\.example\/#b=1/);
  assert.equal(header(planMail[0], 'From'), 'Sussy Map <map@example.com>');

  // Everyone in either group sees it; each sees only the group names they share.
  const seen = async who => (await who('GET', '/api/visits')).visits;
  assert.deepEqual((await seen(bo)).map(v => [v.owner, v.buildingId, v.groups, v.mine]), [['ann@yale.edu', '1', ['suite mates'], false]]);
  assert.deepEqual((await seen(cy))[0].groups, ['club']);
  // A plan shared with nobody: only Ann sees it, and no email.
  r = await ann('POST', '/api/visits', { buildingId: '2', start, end, groupIds: [] });
  assert.deepEqual(r.emailed, []);
  assert.equal((await seen(ann)).length, 2);
  assert.equal((await seen(bo)).length, 1);

  // Bad plans.
  const bad = body => ann('POST', '/api/visits', { buildingId: '1', start, end, groupIds: [], ...body });
  assert.equal((await bad({ buildingId: 'nope' })).status, 400);
  assert.equal((await bad({ end: start })).status, 400);
  assert.equal((await bad({ start: new Date(Date.now() - 3 * 3600e3), end: new Date(Date.now() - 3600e3) })).status, 400);
  assert.equal((await bad({ end: new Date(+start + 25 * 3600e3) })).status, 400);
  assert.equal((await bad({ groupIds: ['999999'] })).status, 400);
  assert.equal((await cy('POST', '/api/visits', { buildingId: '1', start, end, groupIds: [suite] })).status, 400);

  // Leaving a group: Cy stops seeing Ann's plan. Only the creator removes others.
  assert.equal((await bo('DELETE', `/api/groups/${suite}/members/ed%40yale.edu`)).status, 403);
  assert.equal((await cy('DELETE', `/api/groups/${club}/members/cy%40yale.edu`)).status, 200);
  assert.equal((await seen(cy)).length, 0);
  assert.equal((await ann('DELETE', `/api/groups/${suite}/members/ed%40yale.edu`)).status, 200);
  assert.equal((await seen(ed)).length, 0);
  assert.equal((await bo('PATCH', `/api/groups/${suite}`, { name: 'mine now' })).status, 403);
  assert.equal((await ann('PATCH', `/api/groups/${suite}`, { name: 'the suite' })).groups.find(g => g.id === suite).name, 'the suite');

  // Cancelling: only your own.
  const plan = (await seen(bo))[0];
  assert.equal((await bo('DELETE', `/api/visits/${plan.id}`)).status, 404);
  assert.equal((await ann('DELETE', `/api/visits/${plan.id}`)).status, 200);
  assert.equal((await seen(bo)).length, 0);

  // Deleting a group is the creator's call.
  assert.equal((await bo('DELETE', `/api/groups/${suite}`)).status, 403);
  assert.equal((await ann('DELETE', `/api/groups/${suite}`)).status, 200);
  assert.equal((await bo('GET', '/api/groups')).groups.length, 0);

  // A bounced address is given up on, not retried forever.
  await ann('POST', '/api/groups', { name: 'b', members: ['bounce@yale.edu'] });
  await new Promise(r => setTimeout(r, 300));
  assert.equal(smtp.got.filter(m => m.to === 'bounce@yale.edu').length, 0);
});
