// The watchlist (docs/DESIGN.md §3.11). Fixtures are hand-written with made-up tickers (ZZZZ, QQQZ)
// and headlines, so no real watchlist or licensed data is committed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WATCHLIST } from '../../engine/config.mjs';
import { parseEarnings, parseNews, parseQuote } from '../../engine/lib/finnhub.mjs';
import { recentFilings, tickerMap } from '../../engine/lib/sec.mjs';
import { runStatus } from '../../engine/lib/status.mjs';
import watchlistStage, {
  buildWatchlist,
  companyName,
  earningsLabel,
  namesCompany,
  newsDays,
  pickItems,
  sessionOf,
  timingOf,
} from '../../engine/stages/watchlist.mjs';
import { fakeHttp, fakeLlm } from '../helpers.mjs';

const T = (iso) => Date.parse(iso);
const WED_CLOSE = T('2026-11-25T21:00:00Z'); // 16:00 ET in winter
const sec = (iso) => Math.floor(T(iso) / 1000);

test('finnhub: a quote, an unknown symbol (HTTP 200 with zeros), news and the earnings calendar', () => {
  assert.deepEqual(parseQuote({ c: 10.5, pc: 10, dp: 5, t: WED_CLOSE / 1000 }), {
    close: 10.5,
    pct: 5,
    t: WED_CLOSE,
  });
  assert.equal(parseQuote({ c: 0, d: null, dp: null, pc: 0, t: 0 }), null);
  const news = parseNews([
    {
      id: 7,
      datetime: sec('2026-11-25T18:00:00Z'),
      headline: ' Zeez wins a contract ',
      summary: 's',
      source: 'Yahoo',
      url: 'https://finnhub.io/api/news?id=a',
    },
    { id: 8, datetime: 0, headline: 'no time', url: 'u' },
  ]);
  assert.deepEqual(news, [
    {
      id: '7',
      at: T('2026-11-25T18:00:00Z'),
      headline: 'Zeez wins a contract',
      summary: 's',
      source: 'Yahoo',
      url: 'https://finnhub.io/api/news?id=a',
    },
  ]);
  const cal = parseEarnings({
    earningsCalendar: [
      { symbol: 'ZZZZ', date: '2026-11-30', hour: '' },
      { symbol: 'ZZZZ', date: '2026-11-27', hour: 'amc' },
      { symbol: 'QQQZ', date: '2026-11-27', hour: 'dmh' },
    ],
  });
  assert.deepEqual(cal, {
    ZZZZ: { date: '2026-11-27', when: 'after the close' },
    QQQZ: { date: '2026-11-27', when: 'during market hours' },
  });
  assert.equal(
    parseEarnings({ earningsCalendar: [{ symbol: 'X', date: '2026-11-27', hour: '' }] }).X.when,
    'time not given',
  );
});

const SUBMISSIONS = {
  filings: {
    recent: {
      form: ['8-K', '8-K', '4', '10-Q', '6-K'],
      acceptanceDateTime: [
        '2026-11-25T21:20:00.000Z', // after the close: earnings
        '2026-11-25T15:00:00.000Z', // routine items only
        '2026-11-25T16:00:00.000Z', // a Form 4: not kept
        '2026-11-20T12:00:00.000Z', // before the window
        '2026-11-25T11:02:00.000Z',
      ],
      accessionNumber: ['0000-26-000001', '0000-26-000002', '0000-26-000003', '0000-26-000004', '0000-26-000005'],
      items: ['2.02,9.01', '7.01,9.01', '', '', ''],
      primaryDocument: ['a.htm', 'b.htm', 'c.xml', 'd.htm', 'e.htm'],
      primaryDocDescription: ['8-K', '8-K', '4', '10-Q', 'Monthly revenue report'],
      filingDate: ['2026-11-25', '2026-11-25', '2026-11-25', '2026-11-20', '2026-11-25'],
    },
  },
};

