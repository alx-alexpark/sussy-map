// Sign in with Google, limited to Yale accounts. Zero dependencies.
//
// Uses the OpenID Connect implicit flow with response_mode=form_post: Google
// posts a signed ID token straight back to us, so the server never has to call
// Google itself. All it needs is Google's public keys (JWKS) to check the
// signature. Those come either from a file that something else keeps fresh
// (GOOGLE_JWKS_FILE, used by the NixOS module, whose server has no network) or
// from Google directly.
//
// hd=yale.edu makes Google hand the login straight to Yale's CAS (Google
// federates yale.edu to CAS over SAML), so "sign in" lands on the NetID page.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);
const SKEW_SEC = 60;

export function authUrl({ clientId, redirectUri, state, nonce, domain }) {
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'id_token',
    response_mode: 'form_post',
    scope: 'openid email',
    state,
    nonce,
    hd: domain,
  });
  return `${GOOGLE_AUTH_URL}?${q}`;
}

// ---------- keys ----------
function parseJwks(text) {
  const jwks = JSON.parse(text);
  if (!Array.isArray(jwks?.keys)) throw new Error('JWKS has no keys');
  const keys = new Map();
  for (const k of jwks.keys) {
    if (k.kty !== 'RSA' || !k.kid || !k.n || !k.e) continue;
    if (k.use && k.use !== 'sig') continue;
    keys.set(k.kid, crypto.createPublicKey({ key: { kty: k.kty, n: k.n, e: k.e }, format: 'jwk' }));
  }
  if (!keys.size) throw new Error('JWKS has no usable RSA keys');
  return keys;
}

// Keys from a file, re-read whenever the file changes.
export function fileKeySource(file) {
  let mtime = 0, keys = null;
  return async function getKey(kid) {
    const st = await fs.stat(file).catch(() => null);
    if (!st) throw new Error(`No Google keys yet at ${file}`);
    if (st.mtimeMs !== mtime || !keys) {
      keys = parseJwks(await fs.readFile(file, 'utf8'));
      mtime = st.mtimeMs;
    }
    return keys.get(kid);
  };
}

// Keys fetched from Google, cached for as long as Google says (default 1h),
// and refetched (at most once a minute) when a token names a key we don't have.
export function httpKeySource(url = GOOGLE_JWKS_URL) {
  let keys = null, expires = 0, lastFetch = 0;
  async function refresh() {
    lastFetch = Date.now();
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Fetching Google keys: HTTP ${res.status}`);
    keys = parseJwks(await res.text());
    const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('cache-control') || '')?.[1] || 3600);
    expires = Date.now() + maxAge * 1000;
  }
  return async function getKey(kid) {
    if (!keys || Date.now() > expires) await refresh();
    if (!keys.has(kid) && Date.now() - lastFetch > 60e3) await refresh();
    return keys.get(kid);
  };
}

// ---------- ID token ----------
const b64json = s => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

// Checks everything about the token and returns the lowercased email, or throws.
export async function verifyIdToken(token, { getKey, clientId, nonce, domain, now = Date.now() }) {
  if (typeof token !== 'string') throw new Error('No ID token');
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Malformed ID token');
  const [h, p, s] = parts;
  let header, claims;
  try { header = b64json(h); claims = b64json(p); } catch { throw new Error('Malformed ID token'); }

  if (header.alg !== 'RS256') throw new Error(`Unexpected alg ${header.alg}`);
  const key = await getKey(header.kid);
  if (!key) throw new Error('Unknown signing key');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, Buffer.from(s, 'base64url'));
  if (!ok) throw new Error('Bad signature');

  const t = now / 1000;
  if (!ISSUERS.has(claims.iss)) throw new Error('Wrong issuer');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(clientId)) throw new Error('Wrong audience');
  if (aud.length > 1 && claims.azp !== clientId) throw new Error('Wrong authorized party');
  if (typeof claims.exp !== 'number' || claims.exp + SKEW_SEC < t) throw new Error('Token expired');
  if (typeof claims.iat !== 'number' || claims.iat - SKEW_SEC > t) throw new Error('Token from the future');
  if (!nonce || typeof claims.nonce !== 'string' || !safeEqual(claims.nonce, nonce)) throw new Error('Wrong nonce');
  if (claims.email_verified !== true && claims.email_verified !== 'true') throw new Error('Email not verified');
  // hd is only trustworthy here, inside the signed token, never from the request.
  if (claims.hd !== domain) throw new Error(`Not a ${domain} account`);
  const email = String(claims.email || '').toLowerCase();
  if (!email.endsWith('@' + domain)) throw new Error(`Not a ${domain} address`);
  return email;
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
