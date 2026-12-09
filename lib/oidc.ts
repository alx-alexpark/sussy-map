// Ties a Google sign-in to the browser that started it: a random state and
// nonce, signed, in a cookie that lives 10 minutes and only goes to /auth/google.
import crypto from 'node:crypto';
import { authSecret, COOKIE_SECURE } from './config';

export const OIDC_COOKIE = 'map_oidc';
const sign = (v: string) => crypto.createHmac('sha256', authSecret()).update('oidc.' + v).digest('base64url');

export function safeEqual(a: unknown, b: unknown) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function newOidc() {
  const state = crypto.randomBytes(16).toString('base64url');
  const nonce = crypto.randomBytes(16).toString('base64url');
  const exp = String(Date.now() + 10 * 60e3);
  return { state, nonce, cookie: oidcCookie(`${state}.${nonce}.${exp}.${sign(`${state}.${nonce}.${exp}`)}`, 600) };
}

export function oidcCookie(value: string, maxAgeSec: number) {
  return `${OIDC_COOKIE}=${value}; Path=/auth/google; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}` +
    (COOKIE_SECURE ? '; Secure' : '');
}

export function readOidc(cookieHeader: string | null) {
  const v = (cookieHeader || '').split(';').map(c => c.trim().split('='))
    .find(([k]) => k === OIDC_COOKIE)?.slice(1).join('=');
  const [state, nonce, exp, sig] = (v || '').split('.');
  if (!sig || !safeEqual(sig, sign(`${state}.${nonce}.${exp}`)) || !(Number(exp) > Date.now())) return null;
  return { state, nonce };
}
