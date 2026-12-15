// Finnhub for the watchlist (docs/DESIGN.md §3.11): quotes, company news and the earnings calendar.
// Free key, 60 calls a minute (paced in config HTTP.pacedHosts), personal use. The key goes in the
// X-Finnhub-Token header, never in the URL, so recordings (which keep the URL) never hold it.
// Recording labels start with "watchlist_" so the Actions artifact can leave them out.

const BASE = 'https://finnhub.io/api/v1';
export const slug = (symbol) => symbol.replace(/[^A-Za-z0-9]/g, '_');

export function finnhub(http, key) {
  // no redirects: fetch would carry the key's header to wherever one points
  const get = (path, label) =>
    http.get(`${BASE}${path}`, { label, as: 'json', headers: { 'X-Finnhub-Token': key }, redirect: 'error' });
  const q = encodeURIComponent;
  return {
    quote: (symbol) => get(`/quote?symbol=${q(symbol)}`, `watchlist_quote_${slug(symbol)}`),
    news: (symbol, day) =>
      get(`/company-news?symbol=${q(symbol)}&from=${day}&to=${day}`, `watchlist_news_${slug(symbol)}_${day}`),
    earnings: (from, to) => get(`/calendar/earnings?from=${from}&to=${to}`, 'watchlist_earnings'),
  };
}

/** { close, pct, t (ms) }, or null for a symbol Finnhub doesn't know (HTTP 200 with zeros). */
export function parseQuote(json) {
  if (!json?.t || !json?.c) return null;
  return { close: json.c, pct: json.dp, t: json.t * 1000 };
}

/** Company news as { id, at (ms), headline, summary, source, url }; Finnhub's URLs are its own redirects. */
export function parseNews(json) {
  return (Array.isArray(json) ? json : [])
    .filter((n) => n?.headline && n.url && n.datetime)
    .map((n) => ({
      id: String(n.id),
      at: n.datetime * 1000,
      headline: n.headline.trim(),
      summary: (n.summary ?? '').trim(),
      source: n.source ?? '',
      url: n.url,
    }));
}

/** A symbol's first report in the calendar: { date, when }, keyed by symbol. */
export function parseEarnings(json) {
  const WHEN = { bmo: 'before the open', amc: 'after the close', dmh: 'during market hours' };
  const out = {};
  for (const e of [...(json?.earningsCalendar ?? [])].sort((a, b) => String(a.date).localeCompare(b.date)))
    if (e?.symbol && e.date && !out[e.symbol]) out[e.symbol] = { date: e.date, when: WHEN[e.hour] ?? 'time not given' };
  return out;
}

/** A news call that came back full may have lost older items (a range returns only the newest ~245). */
export const NEWS_CAP = 240;
