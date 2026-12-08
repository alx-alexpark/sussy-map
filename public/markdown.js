// Small, safe markdown renderer. Everything is HTML-escaped first, so notes
// can never inject markup; only the formatting below is turned back into tags.
// Supports: # headings, **bold**, *italic*, ~~strike~~, `code`, ``` blocks,
// - / * / 1. lists, > quotes, [links](https://…), bare URLs, --- rules.
(function () {
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  // For other places that hand text to something that takes HTML, like Leaflet tooltips.
  window.escapeHtml = s => esc(String(s ?? '')).replace(/'/g, '&#39;');
  const safeUrl = u => /^(https?:\/\/|mailto:)/i.test(u) ? u : null;

  function inline(text) {
    // Code spans and URLs are set aside as placeholders so emphasis rules
    // can't reach inside them; they're put back at the end.
    const held = [];
    const hold = html => `\u0000${held.push(html) - 1}\u0000`;
    const a = (url, label) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    let s = esc(text).replace(/`([^`]+)`/g, (_, c) => hold(`<code>${c}</code>`));
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label, url) => {
      const u = safeUrl(url.replace(/&amp;/g, '&'));
      return u ? `${hold(`<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">`)}${label}${hold('</a>')}` : m;
    });
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (_, pre, url) => pre + hold(a(url, url)));
    s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
         .replace(/(^|[^*])\*([^*\s][^*]*?)\*/g, '$1<em>$2</em>')
         .replace(/(^|[\s(])_([^_\s][^_]*?)_(?=[\s).,!?]|$)/g, '$1<em>$2</em>')
         .replace(/~~(.+?)~~/g, '<del>$1</del>');
    return s.replace(/\u0000(\d+)\u0000/g, (_, i) => held[i]);
  }

  window.renderMarkdown = function (src) {
    const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let para = [], list = null, quote = [];
    const flushPara = () => { if (para.length) out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; };
    const flushList = () => { if (list) out.push(`<${list.tag}>${list.items.map(i => `<li>${inline(i)}</li>`).join('')}</${list.tag}>`); list = null; };
    const flushQuote = () => { if (quote.length) out.push(`<blockquote>${quote.map(inline).join('<br>')}</blockquote>`); quote = []; };
    const flush = () => { flushPara(); flushList(); flushQuote(); };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let m;
      if (/^```/.test(line)) {
        flush();
        const code = [];
        while (++i < lines.length && !/^```/.test(lines[i])) code.push(lines[i]);
        out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
      } else if (!line.trim()) {
        flush();
      } else if ((m = line.match(/^(#{1,4})\s+(.*)$/))) {
        flush(); const n = m[1].length + 2; // # -> h3, so notes never outshout the panel title
        out.push(`<h${Math.min(n, 6)}>${inline(m[2])}</h${Math.min(n, 6)}>`);
      } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
        flush(); out.push('<hr>');
      } else if ((m = line.match(/^\s*[-*+]\s+(?:\[( |x)\]\s+)?(.*)$/i))) {
        flushPara(); flushQuote();
        if (!list || list.tag !== 'ul') { flushList(); list = { tag: 'ul', items: [] }; }
        list.items.push((m[1] ? (m[1].toLowerCase() === 'x' ? '☑ ' : '☐ ') : '') + m[2]);
      } else if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) {
        flushPara(); flushQuote();
        if (!list || list.tag !== 'ol') { flushList(); list = { tag: 'ol', items: [] }; }
        list.items.push(m[1]);
      } else if ((m = line.match(/^>\s?(.*)$/))) {
        flushPara(); flushList(); quote.push(m[1]);
      } else {
        flushList(); flushQuote(); para.push(line);
      }
    }
    flush();
    return out.join('\n');
  };
})();
