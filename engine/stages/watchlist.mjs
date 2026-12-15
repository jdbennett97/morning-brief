// Stage: the watchlist (docs/DESIGN.md §3.11). For the symbols on the profile's Watchlist line: the
// last session's move next to the market's, news since the last brief, SEC filings and the next
// earnings date. Code filters the news (the headline must name the company; no listicles, no
// repeats), tags each item by when it happened against the session the move covers, and one bulk
// call groups what's left into 0-3 events per symbol. News and facts only: no advice, and no claim
// about why a stock moved. It runs after remember, catches its own errors, and returns notices,
// never flags, so it can't change the brief's status.

import { LLM, WATCHLIST } from '../config.mjs';
import { finnhub, NEWS_CAP, parseEarnings, parseNews, parseQuote, slug } from '../lib/finnhub.mjs';
import { promptSchema, promptText } from '../lib/prompts.mjs';
import { recentFilings, sec, tickerMap } from '../lib/sec.mjs';
import { truncate } from '../lib/text.mjs';
import { zonedTimeToUtc } from '../lib/time.mjs';

const ET = 'America/New_York';
const DAY_MS = 864e5;
const MARKET = [
  { symbol: 'SPY', label: 'S&P 500' },
  { symbol: 'QQQ', label: 'Nasdaq-100' },
];
// Opinion pieces and listicles, dropped before the model sees them ("agrees to buy" stays: it's a deal).
const OPINION =
  /\bshould you\b|\bis\b.{0,60}\ba (buy|sell|hold)\b|\b(buy|sell) (it )?(now|today|before|after)\b|\bstocks? to (buy|sell|watch|own)\b|\breasons? to\b|\b(under|over)-?valued\b|\b\d+ (stocks|reasons|things|ways)\b|\btop \d+\b|\bbest .{0,25}stocks?\b|\bprice prediction\b|\bfully valued\b|\bdividend (stock|etf)s?\b|\bpassive income\b/i;
// Generated text that reads as advice or a prediction: flagged in the run report, not dropped.
const ADVICE =
  /\b(you|your)\b|\bshould\b|\bupside\b|\bpoised to\b|\b(under|over)-?valued\b|\bset to (soar|rise|fall)\b/i;
const WIRE = /wire|newswire|press release/i;

// ---- time ----

function etParts(ms) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: ET,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    })
      .formatToParts(new Date(ms))
      .map((x) => [x.type, x.value]),
  );
  return { day: `${p.year}-${p.month}-${p.day}`, hms: `${p.hour}:${p.minute}:${p.second}`, weekday: p.weekday };
}

/** The UTC time (ms) of a wall-clock time in New York on `day` (YYYY-MM-DD). */
const etToUtc = (day, hh, mm) =>
  zonedTimeToUtc(+day.slice(0, 4), +day.slice(5, 7), +day.slice(8, 10), hh, mm, ET).getTime();

/**
 * The session a quote covers, from its own timestamp: at 16:00 ET (13:00 on a half day) it is that
 * day's close ("Wed close"); any other time is "as of 10:12 ET", never called a close.
 */
export function sessionOf(t) {
  const p = etParts(t);
  const isClose = p.hms === '16:00:00' || p.hms === '13:00:00';
  return {
    day: p.day,
    isClose,
    label: isClose ? `${p.weekday} close` : `as of ${p.hms.slice(0, 5)} ET`,
    open: etToUtc(p.day, 9, 30),
    close: isClose ? t : etToUtc(p.day, 16, 0),
  };
}

/** When an item happened against the session the move covers. */
export function timingOf(at, session) {
  if (!session) return 'recently';
  return at < session.open ? 'before the open' : at <= session.close ? 'during the session' : 'after the close';
}

/** The UTC dates from `since` to `now` (Finnhub's news dates are UTC days), newest first, at most WATCHLIST.newsDates. */
export function newsDays(since, now) {
  const days = [];
  const first = Date.parse(since.toISOString().slice(0, 10));
  for (let d = Date.parse(now.toISOString().slice(0, 10)); d >= first && days.length < WATCHLIST.newsDates; d -= DAY_MS)
    days.push(new Date(d).toISOString().slice(0, 10));
  return days;
}