test('sec: ticker classes map "." to "-"; filings are dated by acceptance, routine 8-Ks and other forms dropped', () => {
  const map = tickerMap({
    0: { cik_str: 9999999, ticker: 'ZZZZ', title: 'ZEEZ HOLDINGS INC' },
    1: { cik_str: 1, ticker: 'BRKZ-B', title: 'B' },
  });
  assert.equal(map.get('zzzz').cik, 9999999);
  assert.equal(map.get('BRKZ.B').cik, 1);
  assert.equal(map.get('NOPE'), null);
  const f = recentFilings(SUBMISSIONS, 9999999, T('2026-11-25T01:05:00Z'), T('2026-11-26T13:05:00Z'));
  assert.deepEqual(
    f.map((x) => [x.form, x.what, x.accession]),
    [
      ['8-K', 'earnings results', '0000-26-000001'],
      ['6-K', 'Monthly revenue report', '0000-26-000005'],
    ],
  );
  assert.equal(f[0].url, 'https://www.sec.gov/Archives/edgar/data/9999999/000026000001/a.htm');
});

test('sessions and timing: a close is labeled by its day, anything else "as of"; an after-close filing is never "during the session"', () => {
  const wed = sessionOf(WED_CLOSE);
  assert.deepEqual([wed.day, wed.isClose, wed.label], ['2026-11-25', true, 'Wed close']);
  assert.equal(new Date(wed.open).toISOString(), '2026-11-25T14:30:00.000Z');
  assert.equal(sessionOf(T('2026-07-15T20:00:00Z')).label, 'Wed close', '16:00 EDT in summer');
  assert.equal(sessionOf(T('2026-11-27T18:00:00Z')).label, 'Fri close', 'a 13:00 half day');
  const late = sessionOf(T('2026-11-26T15:12:00Z'));
  assert.deepEqual([late.isClose, late.label], [false, 'as of 10:12 ET']);
  assert.equal(timingOf(T('2026-11-25T12:00:00Z'), wed), 'before the open');
  assert.equal(timingOf(T('2026-11-25T18:00:00Z'), wed), 'during the session');
  assert.equal(timingOf(T('2026-11-25T21:20:00Z'), wed), 'after the close');
  assert.equal(timingOf(1, null), 'recently');
  assert.deepEqual(newsDays(new Date('2026-11-25T01:05:00Z'), new Date('2026-11-26T13:05:00Z')), [
    '2026-11-26',
    '2026-11-25',
  ]);
  assert.equal(newsDays(new Date('2026-11-01T00:00:00Z'), new Date('2026-11-26T13:05:00Z')).length, 4, 'capped');
  assert.equal(
    earningsLabel({ date: '2026-11-27', when: 'after the close' }, new Date('2026-11-26T13:05:00Z')),
    'Reports Fri after the close',
  );
  assert.equal(
    earningsLabel({ date: '2026-11-26', when: 'before the open' }, new Date('2026-11-26T13:05:00Z')),
    'Reports today before the open',
  );
});

test('names: SEC titles lose their suffixes; tickers match case-sensitively, short ones only as $T or (T)', () => {
  assert.equal(companyName('ZEEZ COM INC'), 'Zeez');
  assert.equal(companyName('QUUX MORGAN, INC.'), 'Quux Morgan');
  assert.equal(companyName('Zeez Technologies, Inc.'), 'Zeez Technologies');
  assert.equal(companyName('ZEEZ CORP /DE/'), 'Zeez');
  assert.equal(companyName(null), null);
  const z = namesCompany('ZZZZ', ['Zeez', 'Jane Doe']);
  assert.ok(z('Zeez wins a contract') && z('ZZZZ falls 3%') && z('(NASDAQ:ZZZZ) files') && z('Jane Doe steps down'));
  assert.ok(!z('zzzz lowercase is not the ticker') && !z('Zeezy is another company'));
  const t = namesCompany('ZZ', []);
  assert.ok(t('$ZZ jumps') && t('Zed Co (ZZ) jumps') && !t('ZZ top tour'));
});

