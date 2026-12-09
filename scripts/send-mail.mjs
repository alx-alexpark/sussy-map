// Sends the email waiting in the outbox, then exits. For setups where the
// server itself has no network (the NixOS module runs this every minute, with
// MAIL_IN_SERVER=0 on the server). Needs SMTP_URL, MAIL_FROM and the database
// settings (DATABASE_URL or PGHOST/PGDATABASE/...).
import { connect, migrate } from '../lib/db.js';
import { drainOutbox } from '../lib/mail.js';

const { SMTP_URL, MAIL_FROM } = process.env;
if (!SMTP_URL || !MAIL_FROM) {
  console.log('SMTP_URL or MAIL_FROM not set: nothing sent.');
  process.exit(0);
}
const pool = connect();
try {
  await migrate(pool);
  let total = 0, n;
  do total += n = await drainOutbox(pool, { smtpUrl: SMTP_URL, from: MAIL_FROM }); while (n > 0);
  if (total) console.log(`Sent ${total} email${total === 1 ? '' : 's'}.`);
} finally {
  await pool.end();
}
