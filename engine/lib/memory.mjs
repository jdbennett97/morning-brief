// Story memory (docs/DESIGN.md §3.9): stories shown as cards, in the headline list or under "Didn't
// make the cut", kept for 60 days, so a story already seen is never shown again unless something
// substantive happened.
//
// Matching today's story to memory:
//   1. a url:, arxiv:, hf: or hnitem: key in common, or >= 2 shared keys of any kind, links it (one HN
//      thread is one story: on 10/07 a story seen the day before came back under new articles and
//      the same thread);
//   2. otherwise the grouping call's `continues` decides. A single gh: or model: key never links.
// A matched story with no canonical URL beyond the ones already shown is a rehash (suppressed in
// code); with at least one new URL it is a follow-up candidate, judged with a memory line.
// Only records shown before this edition count, so rerunning a day doesn't match itself.

import { MEMORY } from '../config.mjs';

const STRONG = /^(url|arxiv|hf|hnitem):/;
const DAY_MS = 864e5;

const shownBefore = (rec, edition) => (rec.shown ?? []).filter((s) => s.date < edition);

/** key -> [memory ids], for records shown before `edition`. */
export function memoryIndex(memory, edition) {
  const idx = new Map();
  for (const [id, rec] of Object.entries(memory ?? {})) {
    if (!shownBefore(rec, edition).length) continue;
    for (const k of rec.keys ?? []) (idx.get(k) ?? idx.set(k, []).get(k)).push(id);
  }
  return idx;
}

/**
 * story: { keys, member_urls, continues }. Returns
 * { status: new | rehash | followup_candidate, matched_story_id, how, shown_date, shown_facts, new_since_shown }.
 */
export function matchMemory(story, memory, edition, idx = memoryIndex(memory, edition)) {
  const counts = new Map();
  const strong = new Set();
  for (const k of story.keys) {
    for (const id of idx.get(k) ?? []) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
      if (STRONG.test(k)) strong.add(id);
    }
  }
  let matched = null;
  let how = null;
  const byKeys = [...counts.entries()]
    .filter(([id, n]) => strong.has(id) || n >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (byKeys.length) {
    matched = byKeys[0][0];
    how = strong.has(matched) ? 'key' : 'shared_keys';
  } else if (story.continues && memory?.[story.continues] && shownBefore(memory[story.continues], edition).length) {
    matched = story.continues;
    how = 'continues';
  }
  if (!matched)
    return {
      status: 'new',
      matched_story_id: null,
      how: null,
      shown_date: null,
      shown_facts: null,
      new_since_shown: [],
    };

  const rec = memory[matched];
  const last = shownBefore(rec, edition).at(-1);
  const known = new Set(rec.member_urls ?? []);
  const fresh = story.member_urls.filter((u) => !known.has(u));
  return {
    status: fresh.length ? 'followup_candidate' : 'rehash',
    matched_story_id: matched,
    how,
    shown_date: last.date,
    shown_facts: last.facts ?? last.headline,
    new_since_shown: fresh,
  };
}

/** Add today's shown cards to memory and drop records not shown in the last keepDays. Returns the new memory. */
export function rememberShown(memory, cards, edition, keepDays = MEMORY.keepDays) {
  const out = { ...(memory ?? {}) };
  for (const c of cards) {
    const prev = out[c.story_id];
    out[c.story_id] = {
      headline: prev?.headline ?? c.headline,
      vendor: c.vendor ?? prev?.vendor ?? null,
      keys: [...new Set([...(prev?.keys ?? []), ...c.keys])].sort(),
      member_urls: [...new Set([...(prev?.member_urls ?? []), ...c.member_urls])].sort(),
      artifacts: [
        ...(prev?.artifacts ?? []),
        ...(c.artifacts ?? []).filter(
          (a) => !(prev?.artifacts ?? []).some((p) => p.kind === a.kind && p.ref === a.ref),
        ),
      ],
      shown: [
        ...(prev?.shown ?? []).filter((s) => s.date !== edition),
        { date: edition, tier: c.tier, headline: c.headline, facts: c.facts },
      ],
    };
  }
  const cut = new Date(`${edition}T00:00:00Z`).getTime() - keepDays * DAY_MS;
  for (const [id, rec] of Object.entries(out)) {
    if (!rec.shown?.some((s) => new Date(`${s.date}T00:00:00Z`).getTime() >= cut)) delete out[id];
  }
  return out;
}