test('picking items: named, not opinion, not a repeat, not already shown, spread over the session', () => {
  const session = sessionOf(WED_CLOSE);
  const item = (id, iso, headline) => ({ id, at: T(iso), headline, summary: '', source: 'Yahoo', url: `u${id}` });
  const items = [
    item('1', '2026-11-25T18:00:00Z', 'Zeez wins a big contract'),
    item('2', '2026-11-25T18:05:00Z', 'Zeez Wins A Big Contract!'), // near-identical
    item('3', '2026-11-25T19:00:00Z', 'Is Zeez a Buy Now?'), // opinion
    item('4', '2026-11-25T22:00:00Z', 'Zeez reports earnings'),
    item('5', '2026-11-25T23:00:00Z', 'Zeez CFO interview'),
    item('6', '2026-11-25T12:00:00Z', 'Zeez agrees to buy a rival'), // a deal, not opinion
    item('7', '2026-11-25T20:00:00Z', 'Markets close lower'), // doesn't name it
    item('8', '2026-11-25T20:30:00Z', 'Zeez shown yesterday'),
    item('9', '2026-11-25T20:40:00Z', 'Zeez not shown yet'),
  ];
  const shown = (key) => key === 'n:8';
  const out = pickItems(items, { names: namesCompany('ZZZZ', ['Zeez']), shown, session, cap: 3 });
  assert.deepEqual(out.counts, { raw: 9, named: 8, kept: 3 });
  // one from each bucket (during, after, before), in time order
  assert.deepEqual(
    out.items.map((x) => [x.id, x.timing]),
    [
      ['6', 'before the open'],
      ['9', 'during the session'],
      ['5', 'after the close'],
    ],
  );
});

// ---- the stage ----

const NOW = new Date('2026-11-26T13:05:00Z');
const SINCE = new Date('2026-11-25T01:05:00Z');
const quote = (c, dp, iso = '2026-11-25T21:00:00Z') => JSON.stringify({ c, dp, pc: c, t: sec(iso) });
const news = (rows) =>
  JSON.stringify(
    rows.map(([id, iso, headline]) => ({
      id,
      datetime: sec(iso),
      headline,
      summary: '',
      source: 'Yahoo',
      url: `https://finnhub.io/api/news?id=${id}`,
    })),
  );
function bodies(over = {}) {
  return {
    watchlist_quote_SPY: quote(600, -1.2),
    watchlist_quote_QQQ: quote(500, -2),
    watchlist_quote_ZZZZ: quote(40, -4.5),
    watchlist_quote_QQQZ: quote(20, 0.3),
    watchlist_earnings: JSON.stringify({ earningsCalendar: [{ symbol: 'QQQZ', date: '2026-11-27', hour: 'bmo' }] }),
    watchlist_sec_tickers: JSON.stringify({
      0: { cik_str: 9999999, ticker: 'ZZZZ', title: 'ZEEZ HOLDINGS INC' },
      1: { cik_str: 8888888, ticker: 'QQQZ', title: 'QUUX CORP' },
    }),
    watchlist_sec_ZZZZ: JSON.stringify(SUBMISSIONS),
    watchlist_sec_QQQZ: JSON.stringify({ filings: { recent: { form: [] } } }),
    'watchlist_news_ZZZZ_2026-11-26': news([[1, '2026-11-26T02:00:00Z', 'Zeez CFO resigns']]),
    'watchlist_news_ZZZZ_2026-11-25': news([
      [2, '2026-11-25T18:00:00Z', 'Zeez wins a big contract'],
      [3, '2026-11-25T19:00:00Z', 'Analyst cuts Zeez target'],
      [4, '2026-11-25T19:30:00Z', 'Another analyst cuts Zeez target'],
    ]),
    'watchlist_news_QQQZ_2026-11-26': news([]),
    'watchlist_news_QQQZ_2026-11-25': news([[5, '2026-11-25T17:00:00Z', 'Quux opens a plant']]),
    ...over,
  };
}
const ctxFor = (http, llm, state = {}) => ({
  edition: '2026-11-26',
  now: NOW,
  since: SINCE,
  http,
  llm,
  state,
  profile: {
    watchlist: {
      symbols: [
        { symbol: 'ZZZZ', aliases: [] },
        { symbol: 'QQQZ', aliases: [] },
      ],
      rejected: ['not a symbol'],
    },
  },
});
const ENV = { FINNHUB_API_KEY: 'k-secret', SEC_USER_AGENT: 'test ua@example.com' };
const idOf = (req, headline) => new RegExp(`^(n\\d+) \\|[^\\n]*${headline}`, 'm').exec(req.user)?.[1];

