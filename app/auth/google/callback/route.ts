// 2. Google posts the ID token here. That's a cross-site POST, so our
// SameSite=Lax cookie isn't sent with it: bounce the fields to step 3 from
// our own page, which is same-site, so the cookie comes along.
import { readText } from '@/lib/server';
import { barePage, escapeHtml } from '@/lib/bare-page';

export async function POST(req: Request) {
  const form = new URLSearchParams(await readText(req, 16 * 1024));
  const fields = ['id_token', 'state', 'error'].filter(k => form.has(k))
    .map(k => `<input type="hidden" name="${k}" value="${escapeHtml(form.get(k))}">`).join('');
  // proxy.ts made this request's nonce; the script must carry it to run.
  const nonce = escapeHtml(req.headers.get('x-nonce') || '');
  return barePage(200, `<form id="f" method="post" action="/auth/google/finish">${fields}
<noscript><button>[continue]</button></noscript></form>
<script nonce="${nonce}" src="/relay.js"></script>`);
}
