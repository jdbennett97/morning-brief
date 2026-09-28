// Stage 2: canonical URLs, identity keys, and units (docs/DESIGN.md §3.2).
//
// A unit is a set of items that share an exact identity (a URL, an arXiv id, a repo, a thread,
// a model id). Grouping by *event* needs judgment and happens in M0c's LLM step; this stage
// only does the merges that are certain, plus grouping same-run releases by model family.

import { STREAMS } from '../config.mjs';
import { canon, isListingPage, modelFamily, modelSlugFromUrl, normModel, urlIdKeys } from '../lib/canon.mjs';

const MAX_UNIT = 40; // a key that would build a bigger unit is skipped and logged
const MODEL_BEARING = new Set(['openrouter', 'hf_orgs', 'labwatch']);

/** HF papers: keep upvotes >= minUpvotes or also on alphaXiv, at most `max`, by upvotes (§4 stream 4). */
export function cutPapers(items, conf = STREAMS.hf_papers) {
  const onAlphaxiv = new Set(items.filter((i) => i.source === 'alphaxiv' && i.extra.arxiv_id).map((i) => i.extra.arxiv_id));
  const papers = items.filter((i) => i.source === 'hf_papers')
    .sort((a, b) => (b.engagement.upvotes ?? 0) - (a.engagement.upvotes ?? 0));
  const keep = new Set();
  const dropped = [];
  for (const p of papers) {
    const qualifies = (p.engagement.upvotes ?? 0) >= conf.minUpvotes || onAlphaxiv.has(p.extra.arxiv_id);
    if (qualifies && keep.size < conf.max) keep.add(p.id);
    else dropped.push({ id: p.id, reason: qualifies ? 'hf_papers_cap' : 'hf_papers_low_upvotes' });
  }
  return { kept: items.filter((i) => i.source !== 'hf_papers' || keep.has(i.id)), dropped };
}

/** Identity keys for one item. Mutates nothing; returns sorted unique keys and whether a listing URL was skipped. */
export function keysFor(item) {
  const keys = new Set();
  let listingSkipped = 0;
  const urls = [item.url, ...(item.aliases ?? []), item.discussion_url].filter(Boolean);
  for (const [n, raw] of urls.entries()) {
    const c = canon(raw);
    if (!c) continue;
    const ownSharedPage = n === 0 && item.extra?.shared_page; // a changelog page all its entries share
    if (isListingPage(c) || ownSharedPage) listingSkipped++;
    else keys.add(`url:${c}`);
    for (const k of urlIdKeys(c)) keys.add(k);
  }
  if (item.extra?.arxiv_id) keys.add(`arxiv:${item.extra.arxiv_id}`);
  if (item.source === 'openrouter') keys.add(item.id); // or:{model id}
  if (item.family === 'official') { // model ids become keys only from official items
    const ids = [...(item.model_ids ?? [])];
    const slug = item.official_kind === 'lab_post' ? modelSlugFromUrl(canon(item.url)) : null;
    if (slug) ids.push(slug);
    for (const id of ids) {
      const n = normModel(id);
      if (n && /\d/.test(n)) keys.add(`model:${n}`);
    }
  }
  return { keys: [...keys].sort(), listingSkipped };
}

function unionFind(n) {
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x) => { while (parent[x] !== x) x = parent[x] = parent[parent[x]]; return x; };
  return { find, union: (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent[rb] = ra; } };
}

const TITLE_RANK = { official: 0, coverage: 1, community: 2, research: 3, social: 4 };

