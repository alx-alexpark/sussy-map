// Runs once when the server starts (from instrumentation.ts): tables, building
// data, and the email and clean-up timers.
import * as config from './config';
import { ready, startTimers } from './server';

if (!config.GOOGLE_CLIENT_ID) {
  console.error('Set GOOGLE_CLIENT_ID to your Google OAuth client ID (see README), e.g.\n  GOOGLE_CLIENT_ID=123-abc.apps.googleusercontent.com npm start');
  process.exit(1);
}
await ready();
console.log(`Yale sign-in: ${config.GOOGLE_REDIRECT}, admins ${[...config.ADMIN_EMAILS].join(', ') || '(none)'}.`);
startTimers({ mailInServer: config.MAIL_IN_SERVER, smtpUrl: config.SMTP_URL, mailFrom: config.MAIL_FROM });
