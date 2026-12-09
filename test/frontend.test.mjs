// Front-end safety checks that run without a browser: the markdown renderer and
// HTML escaper, and that no user text reaches an HTML sink raw.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderMarkdown, escapeHtml } from '../lib/markdown.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('escapeHtml leaves no markup', () => {
  assert.equal(escapeHtml(`<img src=x onerror="alert('1')">&`), '&lt;img src=x onerror=&quot;alert(&#39;1&#39;)&quot;&gt;&amp;');
  assert.equal(escapeHtml(undefined), '');
});

test('nicknames go into Leaflet tooltips escaped', async () => {
  const app = await fs.readFile(path.join(ROOT, 'app', '_map', 'map.js'), 'utf8');
  const calls = [...app.matchAll(/(?<!un)bindTooltip\(([^,]+),/g)].map(m => m[1].trim());
  assert.ok(calls.length >= 2);
  for (const arg of calls) assert.equal(arg, 'tooltipOf(b)');
  assert.match(app, /const tooltipOf = b => escapeHtml\(displayName\(b\)\)/);
});

test('no inline scripts or raw HTML in the pages, so the CSP can forbid them', async () => {
  const files = (await fs.readdir(path.join(ROOT, 'app'), { recursive: true })).filter(f => /\.(tsx|ts)$/.test(f));
  assert.ok(files.length > 5);
  for (const f of files) {
    const src = await fs.readFile(path.join(ROOT, 'app', f), 'utf8');
    assert.doesNotMatch(src, /dangerouslySetInnerHTML/, f);
    // Hand-written HTML (the Google relay page) loads its script from a file, with the nonce.
    for (const [tag] of src.matchAll(/<script\b[^>]*>/g)) assert.match(tag, /^<script nonce="\$\{nonce\}" src="\/[a-z]+\.js">$/, f);
  }
});

const attacks = [
  '[x](javascript:alert(1))', '[x](JaVaScRiPt:alert(1))', '[x](data:text/html,<script>alert(1)</script>)',
  '[x](https://a"onmouseover="alert(1))', "[x](https://a'onmouseover='alert(1))", '<img src=x onerror=alert(1)>',
  '<script>alert(1)</script>', '# <svg onload=alert(1)>', '> <iframe src=javascript:alert(1)>',
  '[x](https://x.com/</a><img src=x onerror=alert(1)>)', 'https://a.com"onmouseover="alert(1)',
  ' https://a.com[x](https://b.com/onmouseover=alert)', '\u00000\u0000[x](https://a.com)',
  '[x](https://a.com/\u00000\u0000)', '```\n<script>alert(1)</script>\n```', '- [x] <b onclick=1>',
];
test('markdown never makes markup from its input', () => {
  for (const src of attacks) {
    const html = renderMarkdown(src);
    // Every tag is one the renderer makes, with no attributes but href/target/rel.
    for (const [tag] of html.matchAll(/<[^>]*>/g)) {
      assert.match(tag, /^<\/?(p|br|a|strong|em|del|code|pre|h[3-6]|hr|ul|ol|li|blockquote)(\s+(href|target|rel)="[^"]*")*>$/, `${src} -> ${html}`);
      const href = /href="([^"]*)"/.exec(tag)?.[1];
      if (href) assert.match(href, /^(https?:\/\/|mailto:)/i, `${src} -> ${html}`);
    }
  }
});
