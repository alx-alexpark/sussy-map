// Sends the email queued in the outbox table, over SMTP. No dependencies.
//
// SMTP_URL says where and how:
//   smtps://user:pass@smtp.example.com:465     TLS from the start
//   smtp://user:pass@smtp.example.com:587      plain, then STARTTLS (required)
//   smtp://localhost:25                        local relay: no TLS, no login
// MAIL_FROM is the From address, e.g. "Sussy Map <map@example.com>".
import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';
import crypto from 'node:crypto';

const LOCAL = new Set(['localhost', '127.0.0.1', '::1']);

// One reply (possibly multi-line, "250-...\r\n250 ...\r\n") at a time.
function replies(socket) {
  let buf = '', waiting = null, lines = [], failed = null;
  const queue = [];
  const deliver = r => waiting ? (waiting.resolve(r), waiting = null) : queue.push(r);
  const onData = d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      lines.push(line);
      if (/^\d{3}(?!-)/.test(line)) { deliver({ code: Number(line.slice(0, 3)), text: lines.join('\n') }); lines = []; }
    }
  };
  const onEnd = e => { failed = e || new Error('SMTP connection closed'); if (waiting) waiting.reject(failed), waiting = null; };
  socket.setEncoding('utf8');
  socket.on('data', onData);
  socket.on('error', onEnd);
  socket.on('close', () => onEnd());
  return {
    next: () => queue.length ? Promise.resolve(queue.shift())
      : failed ? Promise.reject(failed) : new Promise((resolve, reject) => { waiting = { resolve, reject }; }),
    detach: () => { socket.off('data', onData); socket.off('error', onEnd); socket.removeAllListeners('close'); },
  };
}

// Text email bodies: lines as CRLF, a leading dot doubled.
const dotStuff = s => s.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
// Header values: no line breaks; non-ASCII as a MIME encoded word.
const header = s => {
  s = String(s).replace(/[\r\n]+/g, ' ');
  return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`;
};
const bareAddress = from => (/<([^>]+)>/.exec(from)?.[1] || from).trim();

export function buildMessage({ from, to, subject, text, date = new Date() }) {
  const domain = bareAddress(from).split('@')[1] || 'localhost';
  return [
    `From: ${header(from)}`,
    `To: ${header(to)}`,
    `Subject: ${header(subject)}`,
    `Date: ${date.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(text.replace(/\r?\n/g, '\r\n')).toString('base64').replace(/.{76}/g, '$&\r\n'),
  ].join('\r\n');
}

// Sends one email. Throws with .permanent = true when the server said 5xx.
export async function sendMail(smtpUrl, { from, to, subject, text }, { timeoutMs = 20000, tlsOptions = {} } = {}) {
  const u = new URL(smtpUrl);
  const implicitTls = u.protocol === 'smtps:';
  if (!implicitTls && u.protocol !== 'smtp:') throw new Error('SMTP_URL must start with smtp:// or smtps://');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port || (implicitTls ? 465 : 587));
  const user = decodeURIComponent(u.username), pass = decodeURIComponent(u.password);

  let socket = await new Promise((resolve, reject) => {
    const s = implicitTls ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, ...tlsOptions })
      : net.connect({ host, port });
    s.once(implicitTls ? 'secureConnect' : 'connect', () => resolve(s));
    s.once('error', reject);
  });
  socket.setTimeout(timeoutMs, () => socket.destroy(new Error('SMTP timed out')));
  let r = replies(socket);
  const expect = async (ok, what) => {
    const res = await r.next();
    if (!ok.includes(res.code)) {
      throw Object.assign(new Error(`SMTP ${what}: ${res.text}`), { permanent: res.code >= 500 && res.code < 600 });
    }
    return res;
  };
  const cmd = (line, ok, what = line.split(' ')[0]) => { socket.write(line + '\r\n'); return expect(ok, what); };
  const helo = os.hostname().replace(/[^a-zA-Z0-9.-]/g, '') || 'localhost';

  try {
    await expect([220], 'greeting');
    let ehlo = await cmd(`EHLO ${helo}`, [250]);
    if (!implicitTls) {
      if (/^250[- ]STARTTLS\b/im.test(ehlo.text)) {
        await cmd('STARTTLS', [220]);
        r.detach();
        socket = await new Promise((resolve, reject) => {
          const s = tls.connect({ socket, servername: net.isIP(host) ? undefined : host, ...tlsOptions });
          s.once('secureConnect', () => resolve(s));
          s.once('error', reject);
        });
        socket.setTimeout(timeoutMs, () => socket.destroy(new Error('SMTP timed out')));
        r = replies(socket);
        ehlo = await cmd(`EHLO ${helo}`, [250]);
      } else if (!LOCAL.has(host)) {
        throw new Error(`${host} doesn't offer STARTTLS; refusing to send in the clear`);
      }
    }
    if (user) {
      const plain = Buffer.from(`\0${user}\0${pass}`).toString('base64');
      await cmd(`AUTH PLAIN ${plain}`, [235], 'AUTH');
    }
    await cmd(`MAIL FROM:<${bareAddress(from)}>`, [250]);
    await cmd(`RCPT TO:<${bareAddress(to)}>`, [250, 251]);
    await cmd('DATA', [354]);
    socket.write(dotStuff(buildMessage({ from, to, subject, text })) + '\r\n.\r\n');
    await expect([250], 'message');
    socket.write('QUIT\r\n');
  } finally {
    socket.end();
  }
}

// Sends what's due in the outbox. Safe to run from several places at once:
// each row is claimed with SKIP LOCKED. Retries with backoff, gives up after
// 8 tries or on a 5xx. Returns how many went out.
/** @param {{ smtpUrl: string, from: string, send?: typeof sendMail, limit?: number }} opts */
export async function drainOutbox(pool, { smtpUrl, from, send = sendMail, limit = 50 }) {
  let sent = 0;
  for (let i = 0; i < limit; i++) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const { rows: [m] } = await c.query(`SELECT * FROM outbox WHERE sent_at IS NULL AND next_try <= now()
        ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`);
      if (!m) { await c.query('COMMIT'); break; }
      try {
        await send(smtpUrl, { from, to: m.to_email, subject: m.subject, text: m.body });
        await c.query('UPDATE outbox SET sent_at = now(), attempts = attempts + 1, last_error = NULL WHERE id = $1', [m.id]);
        sent++;
      } catch (e) {
        const attempts = m.attempts + 1;
        const giveUp = e.permanent || attempts >= 8;
        // 1, 2, 4, ... minutes; a row we gave up on is left with next_try far away.
        const wait = giveUp ? '100 years' : `${2 ** (attempts - 1)} minutes`;
        await c.query(`UPDATE outbox SET attempts = $2, last_error = $3, next_try = now() + $4::interval WHERE id = $1`,
          [m.id, attempts, String(e.message).slice(0, 500), wait]);
        console.warn(`mail to ${m.to_email} failed (try ${attempts}${giveUp ? ', giving up' : ''}): ${e.message}`);
      }
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
    finally { c.release(); }
  }
  return sent;
}
