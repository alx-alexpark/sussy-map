// Settings, all from the environment (see the README). Read at run time, never
// baked into the build, so one build works anywhere.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const ROOT = process.cwd();
export const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
export const BUILDINGS_FILE = path.join(DATA_DIR, 'buildings.json');

export const PORT = Number(process.env.PORT || 3000);
// Where people reach the site; Google sends them back to PUBLIC_URL/auth/google/callback.
export const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.BETTER_AUTH_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
export const COOKIE_SECURE = process.env.COOKIE_SECURE === '1' || PUBLIC_URL.startsWith('https://');

// Yale sign-in through Google. With a client secret, Better Auth's usual flow
// (the server trades a code for tokens, so it needs to reach Google). Without
// one, Google posts a signed ID token through the browser and the server never
// calls Google (see lib/auth.ts): that's how the NixOS module, which has no
// network, runs it.
export const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
export const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
export const GOOGLE_DOMAIN = 'yale.edu';
export const GOOGLE_REDIRECT = PUBLIC_URL + (GOOGLE_CLIENT_SECRET ? '/api/auth/callback/google' : '/auth/google/callback');

// Admins can always edit and manage who else can. More can be added in the app.
export const ADMIN_EMAILS = new Set((process.env.ADMIN_EMAILS ?? 'a.x.park@yale.edu')
  .split(/[\s,]+/).map(e => e.trim().toLowerCase()).filter(Boolean));
// /sussylogin: this passphrase gets an anonymous, view-only session. Unset, the
// page doesn't exist.
export const SUSSY_PASSPHRASE = process.env.SUSSY_PASSPHRASE || '';
export const YALE_EMAIL = /^[a-z0-9._%+-]+@yale\.edu$/;
export const ROLES = ['viewer', 'editor', 'admin'] as const;
export type Role = typeof ROLES[number];

// Email: queued in Postgres, sent over SMTP_URL (see lib/mail.js). With
// MAIL_IN_SERVER=0 the server only queues, and scripts/send-mail.mjs sends.
export const SMTP_URL = process.env.SMTP_URL || '';
export const MAIL_FROM = process.env.MAIL_FROM || '';
export const MAIL_IN_SERVER = process.env.MAIL_IN_SERVER !== '0';

// Per person per day, so nobody can use the map to spam Yale inboxes.
export const MAX_VISITS_PER_DAY = 30;
export const MAX_ADDS_PER_DAY = 100;
export const TZ = 'America/New_York';

// Signs sessions and Better Auth's other tokens: BETTER_AUTH_SECRET, or
// SESSION_SECRET (the old name), or one made once and kept in
// DATA_DIR/session-secret. Changing it signs everyone out.
export function authSecret(): string {
  const fromEnv = process.env.BETTER_AUTH_SECRET || process.env.SESSION_SECRET;
  if (fromEnv) return fromEnv;
  // `next build` loads this module to look at the routes; it signs nothing.
  if (process.env.NEXT_PHASE === 'phase-production-build') return 'build-time-placeholder-never-used-to-sign-anything';
  const file = path.join(DATA_DIR, 'session-secret');
  try { return fs.readFileSync(file, 'utf8').trim(); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const secret = crypto.randomBytes(32).toString('hex');
  try { fs.writeFileSync(file, secret + '\n', { mode: 0o600, flag: 'wx' }); }
  catch (e) {
    // Another worker made it first: use theirs.
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return fs.readFileSync(file, 'utf8').trim();
    throw e;
  }
  return secret;
}
