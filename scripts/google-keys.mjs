// Saves Google's public sign-in keys to DATA_DIR/google-jwks.json, for a server
// that has no network of its own (the NixOS module runs this hourly). The
// server re-reads the file whenever it changes.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { GOOGLE_JWKS_URL } from '../lib/google.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const OUT = path.join(DATA_DIR, 'google-jwks.json');

const res = await fetch(GOOGLE_JWKS_URL);
if (!res.ok) throw new Error(`HTTP ${res.status} from ${GOOGLE_JWKS_URL}`);
const jwks = await res.json();
// Only keep what the server needs, and make sure every key parses.
const keys = (jwks.keys || []).filter(k => k.kty === 'RSA' && k.kid && k.n && k.e)
  .map(({ kty, kid, n, e, alg, use }) => ({ kty, kid, n, e, alg, use }));
for (const k of keys) crypto.createPublicKey({ key: { kty: k.kty, n: k.n, e: k.e }, format: 'jwk' });
if (!keys.length) throw new Error('Google returned no RSA keys');

await fs.mkdir(DATA_DIR, { recursive: true });
const tmp = OUT + '.tmp';
await fs.writeFile(tmp, JSON.stringify({ keys }, null, 2));
await fs.rename(tmp, OUT);
console.log(`Saved ${keys.length} Google keys (${keys.map(k => k.kid).join(', ')}) to ${OUT}`);
