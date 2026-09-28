// Stage 5 (code): turn grouped units into Story objects (docs/DESIGN.md §6.2): members, the
// primary link, up to 4 labeled links, popularity evidence, official artifacts, and the memory
// match. Rehashes of stories already shown are suppressed here and never reach the judge.

import { VENDORS } from '../config.mjs';
import { canon, normModel } from '../lib/canon.mjs';
import { matchMemory, memoryIndex } from '../lib/memory.mjs';
import { evidence } from '../lib/popularity.mjs';
import { shortHash } from '../lib/prompts.mjs';

const MODEL_BEARING = new Set(['openrouter_new', 'changelog', 'hf_org_new']);
const OFFICIAL_DOMAINS = Object.entries(VENDORS).flatMap(([vendor, v]) => v.domains.map((d) => [d, vendor]));
const vendorOfDomain = (domain) => OFFICIAL_DOMAINS.find(([d]) => domain === d || domain?.endsWith(`.${d}`))?.[1] ?? null;
const PAPER = /(^|\.)arxiv\.org$|^huggingface\.co$|(^|\.)alphaxiv\.org$/;
const DISCUSSION = /(^|\.)(news\.ycombinator\.com|reddit\.com|x\.com|twitter\.com|bsky\.app|threads\.(net|com))$/;

