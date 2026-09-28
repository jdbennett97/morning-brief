// Small text helpers: HTML to plain text, entity decoding, whitespace, truncation.

const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', hellip: '…', middot: '·',
  bull: '•', trade: '™', copy: '©', reg: '®', laquo: '«', raquo: '»',
};

export function decodeEntities(s) {
  return String(s ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

/** Collapse whitespace and decode entities; for titles and short strings. */
export function clean(s) {
  return decodeEntities(s).replace(/\s+/g, ' ').trim();
}

/** Rough HTML to text: drops script/style, turns tags into spaces, decodes entities. */
export function stripHtml(html) {
  return clean(String(html ?? '')
    .replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' '));
}

/** Cut at a word boundary, adding an ellipsis when shortened. */
export function truncate(s, max) {
  if (!s || s.length <= max) return s ?? null;
  const cut = s.slice(0, max);
  const sp = cut.lastIndexOf(' ');
  return `${cut.slice(0, sp > max * 0.6 ? sp : max).trimEnd()}…`;
}