// ---- filtering ----

/** "ACME COM INC" -> "Acme", "GLOBEX HOLDINGS, INC." -> "Globex": the name as headlines write it. */
export function companyName(title) {
  if (!title) return null;
  const t = title
    .replace(/\/[A-Z]{2}\/?\s*$/i, ' ')
    .replace(/[.,]/g, ' ')
    .replace(
      /\b(the|inc|incorporated|corp|corporation|co|com|ltd|limited|plc|llc|lp|holdings?|group|nv|sa|ag|se)\b/gi,
      ' ',
    )
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return null;
  return t === t.toUpperCase() ? t.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase()) : t;
}

const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Does a headline name the company? Its ticker (case-sensitive, whole; a ticker of 1-2 letters only
 * as "$T" or "(T)"), its name, or an alias (case-insensitive, whole words).
 */
export function namesCompany(symbol, names) {
  const t = reEsc(symbol);
  const ticker =
    symbol.length <= 2 ? new RegExp(`\\$${t}\\b|\\(${t}\\)`) : new RegExp(`(^|[^A-Za-z0-9])\\$?${t}(?![A-Za-z0-9])`);
  const words = names.filter(Boolean).map((n) => `\\b${reEsc(n)}\\b`);
  const name = words.length ? new RegExp(words.join('|'), 'i') : null;
  return (headline) => ticker.test(headline) || Boolean(name?.test(headline));
}

const near = (h) =>
  h
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .slice(0, 60);

/**
 * The items worth sending: named, not opinion, not a repeat (same id or near-identical headline), not
 * `shown(key)` on an earlier edition in the last few days, up to `cap`, spread over the timing buckets
 * so a busy night can't crowd out the session that moved the stock.
 */
export function pickItems(items, { names, shown, session, cap }) {
  const out = [];
  const ids = new Set();
  const heads = new Set();
  const counts = { raw: items.length, named: 0, kept: 0 };
  for (const it of [...items].sort((a, b) => b.at - a.at)) {
    if (!names(it.headline)) continue;
    counts.named++;
    if (OPINION.test(it.headline) || ids.has(it.id) || heads.has(near(it.headline))) continue;
    if (shown(`n:${it.id}`)) continue;
    ids.add(it.id);
    heads.add(near(it.headline));
    out.push({ ...it, timing: timingOf(it.at, session) });
  }
  const buckets = ['during the session', 'after the close', 'before the open', 'recently'].map((b) =>
    out.filter((x) => x.timing === b),
  );
  const kept = [];
  while (kept.length < cap && buckets.some((b) => b.length))
    for (const b of buckets) if (b.length && kept.length < cap) kept.push(b.shift());
  counts.kept = kept.length;
  return { items: kept.sort((a, b) => a.at - b.at), counts };
}

// ---- the call ----

const pct = (x) => (x == null ? '?' : `${x > 0 ? '+' : ''}${x.toFixed(2)}%`);

