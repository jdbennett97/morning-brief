// When a model was first named (docs/DESIGN.md §3.6, stale releases). Coverage of a model that
// came out days ago must not come back as a launch: on 9/25, AINews recaps of Opus 5.5 (listed
// 9/22), MiMo-V2.6-Pro (9/21) and Gemini 3.8 Flash (9/02) all became Big news. The facts come
// from today's official lists (OpenRouter listing times, HF repo creation times) and every dated
// lab feed entry, so a feature post about a model a lab announced last week is known too.

import { normModel } from './canon.mjs';
import { knownModelIds } from './state.mjs';

const tokens = (text) =>
  `-${String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')}-`;
const OFFICIAL_LISTS = new Set(['openrouter', 'hf_orgs']);

/**
 * Every known model id (normalized) -> { at: first listed, or null if only an earlier run's
 * seen-set has it, vendor }. `lists` are the adapters' { rawId: { at, vendor } } maps. A model
 * emitted as new today counts from today (HF repos are often created privately weeks before they
 * go public). Ids listed after `now` are left out (a backfill replays today's lists on past days).
 */
export function knownModels(state, lists, items, now) {
  const out = {};
  for (const id of knownModelIds(state)) out[id] = { at: null, vendor: null };
  for (const list of lists) {
    for (const [raw, m] of Object.entries(list ?? {})) {
      const id = normModel(raw);
      const cur = out[id] ?? (out[id] = { at: null, vendor: null });
      if (m.at && (!cur.at || m.at < cur.at)) cur.at = m.at;
      cur.vendor ??= m.vendor ?? null;
    }
  }
  for (const it of items) {
    if (it.family !== 'official' || !OFFICIAL_LISTS.has(it.source)) continue;
    for (const raw of it.model_ids ?? []) if (out[normModel(raw)]) out[normModel(raw)].at = it.first_seen_at;
  }
  for (const [id, m] of Object.entries(out)) if (m.at && new Date(m.at) > now) delete out[id];
  return out;
}

/**
 * The known model ids a text names as whole tokens, without ids inside a longer match:
 * "Xiaomi releases MiMo-V2.6-Pro under MIT" -> ['mimo-v2-6-pro']. Only ids with a digit and at
 * least 6 characters count, so short or generic repo names don't match prose.
 */
export function modelsNamed(text, knownIds) {
  const t = tokens(text);
  const hits = knownIds.filter(
    (id) => id.length >= 6 && /\d/.test(id) && /^[a-z0-9-]+$/.test(id) && t.includes(`-${id}-`),
  );
  return hits.filter((id) => !hits.some((o) => o !== id && `-${o}-`.includes(`-${id}-`)));
}

/** Lab feed entries prepared for firstSeen: [{ text, at }] -> [{ run, at }]. */
export const titleIndex = (titles) => (titles ?? []).map((t) => ({ run: tokens(t.text), at: t.at }));

/**
 * When a model id was first named: the earliest of its listing time and any dated lab feed
 * entry naming it. { at, known }: known is false for a name no list or feed has (a model not
 * listed anywhere yet); a known id with at null was listed before this run.
 */
export function firstSeen(id, known, titleIdx) {
  let at = known[id]?.at ?? null;
  let found = Boolean(known[id]);
  for (const t of titleIdx) {
    if (!t.run.includes(`-${id}-`)) continue;
    found = true;
    if (!at || t.at < at) at = t.at;
  }
  return { at, known: found };
}
