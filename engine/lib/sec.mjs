// SEC EDGAR for the watchlist (docs/DESIGN.md §3.11): which company a ticker is, and its recent
// filings. Official and keyless; SEC asks for a User-Agent naming a contact and at most 10 requests
// a second (paced in config HTTP.pacedHosts). The contact goes only to sec.gov, per request.

const WORDS = {
  1.01: 'material agreement',
  1.02: 'agreement ended',
  1.03: 'bankruptcy',
  2.01: 'acquisition or sale completed',
  2.02: 'earnings results',
  2.03: 'new debt',
  2.04: 'debt accelerated',
  2.05: 'restructuring costs',
  2.06: 'impairment',
  3.01: 'listing notice',
  3.02: 'share sale',
  4.01: 'auditor change',
  4.02: 'past results unreliable',
  5.01: 'change in control',
  5.02: 'officer or director change',
  5.03: 'bylaws changed',
  5.07: 'shareholder vote',
  8.01: 'other event',
};
const FORMS = {
  '8-K': null,
  '10-Q': 'quarterly report',
  '10-K': 'annual report',
  '20-F': 'annual report',
  '6-K': null,
};
const ROUTINE = new Set(['7.01', '9.01']); // Reg FD material and exhibits alone aren't news

export function sec(http, userAgent) {
  const headers = { 'user-agent': userAgent };
  return {
    tickers: () =>
      http.get('https://www.sec.gov/files/company_tickers.json', {
        label: 'watchlist_sec_tickers',
        as: 'json',
        headers,
      }),
    submissions: (cik, label) =>
      http.get(`https://data.sec.gov/submissions/CIK${String(cik).padStart(10, '0')}.json`, {
        label,
        as: 'json',
        headers,
      }),
  };
}

/** ticker -> { cik, title }. Finnhub writes a share class with "." (BRK.B), SEC with "-" (BRK-B). */
export function tickerMap(json) {
  const out = new Map();
  for (const e of Object.values(json ?? {}))
    if (e?.ticker) out.set(e.ticker.toUpperCase(), { cik: e.cik_str, title: e.title });
  return {
    get: (symbol) => out.get(symbol.toUpperCase().replace('.', '-')) ?? null,
  };
}

/**
 * Filings accepted inside [from, to] (dated by acceptanceDateTime, true UTC; filingDate can be the next
 * business day): { accession, at (ms), form, what, url }, newest first. 8-Ks with only routine items
 * are left out; a 6-K, whose items are empty, is described by its primary document.
 */
export function recentFilings(json, cik, from, to) {
  const r = json?.filings?.recent;
  if (!r?.form) return [];
  const out = [];
  for (let i = 0; i < r.form.length; i++) {
    const form = r.form[i];
    if (!(form in FORMS)) continue;
    const at = Date.parse(r.acceptanceDateTime?.[i] ?? '');
    if (!(at >= from && at <= to)) continue;
    const items = String(r.items?.[i] ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
    if (form === '8-K' && items.length && items.every((x) => ROUTINE.has(x))) continue;
    const what =
      form === '8-K'
        ? items
            .map((x) => WORDS[x])
            .filter(Boolean)
            .join(', ') || 'current report'
        : (FORMS[form] ?? (r.primaryDocDescription?.[i] || 'report from a foreign issuer'));
    const accession = r.accessionNumber[i];
    out.push({
      accession,
      at,
      form,
      what,
      url: `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accession.replace(/-/g, '')}/${r.primaryDocument?.[i] ?? ''}`,
    });
  }
  return out.sort((a, b) => b.at - a.at);
}