test('watchlist stage: moves next to the market, events from the items, filings, earnings, and what is remembered', async () => {
  const http = fakeHttp(bodies());
  const llm = fakeLlm((req) => ({
    symbols: [
      {
        symbol: 'ZZZZ',
        events: [
          {
            item_ids: [idOf(req, 'Zeez wins'), 'f1'],
            headline: 'Zeez wins a contract',
            what_happened: 'The company says it won a contract.',
            kind: 'deal',
          },
          {
            item_ids: [idOf(req, 'Analyst cuts')],
            headline: 'Analyst cuts target',
            what_happened: 'A firm cut its target.',
            kind: 'analyst',
          },
          {
            item_ids: [idOf(req, 'Another analyst')],
            headline: 'Second analyst',
            what_happened: 'Another cut.',
            kind: 'analyst',
          },
          { item_ids: [idOf(req, 'Quux opens')], headline: "Another symbol's item", what_happened: 'x', kind: 'other' },
          {
            item_ids: [idOf(req, 'CFO resigns')],
            headline: 'CFO resigns',
            what_happened: 'You should sell.',
            kind: 'management',
          },
        ],
      },
      { symbol: 'QQQZ', events: [] },
    ],
  }));
  const state = {};
  const out = await buildWatchlist(ctxFor(http, llm, state), ENV);
  const w = out.section;
  assert.equal(w.status, 'partial', 'the rejected entry is a notice');
  assert.deepEqual(w.notices, ['Watchlist: "not a symbol" isn\'t a symbol (or is past 15)']);
  assert.deepEqual(
    w.market.map((m) => [m.label, m.pct]),
    [
      ['S&P 500', -1.2],
      ['Nasdaq-100', -2],
    ],
  );
  const [z, q] = w.symbols;
  assert.deepEqual([z.symbol, z.name, z.pct, z.label, z.stale], ['ZZZZ', 'Zeez', -4.5, 'Wed close', false]);
  // one analyst event at most; another symbol's item never lands here; 3 events at most
  assert.deepEqual(
    z.events.map((e) => [e.headline, e.timing]),
    [
      ['Zeez wins a contract', 'during the session'],
      ['Analyst cuts target', 'during the session'],
      ['CFO resigns', 'after the close'],
    ],
  );
  assert.deepEqual(
    z.events[0].links.map((l) => l.label),
    ['Yahoo', 'SEC 8-K'],
  );
  assert.deepEqual(
    z.filings.map((f) => f.what),
    ['Monthly revenue report'],
    'a filing an event cites is not listed again',
  );
  assert.deepEqual(q.earnings, { date: '2026-11-27', when: 'before the open', label: 'Reports Fri before the open' });
  assert.deepEqual(out.report.flags, [{ symbol: 'ZZZZ', text: 'You should sell.' }], 'advice is flagged, not dropped');
  assert.deepEqual(out.report.symbols.ZZZZ, {
    raw: 4,
    named: 4,
    kept: 4,
    capped_days: [],
    quote_t: '2026-11-25T21:00:00.000Z',
    session: { label: 'Wed close', open: '2026-11-25T14:30:00.000Z', close: '2026-11-25T21:00:00.000Z' },
  });
  // what the "labels right" gate checks: each event's timing next to its items' times
  assert.deepEqual(out.report.events[0], {
    symbol: 'ZZZZ',
    headline: 'Zeez wins a contract',
    timing: 'during the session',
    item_times: ['2026-11-25T18:00:00.000Z', '2026-11-25T21:20:00.000Z'],
  });
  // remembered: the shown items and filings, and the session
  assert.equal(state.watchlist.session, '2026-11-25');
  assert.equal(state.watchlist.seen['f:0000-26-000001'], '2026-11-26');
  assert.equal(state.watchlist.seen['f:0000-26-000005'], '2026-11-26');
  assert.equal(
    Object.keys(state.watchlist.seen).filter((k) => k.startsWith('n:')).length,
    3,
    'only items of shown events',
  );
  // the key travels in a header, never the URL; the SEC contact goes only to sec.gov
  assert.ok(http.log.every((r) => !r.url.includes('k-secret')));
  assert.ok(
    http.log.filter((r) => r.url.includes('finnhub.io')).every((r) => r.headers['X-Finnhub-Token'] === 'k-secret'),
  );
  assert.ok(http.log.filter((r) => r.headers['user-agent']).every((r) => /sec\.gov/.test(r.url)));
  assert.equal(llm.requests[0].stage, 'watchlist');
  assert.match(llm.requests[0].user, /SYMBOL ZZZZ \(Zeez\) · Wed close -4\.50%/);
  assert.match(llm.requests[0].user, /^f1 \| after the close \| SEC 8-K \| earnings results$/m);

  // the next day, the same session (no trading since) is greyed out, and shown items don't come back
  const llm2 = fakeLlm(() => ({ symbols: [] }));
  const next = await buildWatchlist({ ...ctxFor(fakeHttp(bodies()), llm2, state), edition: '2026-11-27' }, ENV);
  assert.equal(next.section.symbols.find((s) => s.symbol === 'ZZZZ').stale, true);
  assert.doesNotMatch(llm2.requests[0].user, /Zeez wins a big contract/);
  assert.match(llm2.requests[0].user, /Another analyst/, 'an item that was sent but not shown can come back');
});

