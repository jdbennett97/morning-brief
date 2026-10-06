// Popularity evidence (docs/DESIGN.md §3.4): a story's engagement as a coarse band. The band
// is evidence, not a decision, and the judge never sees it. A family counts only from the
// source that fetched the item; official items mark that a primary artifact exists and never
// add popularity. Thresholds are fixed values, so the best story on a dead day doesn't
// automatically look popular.

import { POPULARITY as P } from '../config.mjs';

const level = (v, t) => (t.very != null && v >= t.very ? 'very' : v >= t.strong ? 'strong' : 'present');
const RANK = { present: 0, strong: 1, very: 2 };
const best = (a, b) => (RANK[b] > RANK[a] ? b : a);

/** members: Items. Returns { families, levels, band, evidence_score, label, signals }. */
export function evidence(members) {
  const levels = {}; // family -> present | strong | very
  const note = (family, lv) => {
    levels[family] = best(levels[family] ?? 'present', lv);
  };
  const max = (source, f) =>
    Math.max(
      0,
      ...members
        .filter((m) => m.source === source)
        .map(f)
        .filter(Number.isFinite),
    );
  const has = (source) => members.some((m) => m.source === source);

  const hn = max('hn', (m) => m.engagement.points);
  const redditRanks = members
    .filter((m) => m.source === 'reddit')
    .map((m) => m.engagement.rank)
    .filter(Number.isFinite);
  const reddit = redditRanks.length ? Math.min(...redditRanks) : null;
  const tmHome = max('techmeme', (m) => (m.extra?.section !== 'River' ? m.engagement.outlets : NaN));
  const hfUp = max('hf_papers', (m) => m.engagement.upvotes);
  const axLikes = max('alphaxiv', (m) => m.engagement.likes);
  const ainewsLead = members.some(
    (m) => m.source === 'ainews' && ['lead', 'featured'].includes(m.engagement.prominence),
  );

  if (has('hn')) note('community', level(hn, P.hn_points));
  if (reddit != null) note('community', reddit <= P.reddit_rank.strong ? 'strong' : 'present');
  if (has('techmeme')) note('coverage', level(tmHome, P.techmeme_outlets));
  if (has('ainews')) note('social', ainewsLead ? 'strong' : 'present');
  if (has('hf_papers')) note('research', level(hfUp, P.hf_upvotes));
  if (has('alphaxiv')) note('research', level(axLikes, P.alphaxiv_likes));

  const families = Object.keys(levels).sort();
  const nVery = families.filter((f) => levels[f] === 'very').length;
  const nStrong = families.filter((f) => levels[f] !== 'present').length; // strong or very
  const band =
    nVery >= 2
      ? 'exceptional'
      : nVery >= 1 || nStrong >= 2
        ? 'high'
        : nStrong === 1 || families.length >= 3
          ? 'medium'
          : 'low';
  const signals = [
    hn && `HN ${hn}`,
    tmHome && `Techmeme ${tmHome} outlets`,
    reddit != null && `r/LocalLLaMA #${reddit}`,
    hfUp && `HF ${hfUp} upvotes`,
    axLikes && `alphaXiv ${axLikes} likes`,
    has('ainews') && (ainewsLead ? 'AINews featured' : 'AINews'),
  ].filter(Boolean);
  return {
    families,
    levels,
    band,
    evidence_score: 3 * nVery + 2 * (nStrong - nVery) + families.length,
    label: families.length
      ? [`${families.length} signal${families.length > 1 ? 's' : ''}`, ...signals].join(' · ')
      : '',
  };
}

export const BAND_RANK = { low: 0, medium: 1, high: 2, exceptional: 3 };
