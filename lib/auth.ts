// Better Auth: users and sessions, in the same Postgres as the map. Its tables
// ("user", "session", "account", "verification") sit beside the map's own; who
// may edit stays in the map's "users" table, keyed by email.
//
// The only way in is Yale sign-in (CAS, through Google, with hd=yale.edu), and
// only @yale.edu addresses get accounts. /auth/google starts it.
//  - With GOOGLE_CLIENT_SECRET: Better Auth's usual flow; Google sends people
//    back to /api/auth/callback/google with a code the server trades for tokens.
//  - Without it: Google posts a signed ID token back through the browser
//    (app/auth/google/*), lib/google.js checks it against Google's public keys,
//    and Better Auth's ID-token sign-in makes the session. The server never
//    calls Google, so it can run with no network at all (see the NixOS module).
//
// Plus a back door for showing the map to someone without a NetID: /sussylogin
// takes SUSSY_PASSPHRASE and makes an anonymous, view-only session (Better
// Auth's anonymous plugin, only ever called from that route).
import { betterAuth } from 'better-auth';
import { anonymous } from 'better-auth/plugins';
import { APIError } from 'better-auth/api';
import * as google from './google.js';
import * as db from './db.js';
import { pool } from './pool';
import {
  PUBLIC_URL, COOKIE_SECURE, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_DOMAIN, YALE_EMAIL, authSecret,
} from './config';

const getGoogleKey = process.env.GOOGLE_JWKS_FILE ? google.fileKeySource(process.env.GOOGLE_JWKS_FILE)
  : google.httpKeySource();

const notYale = () => new APIError('BAD_REQUEST', { message: 'Use your @yale.edu address' });

export const auth = betterAuth({
  appName: "a sussy baka's guide to yale",
  baseURL: PUBLIC_URL,
  secret: authSecret(),
  database: pool,
  trustedOrigins: [PUBLIC_URL],
  advanced: {
    cookiePrefix: 'map',
    useSecureCookies: COOKIE_SECURE,
  },
  session: {
    expiresIn: 30 * 86400, // 30 days, as before
  },

  // Yale sign-in only: no passwords.
  emailAndPassword: { enabled: false },

  plugins: [
    anonymous({
      emailDomainName: 'anonymous.invalid', // never a real inbox
      generateName: () => 'anonymous',
    }),
  ],

  socialProviders: {
    google: {
      clientId: GOOGLE_CLIENT_ID,
      // Without a real one, only the code exchange (switched off below) would use
      // it; any non-empty value stops Better Auth warning that it's missing.
      clientSecret: GOOGLE_CLIENT_SECRET || 'not-used',
      prompt: 'select_account',
      hd: GOOGLE_DOMAIN,
      // For the ID-token flow: every check (signature with Google's keys, issuer,
      // audience, expiry, nonce, email_verified, hd = yale.edu, the address) in
      // lib/google.js, with keys from GOOGLE_JWKS_FILE when there's no network.
      verifyIdToken: async (token, nonce) => {
        try {
          await google.verifyIdToken(token, { getKey: getGoogleKey, clientId: GOOGLE_CLIENT_ID, nonce, domain: GOOGLE_DOMAIN });
          return true;
        } catch (e) {
          console.warn('Yale sign-in failed:', (e as Error).message);
          return false;
        }
      },
      mapProfileToUser: profile => ({
        email: String(profile.email).toLowerCase(),
        name: profile.name || String(profile.email).split('@')[0],
      }),
    },
  },
  // Yale sign-in starts at /auth/google, which calls Better Auth from the
  // server, so nobody can post an ID token straight at Better Auth, skipping the
  // state and nonce that tie it to a browser. Without a client secret there's
  // no code to trade, so its callback is off too.
  // Anonymous sign-in, likewise, only after app/sussylogin checks the passphrase.
  disabledPaths: ['/sign-in/social', '/link-social', '/change-email',
    '/sign-in/anonymous', '/delete-anonymous-user',
    ...(GOOGLE_CLIENT_SECRET ? [] : ['/callback/google'])],

  databaseHooks: {
    user: {
      create: {
        before: async user => {
          const email = String(user.email || '').toLowerCase();
          if ((user as { isAnonymous?: boolean }).isAnonymous) return { data: user };
          if (!YALE_EMAIL.test(email) || email.length > 254) throw notYale();
          return { data: { ...user, email } };
        },
      },
      update: {
        before: async user => {
          if (user.email !== undefined && !YALE_EMAIL.test(String(user.email).toLowerCase())) throw notYale();
          return { data: user };
        },
      },
    },
    session: {
      create: {
        // Everyone who signs in with Yale shows up in [people], as a viewer
        // until an admin says otherwise. Anonymous viewers don't.
        after: async session => {
          const { rows } = await pool.query('SELECT email, "isAnonymous" FROM "user" WHERE id = $1', [session.userId]);
          if (rows[0] && !rows[0].isAnonymous) await db.recordSignIn(pool, rows[0].email);
        },
      },
    },
  },
});

export type Session = typeof auth.$Infer.Session;