function summarize(members) {
  const official = members.filter((m) => m.family === 'official');
  const best = [...members].sort((a, b) => TITLE_RANK[a.family] - TITLE_RANK[b.family] || (b.engagement.points ?? 0) - (a.engagement.points ?? 0))[0];
  const max = (f) => Math.max(0, ...members.map(f).filter((v) => Number.isFinite(v)));
  const ranks = members.filter((m) => m.source === 'reddit').map((m) => m.engagement.rank);
  const dates = members.map((m) => m.published_at).filter(Boolean).sort();
  return {
    title: best.title,
    url: best.url,
    sources: [...new Set(members.map((m) => m.source))].sort(),
    families: [...new Set(members.map((m) => m.family))].sort(),
    official: official.length > 0,
    vendors: [...new Set(official.map((m) => m.vendor).filter(Boolean))].sort(),
    earliest_published_at: dates[0] ?? null,
    engagement: {
      hn_points: max((m) => (m.source === 'hn' ? m.engagement.points : NaN)),
      hn_comments: max((m) => (m.source === 'hn' ? m.engagement.comments : NaN)),
      techmeme_outlets: max((m) => (m.source === 'techmeme' ? m.engagement.outlets : NaN)),
      reddit_best_rank: ranks.length ? Math.min(...ranks) : null,
      hf_upvotes: max((m) => (m.source === 'hf_papers' ? m.engagement.upvotes : NaN)),
      alphaxiv_likes: max((m) => (m.source === 'alphaxiv' ? m.engagement.likes : NaN)),
      hf_likes: max((m) => (m.source === 'hf_orgs' ? m.engagement.likes : NaN)),
    },
  };
}

/**
 * items -> { items (with canonical_url and keys), units, dropped, stats }.
 * Exported separately from the stage so tests can call it on fixtures.
 */
export function normalize(inputItems, conf = STREAMS.hf_papers) {
  const { kept, dropped } = cutPapers(inputItems, conf);
  let listingSkipped = 0;
  const items = kept.map((it) => {
    const { keys, listingSkipped: ls } = keysFor(it);
    listingSkipped += ls;
    return { ...it, canonical_url: canon(it.url), keys };
  });

  const uf = unionFind(items.length);
  const byKey = new Map();
  items.forEach((it, i) => it.keys.forEach((k) => (byKey.get(k) ?? byKey.set(k, []).get(k)).push(i)));
  const oversize = [];
  for (const [key, idx] of byKey) {
    if (idx.length < 2) continue;
    if (idx.length > MAX_UNIT) { oversize.push({ key, size: idx.length }); continue; }
    for (const j of idx.slice(1)) uf.union(idx[0], j);
  }

  // Same-run releases group by vendor + model family (GPT-6 Sol and Luna; the three MiMo-V2.6 repos).
  const byFamily = new Map();
  items.forEach((it, i) => {
    if (it.family !== 'official' || !MODEL_BEARING.has(it.source)) return;
    for (const k of it.keys.filter((x) => x.startsWith('model:'))) {
      const fam = modelFamily(k.slice(6));
      if (fam) (byFamily.get(`${it.vendor}|${fam}`) ?? byFamily.set(`${it.vendor}|${fam}`, new Set()).get(`${it.vendor}|${fam}`)).add(i);
    }
  });
  for (const idx of byFamily.values()) { const [first, ...rest] = [...idx]; for (const j of rest) uf.union(first, j); }

  const groups = new Map();
  items.forEach((_, i) => { const r = uf.find(i); (groups.get(r) ?? groups.set(r, []).get(r)).push(i); });
  const units = [...groups.values()].map((idx) => {
    const members = idx.map((i) => items[i]);
    return {
      item_ids: members.map((m) => m.id),
      keys: [...new Set(members.flatMap((m) => m.keys))].sort(),
      model_families: [...new Set(members.flatMap((m) => m.keys.filter((k) => k.startsWith('model:')).map((k) => modelFamily(k.slice(6))).filter(Boolean)))].sort(),
      size: members.length,
      ...summarize(members),
    };
  });
  units.sort((a, b) => b.families.length - a.families.length || b.size - a.size || a.title.localeCompare(b.title));
  units.forEach((u, i) => { u.uid = `u${i + 1}`; });

  return {
    items,
    units,
    dropped,
    stats: {
      items_in: inputItems.length,
      items_after_cut: items.length,
      units: units.length,
      multi_item_units: units.filter((u) => u.size > 1).length,
      multi_family_units: units.filter((u) => u.families.length > 1).length,
      listing_urls_skipped: listingSkipped,
      oversize_keys: oversize,
    },
  };
}

export default {
  name: 'normalize',
  async run(ctx, { fetch }) {
    return normalize(fetch.items);
  },
};