test('watchlist stage: no key, an unknown symbol, a failed call, and a crash never take the brief down', async () => {
  const none = await buildWatchlist(
    ctxFor(
      fakeHttp(bodies()),
      fakeLlm(() => ({})),
    ),
    {},
  );
  assert.equal(none.section.status, 'failed');
  assert.match(none.section.notices.at(-1), /FINNHUB_API_KEY is not set/);

  const failed = await buildWatchlist(
    ctxFor(
      fakeHttp(bodies({ watchlist_quote_QQQZ: quote(0, null, '1970-01-01T00:00:00Z') })),
      fakeLlm(() => ({ error: 'timeout after 150 s' })),
    ),
    ENV,
  );
  const w = failed.section;
  assert.ok(w.notices.includes('Watchlist: no quote for QQQZ today'));
  assert.ok(w.notices.some((n) => /the summary call failed \(timeout after 150 s\)/.test(n)));
  assert.deepEqual(
    w.symbols.map((s) => [s.symbol, s.events.length, s.pct]),
    [
      ['ZZZZ', 0, -4.5],
      ['QQQZ', 0, null],
    ],
  );
  assert.equal(w.symbols[0].filings.length, 2, 'filings still show without the call');

  const noSec = await buildWatchlist(
    ctxFor(
      fakeHttp(bodies()),
      fakeLlm(() => ({ symbols: [] })),
    ),
    { FINNHUB_API_KEY: 'k' },
  );
  assert.ok(noSec.section.notices.includes('Watchlist: SEC_USER_AGENT is not set; no filings or company names today'));

  const before = process.env.FINNHUB_API_KEY;
  process.env.FINNHUB_API_KEY = 'k';
  try {
    const boom = await watchlistStage.run(
      ctxFor(
        { get: () => Promise.reject(new Error('socket hang up')) },
        fakeLlm(() => ({})),
      ),
    );
    assert.deepEqual(boom.section, {
      status: 'failed',
      notices: ['Watchlist failed: socket hang up'],
      market: [],
      symbols: [],
    });
  } finally {
    if (before === undefined) delete process.env.FINNHUB_API_KEY;
    else process.env.FINNHUB_API_KEY = before;
  }

  const skipped = await watchlistStage.run({
    ...ctxFor(fakeHttp({}), null),
    profile: { watchlist: { symbols: [], rejected: [] } },
  });
  assert.deepEqual(skipped, { section: null, report: null });

  // every entry rejected: a failed section that says why, not silence
  const allBad = await buildWatchlist(
    { ...ctxFor(fakeHttp({}), null), profile: { watchlist: { symbols: [], rejected: ['Zeez Inc'] } } },
    ENV,
  );
  assert.deepEqual(allBad.section.notices, ['Watchlist: "Zeez Inc" isn\'t a symbol (or is past 15)']);

  // the saved list couldn't be read (run.mjs): a failed section and no requests, never the profile line
  const idle = fakeHttp(bodies());
  const unread = await buildWatchlist(
    { ...ctxFor(idle, null), profile: { watchlist: { symbols: [], rejected: [], error: 'HTTP 503' } } },
    ENV,
  );
  assert.deepEqual(unread.section, {
    status: 'failed',
    notices: ["Watchlist: couldn't read the saved list (HTTP 503)"],
    market: [],
    symbols: [],
  });
  assert.equal(idle.log.length, 0);
});

