// Ratings from the site (docs/DESIGN.md §3.10, §6.4), append-only. The page sends story ids; each
// row gets the story's member URLs, headline and scores from the stored edition, so it maps onto
// any later run's stories. Every tap carries the page's own id, so a retried batch adds nothing
// twice. Malformed taps are skipped, not retried.

import { authorized, json, store } from '../lib/gate.mjs';

const RATINGS = new Set(['up', 'down', 'miss', 'clear']);
// A real calendar date: Postgres rejects 2026-02-30, and a batch it rejects would be retried forever.
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d ?? '') && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d);
const MAX_TAPS = 100;
const MAX_NOTE = 500;

const isText = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
const valid = (t) =>
  isText(t?.tap_id, 64) &&
  isDate(t.edition) &&
  isText(t.story_id, 80) &&
  RATINGS.has(t.rating) &&
  (t.note == null || typeof t.note === 'string');

/** Where a story sits in an edition: { placement, story } or null. */
export function findStory(edition, id) {
  for (const tier of edition?.tiers ?? []) {
    const story = tier.stories.find((s) => s.story_id === id);
    if (story) return { placement: tier.id, story };
  }
  for (const placement of ['list', 'below_cut', 'unranked']) {
    const story = (edition?.[placement] ?? []).find((s) => s.id === id);
    if (story) return { placement, story };
  }
  return null;
}

/** Feedback rows for valid taps; `editions` maps an edition date to its digest (or null). */
export function ratingRows(taps, editions, now = new Date()) {
  return taps.map((t) => {
    const found = findStory(editions.get(t.edition), t.story_id);
    const at = Number.isNaN(Date.parse(t.at)) ? now.toISOString() : new Date(t.at).toISOString();
    return {
      tap_id: t.tap_id,
      at,
      source: 'site',
      edition: t.edition,
      story_id: t.story_id,
      rating: t.rating,
      note: (t.note ?? '').slice(0, MAX_NOTE),
      urls: found?.story.urls ?? [],
      data: found
        ? {
            placement: found.placement,
            headline: found.story.headline,
            kind: found.story.kind ?? null,
            importance: found.story.scores?.importance ?? null,
            relevance: found.story.scores?.relevance ?? null,
          }
        : { missing: true }, // the story isn't in the stored edition: keep the tap anyway
    };
  });
}

export default async (req) => {
  if (req.method !== 'POST') return json(405, { error: 'method not allowed' });
  if (!authorized(req)) return json(401, { error: 'unauthorized' });
  let taps;
  try {
    taps = (await req.json()).ratings;
  } catch {
    return json(400, { error: 'bad JSON' });
  }
  if (!Array.isArray(taps) || !taps.length || taps.length > MAX_TAPS)
    return json(400, { error: `send 1 to ${MAX_TAPS} ratings` });
  const good = taps.filter(valid);
  try {
    const db = store();
    const editions = new Map();
    for (const e of new Set(good.map((t) => t.edition))) editions.set(e, (await db.getEdition(e))?.data ?? null);
    const rows = ratingRows(good, editions);
    if (rows.length) await db.addRatings(rows);
    return json(200, { ok: true, stored: rows.length, skipped: taps.length - good.length });
  } catch (e) {
    console.error(`feedback: ${e.message}`);
    return json(502, { error: "Couldn't save the ratings" });
  }
};

export const config = { path: '/api/feedback' };
