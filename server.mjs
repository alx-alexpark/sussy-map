// Runs the built app (`npm run build` first): `next start`, plus what this
// site needs from a server: HOST, and systemd socket activation, where systemd
// opens the socket and passes it as fd 3, so the service itself can run with no
// network access at all (see the NixOS module in flake.nix).
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import next from 'next';

if (!process.env.GOOGLE_CLIENT_ID) {
  console.error('Set GOOGLE_CLIENT_ID to your Google OAuth client ID (see README), e.g.\n  GOOGLE_CLIENT_ID=123-abc.apps.googleusercontent.com npm start');
  process.exit(1);
}
process.env.NODE_ENV ??= 'production';
process.env.NEXT_TELEMETRY_DISABLED ??= '1';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || undefined; // e.g. 127.0.0.1 behind a reverse proxy

const app = next({ dev: false, dir: ROOT });
await app.prepare();
const handle = app.getRequestHandler();
const server = http.createServer((req, res) => handle(req, res));

if (process.env.LISTEN_FDS && Number(process.env.LISTEN_PID) === process.pid) {
  server.listen({ fd: 3 }, () => console.log('Map running on the socket from systemd'));
} else {
  server.listen(PORT, HOST, () => console.log(`Map running at http://${HOST || 'localhost'}:${PORT}`));
}