test("watchlist stage: the prompt names the company by SEC's name, and by an alias only when SEC has none", async () => {
  const llm = fakeLlm(() => ({ symbols: [] }));
  const ctx = ctxFor(fakeHttp(bodies({ watchlist_quote_XQZ: quote(10, 1) })), llm);
  ctx.profile.watchlist.symbols = [
    { symbol: 'QQQZ', aliases: ['Jane Doe'] },
    { symbol: 'XQZ', aliases: ['Xyq Labs'] }, // not in SEC's ticker map
  ];
  await buildWatchlist(ctx, ENV);
  assert.match(llm.requests[0].user, /SYMBOL QQQZ \(Quux\) ·/);
  assert.match(llm.requests[0].user, /SYMBOL XQZ \(Xyq Labs\) ·/);
});

test('watchlist stage: a failing provider costs a few calls and one notice; a spent budget stops new requests', async () => {
  const down = { status: 500, body: '' };
  const failing = Object.fromEntries(Object.keys(bodies()).map((k) => [k, down]));
  const http = fakeHttp(failing);
  const out = await buildWatchlist(
    ctxFor(
      http,
      fakeLlm(() => ({ symbols: [] })),
    ),
    ENV,
  );
  assert.equal(http.log.length, WATCHLIST.maxFailuresInARow, 'the breaker stops after 3 failures in a row');
  const summary = out.section.notices.filter((n) => /requests? failed/.test(n));
  assert.equal(summary.length, 1);
  assert.match(summary[0], /^Watchlist: 3 requests failed and \d+ were skipped \(HTTP 500; HTTP 500; HTTP 500\)/);
  assert.ok(out.section.notices.length <= 6, `${out.section.notices.length} notices, not one per request`);
  assert.equal(out.section.status, 'failed');

  const budget = WATCHLIST.budgetMs;
  WATCHLIST.budgetMs = -1;
  try {
    const none = fakeHttp(bodies());
    const spent = await buildWatchlist(
      ctxFor(
        none,
        fakeLlm(() => ({ symbols: [] })),
      ),
      ENV,
    );
    assert.equal(none.log.length, 0);
    // only skipped, none failed: no empty "()" in the notice
    assert.ok(spent.section.notices.some((n) => /^Watchlist: 0 requests failed and \d+ were skipped; some/.test(n)));
  } finally {
    WATCHLIST.budgetMs = budget;
  }
});

