// The Item every adapter emits (docs/DESIGN.md §6.1). Normalization later fills
// canonical_url and keys; adapters leave those empty.

import { clean, truncate } from './text.mjs';

export const FAMILIES = ['community', 'coverage', 'social', 'research', 'official'];
export const OFFICIAL_KINDS = ['lab_post', 'changelog', 'model_catalog', 'weights', 'paper', 'code'];
export const MAX_SNIPPET = 2000; // papers carry full abstracts, model cards a cleaned intro; most use ~400

function isoOrNull(v) {
  if (v == null || v === '') return null;
  const d = v instanceof Date ? v : new Date(typeof v === 'number' && v < 1e12 ? v * 1000 : v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

/**
 * Build and validate an Item. Throws on missing required fields so a broken adapter fails
 * loudly instead of emitting junk.
 *   required: id (unique, prefixed by source, e.g. "hn:123"), source, family, title, url
 *   optional: official_kind, vendor, snippet, discussion_url, published_at (only if the source's
 *             timestamp is trustworthy), first_seen_at (the fetch stage fills it), engagement {},
 *             aliases [] (extra URLs that identify the same thing), model_ids [] (official items
 *             only), extra {} (source-specific details)
 */
export function makeItem(f) {
  for (const k of ['id', 'source', 'family', 'title', 'url']) {
    if (!f[k]) throw new Error(`item missing ${k}: ${JSON.stringify(f).slice(0, 200)}`);
  }
  if (!FAMILIES.includes(f.family)) throw new Error(`item ${f.id}: unknown family ${f.family}`);
  if (f.official_kind && !OFFICIAL_KINDS.includes(f.official_kind))
    throw new Error(`item ${f.id}: unknown official_kind ${f.official_kind}`);
  if (!/^https?:\/\//.test(f.url)) throw new Error(`item ${f.id}: url is not http(s): ${f.url}`);
  const title = clean(f.title);
  if (!title) throw new Error(`item ${f.id}: empty title`);
  return {
    id: String(f.id),
    source: f.source,
    family: f.family,
    official_kind: f.official_kind ?? null,
    vendor: f.vendor ?? null,
    title: truncate(title, 300),
    snippet: f.snippet ? truncate(clean(f.snippet), MAX_SNIPPET) : null,
    url: f.url,
    canonical_url: null,
    domain: hostOf(f.url),
    discussion_url: f.discussion_url ?? null,
    published_at: isoOrNull(f.published_at),
    first_seen_at: isoOrNull(f.first_seen_at),
    engagement: f.engagement ?? {},
    aliases: (f.aliases ?? []).filter((u) => /^https?:\/\//.test(u)),
    model_ids: f.model_ids ?? [],
    keys: [],
    extra: f.extra ?? {},
  };
}