/** The user message: per symbol, the move, filings (f ids) and items (n ids). */
export function promptUser(market, entries) {
  const lines = [`MARKET: ${market.map((m) => `${m.label} ${pct(m.pct)}`).join(' · ') || 'unknown'}`, ''];
  for (const e of entries) {
    lines.push(
      `SYMBOL ${e.symbol}${e.name ? ` (${e.name})` : ''} · ${e.quote ? `${e.session.label} ${pct(e.quote.pct)}` : 'no quote'}${e.earnings ? ` · reports ${e.earnings.date} ${e.earnings.when}` : ''}`,
    );
    for (const f of e.filings) lines.push(`${f.ref} | ${f.timing} | SEC ${f.form} | ${f.what}`);
    for (const it of e.items)
      lines.push(
        `${it.ref} | ${it.timing} | ${it.source} | ${it.headline.replace(/\s+/g, ' ')} || ${truncate(it.summary.replace(/\s+/g, ' '), 200) ?? ''}`,
      );
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * The answer, checked: every id exists and belongs to that symbol, at most 3 events and one analyst
 * event, each event's timing from its earliest item and its links from its items. Flags text that
 * reads as advice (logged, not dropped).
 */
export function checkEvents(answer, entries) {
  const flags = [];
  const bySymbol = new Map((answer?.symbols ?? []).map((s) => [s.symbol, s.events ?? []]));
  for (const e of entries) {
    const refs = new Map([...e.items, ...e.filings].map((x) => [x.ref, x]));
    const events = [];
    let analysts = 0;
    for (const ev of bySymbol.get(e.symbol) ?? []) {
      const parts = [...new Set(ev.item_ids ?? [])].map((id) => refs.get(id)).filter(Boolean);
      if (!parts.length || events.length >= 3) continue;
      if (ev.kind === 'analyst' && analysts++ >= 1) continue;
      const first = parts.reduce((a, b) => (b.at < a.at ? b : a));
      const links = parts.slice(0, 3).map((x) => ({
        label: x.form ? `SEC ${x.form}` : WIRE.test(x.source) ? 'company release' : x.source || 'news',
        url: x.url,
      }));
      for (const text of [ev.headline, ev.what_happened])
        if (ADVICE.test(text ?? '')) flags.push({ symbol: e.symbol, text });
      events.push({
        headline: ev.headline,
        what_happened: ev.what_happened,
        kind: ev.kind,
        timing: first.timing,
        links,
        cites: parts.map((x) => x.ref),
        times: parts.map((x) => new Date(x.at).toISOString()),
      });
    }
    e.events = events;
  }
  return flags;
}

// ---- the stage ----

const emptySection = (status, notices) => ({ status, notices, market: [], symbols: [] });

/** The section (the edition's `watchlist` field) and a report for the run summary. */
export async function buildWatchlist(ctx, env = process.env) {
  const list = ctx.profile?.watchlist?.symbols ?? [];
  const rejected = ctx.profile?.watchlist?.rejected ?? [];
  if (ctx.profile?.watchlist?.error)
    return {
      section: emptySection('failed', [`Watchlist: couldn't read the saved list (${ctx.profile.watchlist.error})`]),
      report: null,
    };
  if (!list.length && !rejected.length) return { section: null, report: null };
  const notices = rejected.map((x) => `Watchlist: "${x}" isn't a symbol (or is past 15)`);
  if (!list.length) return { section: emptySection('failed', notices), report: null };
  if (!env.FINNHUB_API_KEY)
    return { section: emptySection('failed', [...notices, 'Watchlist: FINNHUB_API_KEY is not set']), report: null };

  const fh = finnhub(ctx.http, env.FINNHUB_API_KEY);
  const now = ctx.now.getTime();
  const since = ctx.since.getTime();
  const state = (ctx.state.watchlist ??= {});
  // "shown before this edition, within the last few days": a same-day rerun isn't emptied
  const keep = new Date(Date.parse(`${ctx.edition}T00:00:00Z`) - WATCHLIST.seenDays * DAY_MS)
    .toISOString()
    .slice(0, 10);
  const seen = Object.fromEntries(Object.entries(state.seen ?? {}).filter(([, ed]) => ed >= keep && ed < ctx.edition));
  const shown = (key) => key in seen;
  const report = { symbols: {}, events: [], calls: 0, failed: 0, skipped: 0, errors: [], flags: [] };
  // A time budget and a breaker: a hung or failing provider costs a few calls, not the whole job.
  const deadline = Date.now() + WATCHLIST.budgetMs;
  let streak = 0;
  const call = async (request) => {
    if (Date.now() > deadline || streak >= WATCHLIST.maxFailuresInARow) {
      report.skipped++;
      return { ok: false, error: 'skipped', json: null };
    }
    report.calls++;
    const r = await request();
    streak = r.ok ? 0 : streak + 1;
    if (!r.ok) {
      report.failed++;
      if (report.errors.length < 3) report.errors.push(r.error);
    }
    return r;
  };
  const quotes = new Map(); // one request per symbol, even when it's also on the market line
  const quoteOf = async (symbol) => {
    if (!quotes.has(symbol)) quotes.set(symbol, parseQuote((await call(() => fh.quote(symbol))).json));
    return quotes.get(symbol);
  };

  // the market line, and the session it covers
  const market = [];
  let session = null;
  for (const m of MARKET) {
    const q = await quoteOf(m.symbol);
    if (!q) continue;
    market.push({ symbol: m.symbol, label: m.label, pct: q.pct });
    session ??= sessionOf(q.t);
  }

  const today = ctx.now.toISOString().slice(0, 10);
  const until = new Date(now + WATCHLIST.earningsDays * DAY_MS).toISOString().slice(0, 10);
  const earningsRes = await call(() => fh.earnings(today, until));
  const earnings = earningsRes.ok ? parseEarnings(earningsRes.json) : {};

  let tickers = null;
  let secApi = null;
  if (env.SEC_USER_AGENT) {
    secApi = sec(ctx.http, env.SEC_USER_AGENT);
    const t = await call(() => secApi.tickers());
    if (t.ok) tickers = tickerMap(t.json);
    else notices.push(`Watchlist: SEC's ticker list didn't load (${t.error}); no filings or company names today`);
  } else notices.push('Watchlist: SEC_USER_AGENT is not set; no filings or company names today');

  const perSymbol = Math.min(WATCHLIST.perSymbolItems, Math.floor(WATCHLIST.totalItems / list.length));
  const days = newsDays(ctx.since, ctx.now);
  const ciks = new Set(); // share classes of one company (GOOG, GOOGL) show its filings once
  const entries = [];
  let ref = 0;
  for (const { symbol, aliases } of list) {
    const quote = await quoteOf(symbol);
    if (!quote) notices.push(`Watchlist: no quote for ${symbol} today`);
    const own = quote ? sessionOf(quote.t) : session;

    const company = tickers?.get(symbol) ?? null;
    let filings = [];
    if (company && secApi && !ciks.has(company.cik)) {
      ciks.add(company.cik);
      const r = await call(() => secApi.submissions(company.cik, `watchlist_sec_${slug(symbol)}`));
      filings = (r.ok ? recentFilings(r.json, company.cik, since, now) : [])
        .filter((f) => !shown(`f:${f.accession}`))
        .map((f) => ({ ...f, ref: `f${++ref}`, timing: timingOf(f.at, own) }));
    }

    const news = [];
    const capped = [];
    for (const day of days) {
      const r = await call(() => fh.news(symbol, day));
      if (!r.ok) continue; // counted in the summary notice below
      const got = parseNews(r.json);
      if (got.length >= NEWS_CAP) capped.push(day);
      news.push(...got.filter((n) => n.at >= since && n.at <= now));
    }
    const name = companyName(company?.title);
    const picked = pickItems(news, {
      names: namesCompany(symbol, [name, ...aliases]),
      shown,
      session: own,
      cap: perSymbol,
    });
    if (picked.counts.raw >= 20 && !picked.counts.named)
      notices.push(`Watchlist: no headline named ${symbol}; add an alias to the Watchlist line`);
    report.symbols[symbol] = {
      ...picked.counts,
      capped_days: capped,
      quote_t: quote ? new Date(quote.t).toISOString() : null,
      session: own
        ? { label: own.label, open: new Date(own.open).toISOString(), close: new Date(own.close).toISOString() }
        : null,
    };
    entries.push({
      symbol,
      name: name ?? aliases[0] ?? null, // an alias may be a person (MSFT (Satya Nadella))
      quote,
      session: own,
      earnings: earnings[symbol] ?? null,
      filings,
      items: picked.items.map((it) => ({ ...it, ref: `n${++ref}` })),
      events: [],
    });
  }

  // one call for the whole list, when there's anything to read
  if (entries.some((e) => e.items.length || e.filings.length)) {
    const res = await ctx.llm.call({
      stage: 'watchlist',
      role: 'bulk',
      thinkingLevel: LLM.thinking.bulk,
      system: promptText('watchlist'),
      user: promptUser(market, entries),
      schema: promptSchema('watchlist'),
      maxOutputTokens: 12_000,
      expectOutputTokens: 4_000,
    });
    if (res.ok) report.flags = checkEvents(res.json, entries);
    else notices.push(`Watchlist: the summary call failed (${res.error}); moves, filings and earnings only`);
  }
  if (report.failed || report.skipped)
    notices.push(
      `Watchlist: ${report.failed} request${report.failed === 1 ? '' : 's'} failed${report.skipped ? ` and ${report.skipped} were skipped` : ''}${report.errors.length ? ` (${report.errors.join('; ')})` : ''}; some news, filings or earnings may be missing`,
    );

  // Remember what was shown, and the last close shown (a late run's intraday price doesn't count),
  // so tomorrow doesn't show them as new.
  const nextSeen = { ...seen };
  const stale = Boolean(session?.isClose && state.session === session.day && state.edition < ctx.edition);
  const symbols = entries.map((e) => {
    const cited = new Set(e.events.flatMap((ev) => ev.cites));
    for (const ev of e.events)
      for (const c of ev.cites) {
        const x = [...e.items, ...e.filings].find((y) => y.ref === c);
        nextSeen[x.accession ? `f:${x.accession}` : `n:${x.id}`] = ctx.edition;
      }
    const filings = e.filings.filter((f) => !cited.has(f.ref)).slice(0, 3);
    for (const f of filings) nextSeen[`f:${f.accession}`] = ctx.edition;
    return {
      symbol: e.symbol,
      name: e.name,
      close: e.quote?.close ?? null,
      pct: e.quote?.pct ?? null,
      label: e.quote ? e.session.label : null,
      as_of: e.quote ? new Date(e.quote.t).toISOString() : null,
      stale: Boolean(e.quote && stale && e.session.day === session?.day),
      earnings: e.earnings ? { ...e.earnings, label: earningsLabel(e.earnings, ctx.now) } : null,
      events: e.events.map((ev) => ({
        headline: ev.headline,
        what_happened: ev.what_happened,
        kind: ev.kind,
        timing: ev.timing,
        links: ev.links,
      })),
      filings: filings.map((f) => ({ date: etParts(f.at).day, form: f.form, what: f.what, url: f.url })),
    };
  });
  // symbols with news first, then by the size of the move
  symbols.sort(
    (a, b) => Number(!a.events.length) - Number(!b.events.length) || Math.abs(b.pct ?? 0) - Math.abs(a.pct ?? 0),
  );
  ctx.state.watchlist = {
    session: session?.isClose ? session.day : (state.session ?? null),
    edition: ctx.edition,
    seen: nextSeen,
  };
  // for the gate review (the run summary is private): each event's timing and its items' times
  report.events = entries.flatMap((e) =>
    e.events.map((ev) => ({ symbol: e.symbol, headline: ev.headline, timing: ev.timing, item_times: ev.times })),
  );

  const quoted = symbols.filter((s) => s.close != null).length;
  return {
    section: {
      status: !quoted ? 'failed' : notices.length ? 'partial' : 'ok',
      notices,
      market,
      symbols,
    },
    report,
  };
}

/** "Reports today after the close", "Reports Thu before the open". */
export function earningsLabel(e, now) {
  const todayEt = etParts(now.getTime()).day;
  const day =
    e.date === todayEt
      ? 'today'
      : new Date(`${e.date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
  return `Reports ${day} ${e.when}`;
}

export default {
  name: 'watchlist',
  llm: true,
  async run(ctx) {
    try {
      return await buildWatchlist(ctx);
    } catch (e) {
      return { section: emptySection('failed', [`Watchlist failed: ${e.message}`]), report: null };
    }
  },
};