test("watchlist stage: a late run's intraday price is never remembered as a close; shown items return after 3 days", async () => {
  // Tuesday's run is late: quotes are "as of 09:36 ET", so no session is remembered
  const intraday = '2026-11-24T14:36:00Z';
  const late = bodies({
    watchlist_quote_SPY: quote(600, -1.2, intraday),
    watchlist_quote_QQQ: quote(500, -2, intraday),
    watchlist_quote_ZZZZ: quote(40, -4.5, intraday),
    watchlist_quote_QQQZ: quote(20, 0.3, intraday),
  });
  const state = { watchlist: { session: '2026-11-20', edition: '2026-11-23', seen: {} } };
  const tue = await buildWatchlist(
    {
      ...ctxFor(
        fakeHttp(late),
        fakeLlm(() => ({ symbols: [] })),
        state,
      ),
      edition: '2026-11-24',
    },
    ENV,
  );
  assert.equal(tue.section.symbols[0].label, 'as of 09:36 ET');
  assert.equal(state.watchlist.session, '2026-11-20', 'an intraday price is not a session shown');
  // Wednesday's run gets Tuesday's real close: shown, not greyed out
  const wedBodies = bodies({
    watchlist_quote_SPY: quote(600, -1.2, '2026-11-24T21:00:00Z'),
    watchlist_quote_QQQ: quote(500, -2, '2026-11-24T21:00:00Z'),
    watchlist_quote_ZZZZ: quote(40, -4.5, '2026-11-24T21:00:00Z'),
  });
  const wed = await buildWatchlist(
    {
      ...ctxFor(
        fakeHttp(wedBodies),
        fakeLlm(() => ({ symbols: [] })),
        state,
      ),
      edition: '2026-11-25',
    },
    ENV,
  );
  assert.deepEqual(
    [
      wed.section.symbols.find((s) => s.symbol === 'ZZZZ').label,
      wed.section.symbols.find((s) => s.symbol === 'ZZZZ').stale,
    ],
    ['Tue close', false],
  );

  // an item shown on 11-26 is held back on 11-27, 11-28 and 11-29, and can return on 11-30
  const seenState = (edition) => ({
    watchlist: { session: '2026-11-25', edition: '2026-11-26', seen: { 'n:2': '2026-11-26' } },
    edition,
  });
  for (const [edition, back] of [
    ['2026-11-26', true], // a same-day rerun isn't emptied
    ['2026-11-29', false],
    ['2026-11-30', true],
  ]) {
    const llm = fakeLlm(() => ({ symbols: [] }));
    await buildWatchlist(
      {
        ...ctxFor(
          fakeHttp(bodies()),
          llm,
          seenState(edition).watchlist ? { watchlist: seenState(edition).watchlist } : {},
        ),
        edition,
      },
      ENV,
    );
    assert.equal(/Zeez wins a big contract/.test(llm.requests[0]?.user ?? ''), back, edition);
  }
});

test('status: the watchlist never degrades the brief, even when its call hits a cap', () => {
  const fetch = { items: [{}], health: [{ source: 'hn', ok: true }] };
  const s = runStatus({ fetch, watchlist: { section: { status: 'failed', notices: ['x'] } } }, [
    { stage: 'watchlist', error: 'cap_time (no new call after 30 min)' },
  ]);
  assert.equal(s.status, 'ok');
  assert.equal(
    runStatus({ fetch }, [{ stage: 'cards', error: 'cap_time (no new call after 30 min)' }]).status,
    'degraded',
  );
});
