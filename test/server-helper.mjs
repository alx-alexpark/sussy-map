// Starts the built app (server.mjs) for a test. Needs `npm run build` first.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BUILT = fs.existsSync(path.join(ROOT, '.next', 'BUILD_ID'));

export async function startServer(t, env) {
  const port = 4000 + Math.floor(Math.random() * 2000);
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
    cwd: ROOT,
    // Empty values win over the developer's .env, which Next would otherwise read.
    env: { ...process.env, BETTER_AUTH_SECRET: '', SESSION_SECRET: '', SMTP_URL: '', ...env, PORT: String(port), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => srv.kill());
  await new Promise((resolve, reject) => {
    srv.stdout.on('data', d => String(d).includes('Map running') && resolve());
    srv.on('exit', code => reject(new Error(`server exited with ${code}`)));
  });
  return `http://127.0.0.1:${port}`;
}

// The Better Auth session cookie ("name=value"), from a response's Set-Cookie.
export const sessionCookie = res => res.headers.getSetCookie().map(c => c.split(';')[0])
  .find(c => /session_token=./.test(c));
