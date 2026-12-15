// The reader profile, interests.md (docs/DESIGN.md §5.2): Strong, Some, Avoid and Tone lines.
// The judge picks `matched_interest` from an enum built from these lines, and code clamps
// relevance to that bucket's range, so relevance measures topic fit only. A Subscriptions line
// lists the outlets you can read (config OUTLETS.yours); the judge never sees it. A Watchlist line
// lists symbols for the watchlist stage (§3.11), aliases inside parentheses separated by ";":
// "Watchlist: AAPL, MSFT (Microsoft; Satya Nadella)". The judge never sees it either. Once the
// page's watchlist box has saved a list (the store's `watchlist` setting, in the same format), that
// list replaces the line.

import fs from 'node:fs';
import { PROFILE_EXAMPLE, PROFILE_PATH, WATCHLIST } from '../config.mjs';

/** The Watchlist line: { symbols: [{ symbol, aliases }], rejected: [entries that aren't a symbol, or past the cap] }. */
export function parseWatchlist(s) {
  const symbols = [];
  const rejected = [];
  for (const entry of s.replace(/\.\s*$/, '').split(',')) {
    const m = /^\s*([A-Za-z]{1,5}(?:[.-][A-Za-z]{1,2})?)\s*(?:\(([^()]*)\))?\s*$/.exec(entry);
    const symbol = m?.[1].toUpperCase().replace('-', '.'); // Finnhub writes a share class BRK.B
    if (!entry.trim()) continue;
    if (!m || symbols.length >= WATCHLIST.maxSymbols || symbols.some((x) => x.symbol === symbol)) {
      rejected.push(entry.trim());
      continue;
    }
    const aliases = (m[2] ?? '')
      .split(';')
      .map((a) => a.trim())
      .filter(Boolean);
    symbols.push({ symbol, aliases });
  }
  return { symbols, rejected };
}

/**
 * The watchlist a run uses (§3.11): the list saved from the page's box when there is one (even an
 * empty one), else the profile's Watchlist line.
 */
export const activeWatchlist = (profile, saved) => (saved == null ? profile.watchlist : parseWatchlist(saved));

const RANGES = { strong: [3, 5], some: [2, 4], none: [1, 2], avoid: [1, 1] };

export function parseProfile(md) {
  const line = (label) => (new RegExp(`^${label}[ \\t]*:[ \\t]*(.+)$`, 'im').exec(String(md)) ?? [])[1]?.trim() ?? '';
  const list = (s) =>
    s
      .replace(/\.\s*$/, '')
      .split(/\s*,\s*/)
      .map((x) => x.trim())
      .filter(Boolean);
  const strong = list(line('Strong interest in'));
  const some = list(line('Some interest in'));
  const avoid = list(line('Avoid'));
  const tone = line('Tone').replace(/\.\s*$/, '');
  const subscriptions = list(line('Subscriptions')).map((d) => d.toLowerCase().replace(/^www\./, ''));
  if (!strong.length) throw new Error('interests.md has no "Strong interest in:" line');
  return {
    strong,
    some,
    avoid,
    tone,
    subscriptions,
    watchlist: parseWatchlist(line('Watchlist')),
    // the judge's matched_interest enum
    interests: [
      ...strong.map((x) => `strong: ${x}`),
      ...some.map((x) => `some: ${x}`),
      ...avoid.map((x) => `avoid: ${x}`),
      'none',
    ],
  };
}

/** interests.md's text, or the shipped example's (with a warning) when there is no interests.md. */
export function readProfileFile(file = PROFILE_PATH) {
  if (file === PROFILE_PATH && !fs.existsSync(file)) {
    console.warn(`  No ${PROFILE_PATH}: using ${PROFILE_EXAMPLE} (copy it to ${PROFILE_PATH} to make the brief yours)`);
    return fs.readFileSync(PROFILE_EXAMPLE, 'utf8');
  }
  return fs.readFileSync(file, 'utf8');
}

export function loadProfile(file = PROFILE_PATH) {
  return parseProfile(readProfileFile(file));
}

/** The profile as the judge sees it. */
export function profileText(p) {
  return [
    `Strong interest in: ${p.strong.join(', ')}.`,
    p.some.length ? `Some interest in: ${p.some.join(', ')}.` : null,
    p.avoid.length ? `Avoid: ${p.avoid.join(', ')}.` : null,
    p.tone ? `Tone: ${p.tone}.` : null,
  ]
    .filter(Boolean)
    .join('\n');
}

/** Clamp a relevance score to the range allowed for the matched interest's bucket. */
export function clampRelevance(r, matched) {
  const bucket = String(matched ?? 'none')
    .split(':')[0]
    .trim();
  const [lo, hi] = RANGES[bucket] ?? RANGES.none;
  return Math.min(hi, Math.max(lo, r));
}
