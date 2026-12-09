// One Postgres pool per process, shared by Better Auth and the map's own tables.
// Next may load this module more than once (instrumentation, each route), so it
// lives on globalThis.
import type pg from 'pg';
import * as db from './db.js';
import { drainOutbox } from './mail.js';
import { SMTP_URL, MAIL_FROM, MAIL_IN_SERVER } from './config';

type Shared = { pool?: pg.Pool; draining?: boolean };
const shared = ((globalThis as { __sussyMap?: Shared }).__sussyMap ??= {});

export const pool: pg.Pool = (shared.pool ??= db.connect());

// Sends what's waiting in the outbox, unless another call already is (or
// scripts/send-mail.mjs does the sending: MAIL_IN_SERVER=0).
export async function sendQueuedMail() {
  if (!SMTP_URL || !MAIL_IN_SERVER || shared.draining) return;
  shared.draining = true;
  try { await drainOutbox(pool, { smtpUrl: SMTP_URL, from: MAIL_FROM }); }
  catch (e) { console.error('sending mail:', (e as Error).message); }
  finally { shared.draining = false; }
}