/** An item's member kind: primary | paper | discussion | news. */
export function kindOf(item) {
  if (item.family === 'official' || vendorOfDomain(item.domain)) return 'primary';
  if (item.family === 'research' || (PAPER.test(item.domain ?? '') && /\/(abs|pdf|papers)\//.test(item.url))) return 'paper';
  if (DISCUSSION.test(item.domain ?? '')) return 'discussion';
  return 'news';
}

/** The official artifact an item is, if any: { kind, vendor, ref, domain }. */
export function artifactOf(item) {
  if (item.family !== 'official') return null;
  const kind = item.source === 'openrouter' ? 'openrouter_new'
    : item.source === 'hf_orgs' ? 'hf_org_new'
      : item.official_kind === 'changelog' ? 'changelog'
        : item.extra?.feed === 'anthropic_sitemap' ? 'sitemap_new' : 'lab_post';
  const ref = kind === 'openrouter_new' || kind === 'hf_org_new' ? item.model_ids[0] ?? item.id : item.id;
  return { kind, vendor: item.vendor, ref, domain: item.domain, title: item.title };
}

// Primary link order (§6.2): lab post or changelog, then paper, then model card or repo; a URL
// on the vendor's own domain; the Techmeme headline link; the most-engaged reporting URL; a
// discussion link; the OpenRouter page only if nothing else exists.
function primaryRank(item) {
  if (item.family === 'official') {
    if (item.official_kind === 'lab_post') return 0;
    if (item.official_kind === 'changelog') return 1;
    if (item.official_kind === 'weights' || item.official_kind === 'code') return 3;
    return 9; // model_catalog (OpenRouter)
  }
  if (item.family === 'research') return 2;
  if (vendorOfDomain(item.domain)) return 4;
  if (item.source === 'techmeme') return 5;
  return kindOf(item) === 'discussion' ? 7 : 6;
}
const PRIMARY_CLASS = ['lab', 'changelog', 'paper', 'repo', 'official_site', 'reporting', 'reporting', 'discussion', null, 'catalog'];

function also(members, primaryUrl) {
  const links = [];
  const add = (label, url, type) => { if (url && canon(url) !== canon(primaryUrl) && !links.some((l) => canon(l.url) === canon(url))) links.push({ label, url, type }); };
  const top = (source, f) => members.filter((m) => m.source === source).sort((a, b) => f(b) - f(a))[0];
  const hn = top('hn', (m) => m.engagement.points ?? 0);
  if (hn) add(`HN · ${hn.engagement.points} pts · ${hn.engagement.comments} comments`, hn.discussion_url ?? hn.url, 'discussion');
  const tm = top('techmeme', (m) => m.engagement.outlets ?? 0);
  if (tm) add(tm.engagement.outlets ? `Techmeme · ${tm.engagement.outlets} outlets` : 'Techmeme', tm.extra.permalink ?? tm.url, 'coverage');
  const rd = top('reddit', (m) => -(m.engagement.rank ?? 99));
  if (rd) add(`r/LocalLLaMA · #${rd.engagement.rank} today`, rd.discussion_url ?? rd.url, 'discussion');
  const hp = top('hf_papers', (m) => m.engagement.upvotes ?? 0);
  if (hp) add(`HF Papers · ${hp.engagement.upvotes} upvotes`, hp.url, 'research');
  const ax = top('alphaxiv', (m) => m.engagement.likes ?? 0);
  if (ax) add(`alphaXiv · ${ax.engagement.likes} likes`, ax.url, 'research');
  for (const m of members.filter((x) => x.family === 'official')) add(m.source === 'openrouter' ? 'OpenRouter' : m.source === 'hf_orgs' ? 'Hugging Face' : m.domain, m.url, 'official');
  return links.slice(0, 4);
}

/** Up to `max` members, primary first, then one per source, then the rest by family. */
export function pickMembers(items, max) {
  const sorted = [...items].sort((a, b) => primaryRank(a) - primaryRank(b) || (b.engagement.points ?? 0) - (a.engagement.points ?? 0));
  const out = [];
  const sources = new Set();
  for (const it of sorted) if (out.length < max && !sources.has(it.source)) { out.push(it); sources.add(it.source); }
  for (const it of sorted) if (out.length < max && !out.includes(it)) out.push(it);
  return out;
}

/** One grouped story -> Story. `ctx`: { edition, memory, idx, itemsById, unitsById }. */
export function assembleStory(g, ctx) {
  const units = g.unit_ids.map((uid) => ctx.unitsById.get(uid));
  const items = units.flatMap((u) => u.item_ids.map((id) => ctx.itemsById.get(id)));
  const keys = [...new Set(units.flatMap((u) => u.keys))].sort();
  const memberUrls = [...new Set(items.flatMap((i) => [i.url, i.discussion_url]).filter(Boolean).map(canon).filter(Boolean))].sort();
  const primaryItem = [...items].sort((a, b) => primaryRank(a) - primaryRank(b) || (b.engagement.points ?? 0) - (a.engagement.points ?? 0))[0];
  const artifacts = items.map(artifactOf).filter(Boolean);
  const vendors = [...new Set(artifacts.map((a) => a.vendor).filter(Boolean))];
  const vendor = vendors.sort((a, b) => artifacts.filter((x) => x.vendor === b).length - artifacts.filter((x) => x.vendor === a).length)[0] ?? null;
  const officialModelIds = keys.filter((k) => k.startsWith('model:')).map((k) => k.slice(6)); // model: keys come only from official items
  const modelIds = [...new Set([...officialModelIds, ...(g.models ?? []).map(normModel).filter((m) => /\d/.test(m))])].sort();
  const memory = matchMemory({ keys, member_urls: memberUrls, continues: g.continues }, ctx.memory, ctx.edition, ctx.idx);
  const fresh = new Set(memory.new_since_shown);
  memory.new_items = items.filter((i) => fresh.has(canon(i.url)) || (i.discussion_url && fresh.has(canon(i.discussion_url))))
    .slice(0, 5).map((i) => ({ domain: i.domain, title: i.title, url: i.url }));
  return {
    story_id: memory.matched_story_id ?? `s_${ctx.edition.replace(/-/g, '')}_${shortHash(...keys).slice(0, 6)}`,
    gid: g.gid,
    headline: g.headline,
    orgs: g.orgs ?? [],
    models: g.models ?? [],
    model_ids: modelIds,
    official_model_ids: officialModelIds,
    vendor,
    unit_ids: g.unit_ids,
    item_ids: items.map((i) => i.id),
    keys,
    member_urls: memberUrls,
    members: pickMembers(items, 8).map((m) => ({ id: m.id, source: m.source, family: m.family, kind: kindOf(m), domain: m.domain, title: m.title, url: m.url, snippet: m.snippet })),
    primary: { url: primaryItem.url, class: PRIMARY_CLASS[primaryRank(primaryItem)], title: primaryItem.title, domain: primaryItem.domain },
    also: also(items, primaryItem.url),
    evidence: evidence(items),
    official: {
      artifacts,
      independent_confirmations: new Set(artifacts.filter((a) => MODEL_BEARING.has(a.kind)).map((a) => a.kind)).size,
      tier1_vendor: vendors.some((v) => VENDORS[v]?.tier1),
    },
    lab_watch: artifacts.map((a) => `${a.kind} ${a.vendor ?? ''} ${a.kind === 'openrouter_new' || a.kind === 'hf_org_new' ? a.ref : `"${a.title}"`}`.replace(/\s+/g, ' ')),
    earliest_published_at: units.map((u) => u.earliest_published_at).filter(Boolean).sort()[0] ?? null,
    memory,
  };
}

export default {
  name: 'assemble',
  async run(ctx, { normalize, group }) {
    const actx = {
      edition: ctx.edition,
      memory: ctx.state.stories ?? {},
      idx: memoryIndex(ctx.state.stories, ctx.edition),
      itemsById: new Map(normalize.items.map((i) => [i.id, i])),
      unitsById: new Map(normalize.units.map((u) => [u.uid, u])),
    };
    const all = group.stories.map((g) => assembleStory(g, actx));
    // Two stories can map to the same id (the same memory record, or a hash collision): suffix the later ones.
    const used = new Map();
    for (const s of all) {
      const n = used.get(s.story_id) ?? 0;
      used.set(s.story_id, n + 1);
      if (n) s.story_id = `${s.story_id}_${n + 1}`;
    }
    const suppressed = all.filter((s) => s.memory.status === 'rehash');
    const stories = all.filter((s) => s.memory.status !== 'rehash');
    return {
      stories,
      suppressed: suppressed.map((s) => ({ story_id: s.story_id, headline: s.headline, matched: s.memory.matched_story_id, how: s.memory.how })),
      stats: { stories: all.length, suppressed_rehash: suppressed.length, followup_candidates: stories.filter((s) => s.memory.status === 'followup_candidate').length },
    };
  },
};
