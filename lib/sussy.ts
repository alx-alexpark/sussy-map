// The /sussylogin passphrase check, slowed down so it can't be guessed: a
// second's wait on every wrong try, and at most 10 wrong tries a minute across
// everyone (per server process). Pick a long passphrase anyway.
import { safeEqual } from './oidc';
import { SUSSY_PASSPHRASE } from './config';

const WINDOW_MS = 60e3, MAX_WRONG = 10;
const shared = ((globalThis as { __sussyLogin?: { wrong: number[] } }).__sussyLogin ??= { wrong: [] });

export type Check = 'ok' | 'wrong' | 'slow-down';
export async function checkPassphrase(given: string): Promise<Check> {
  if (!SUSSY_PASSPHRASE) return 'wrong';
  const now = Date.now();
  shared.wrong = shared.wrong.filter(t => now - t < WINDOW_MS);
  if (shared.wrong.length >= MAX_WRONG) return 'slow-down';
  if (safeEqual(given, SUSSY_PASSPHRASE)) return 'ok';
  shared.wrong.push(now);
  await new Promise(r => setTimeout(r, 1000));
  return 'wrong';
}
