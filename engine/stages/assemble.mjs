// Stage 5 (code): turn grouped units into Story objects (docs/DESIGN.md §6.2): members, the
// primary link, up to 4 labeled links, popularity evidence, official artifacts, the models the
// story names with when each first appeared, and the memory match. Rehashes of stories already
// shown are suppressed here and never reach the judge.

import { VENDORS } from '../config.mjs';
import { canon, normModel } from '../lib/canon.mjs';
import { hostOf } from '../lib/item.mjs';
import { matchMemory, memoryIndex } from '../lib/memory.mjs';
import { firstSeen, modelsNamed, titleIndex } from '../lib/models.mjs';
import { outletTier, TIER_RANK } from '../lib/outlets.mjs';
import { evidence } from '../lib/popularity.mjs';
import { shortHash } from '../lib/prompts.mjs';

const MODEL_BEARING = new Set(['openrouter_new', 'changelog', 'hf_org_new']);
const HOSTING = new Set(['huggingface.co', 'github.com']); // anyone's repo lives here: not a vendor's own site
const OFFICIAL_DOMAINS = Object.entries(VENDORS).flatMap(([vendor, v]) =>
  v.domains.filter((d) => !HOSTING.has(d)).map((d) => [d, vendor]),
);
const vendorOfDomain = (domain) =>
  OFFICIAL_DOMAINS.find(([d]) => domain === d || domain?.endsWith(`.${d}`))?.[1] ?? null;
const PAPER = /(^|\.)arxiv\.org$|^huggingface\.co$|(^|\.)alphaxiv\.org$/;
const DISCUSSION = /(^|\.)(news\.ycombinator\.com|reddit\.com|x\.com|twitter\.com|bsky\.app|threads\.(net|com))$/;
const X_STATUS = /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/([^/?#]+)\/status(?:es)?\/(\d{15,20})/;

/** An item's member kind: primary | paper | discussion | news. */
export function kindOf(item) {
  if (item.family === 'official') return 'primary';
  if (item.family === 'research' || (PAPER.test(item.domain ?? '') && /\/(abs|pdf|papers)\//.test(item.url)))
    return 'paper';
  if (vendorOfDomain(item.domain)) return 'primary';
  if (DISCUSSION.test(item.domain ?? '')) return 'discussion';
  return 'news';
}

/** When an item was posted: an X post's time from its status id, else the source's own date. */
export function itemDate(item) {
  const m = X_STATUS.exec(item.url ?? '');
  if (m) return new Date(Number((BigInt(m[2]) >> 22n) + 1288834974657n)).toISOString();
  return item.published_at ?? null;
}

/** The official artifact an item is, if any: { kind, vendor, ref, domain, title, date, weights?, derived_from? }. */
export function artifactOf(item) {
  if (item.family !== 'official') return null;
  const kind =
    item.source === 'openrouter'
      ? 'openrouter_new'
      : item.source === 'hf_orgs'
        ? 'hf_org_new'
        : item.official_kind === 'changelog'
          ? 'changelog'
          : item.extra?.feed === 'anthropic_sitemap'
            ? 'sitemap_new'
            : 'lab_post';
  const ref = kind === 'openrouter_new' || kind === 'hf_org_new' ? (item.model_ids[0] ?? item.id) : item.id;
  const date = item.extra?.listed_at ?? item.published_at ?? item.first_seen_at ?? null;
  const art = { kind, vendor: item.vendor, ref, domain: item.domain, title: item.title, date };
  if (kind === 'hf_org_new')
    Object.assign(art, { weights: Boolean(item.extra?.has_weights), derived_from: item.extra?.derived_from ?? null });
  return art;
}

// Primary link order (§6.2): lab post or changelog (after reporting you can open, see
// assembleStory), then paper, then model card or repo; a URL on the vendor's own domain;
// reporting, by the outlet you can read best (config OUTLETS), then
// the Techmeme headline link (homepage before River-only), then the most-engaged; a discussion
// link; the OpenRouter page only if nothing else exists.
function primaryRank(item) {
  if (item.family === 'official') {
    if (item.official_kind === 'lab_post') return 0;
    if (item.official_kind === 'changelog') return 1;
    if (item.official_kind === 'weights' || item.official_kind === 'code') return 3;
    return 20; // model_catalog (OpenRouter): always last
  }
  if (item.family === 'research') return 2;
  if (vendorOfDomain(item.domain)) return 4;
  if (kindOf(item) === 'discussion') return 9;
  return (
    5 +
    TIER_RANK[outletTier(item.domain)] +
    (item.source !== 'techmeme' ? 0.2 : item.extra?.section === 'River' ? 0.1 : 0)
  );
}
const classOf = (rank) =>
  rank < 5
    ? ['lab', 'changelog', 'paper', 'repo', 'official_site'][rank]
    : rank < 9
      ? 'reporting'
      : rank < 20
        ? 'discussion'
        : 'catalog';

/**
 * Techmeme lists other outlets' versions of the same story ("More:"). When the primary link is
 * reporting and one of those is your subscription or an established outlet, and better than the
 * current one (your subscription over a small site, either over a paywall), the story links
 * there: { url, domain } or null. An unknown site never replaces anything.
 */
function betterOutlet(primaryItem, items) {
  const rank = primaryRank(primaryItem);
  if (rank < 5 || rank >= 9) return null;
  let best = null;
  let bestTier = TIER_RANK[outletTier(primaryItem.domain)];
  for (const url of items.filter((i) => i.source === 'techmeme').flatMap((i) => i.aliases ?? [])) {
    const domain = hostOf(url);
    if (!domain || DISCUSSION.test(domain)) continue;
    const tier = TIER_RANK[outletTier(domain)];
    if (tier <= TIER_RANK.known && tier < bestTier) {
      best = { url, domain };
      bestTier = tier;
    }
  }
  return best;
}

function also(members, primaryUrl, firstReported = null) {
  const links = [];
  const add = (label, url, type) => {
    if (url && canon(url) !== canon(primaryUrl) && !links.some((l) => canon(l.url) === canon(url)))
      links.push({ label, url, type });
  };
  if (firstReported) add(firstReported.domain, firstReported.url, 'reporting'); // the original, when the story links to another outlet's version
  const top = (source, f) => members.filter((m) => m.source === source).sort((a, b) => f(b) - f(a))[0];
  const hn = top('hn', (m) => m.engagement.points ?? 0);
  if (hn)
    add(
      `HN · ${hn.engagement.points} pts · ${hn.engagement.comments} comments`,
      hn.discussion_url ?? hn.url,
      'discussion',
    );
  const tm = top('techmeme', (m) => m.engagement.outlets ?? 0);
  if (tm)
    add(
      tm.engagement.outlets ? `Techmeme · ${tm.engagement.outlets} outlets` : 'Techmeme',
      tm.extra.permalink ?? tm.url,
      'coverage',
    );
  const rd = top('reddit', (m) => -(m.engagement.rank ?? 99));
  if (rd) add(`r/LocalLLaMA · #${rd.engagement.rank} today`, rd.discussion_url ?? rd.url, 'discussion');
  const hp = top('hf_papers', (m) => m.engagement.upvotes ?? 0);
  if (hp) add(`HF Papers · ${hp.engagement.upvotes} upvotes`, hp.url, 'research');
  const ax = top('alphaxiv', (m) => m.engagement.likes ?? 0);
  if (ax) add(`alphaXiv · ${ax.engagement.likes} likes`, ax.url, 'research');
  for (const m of members.filter((x) => x.family === 'official'))
    add(
      m.source === 'openrouter' ? 'OpenRouter' : m.source === 'hf_orgs' ? 'Hugging Face' : m.domain,
      m.url,
      'official',
    );
  return links.slice(0, 4);
}

/** Up to `max` members, primary first, then one per source, then the rest by family. `rank` orders them (§6.2 by default). */
export function pickMembers(items, max, rank = primaryRank) {
  const sorted = [...items].sort(
    (a, b) => rank(a) - rank(b) || (b.engagement.points ?? 0) - (a.engagement.points ?? 0),
  );
  const out = [];
  const sources = new Set();
  for (const it of sorted)
    if (out.length < max && !sources.has(it.source)) {
      out.push(it);
      sources.add(it.source);
    }
  for (const it of sorted) if (out.length < max && !out.includes(it)) out.push(it);
  return out;
}

/**
 * The models a story names (grouping's `models`, official model ids, known ids in the headline),
 * each with when it first appeared: [{ id, at, known }] (see lib/models.mjs firstSeen).
 */
function namedModels(g, officialModelIds, { known = {}, knownIds = [], titles = [] }) {
  const ids = new Set([
    ...officialModelIds,
    ...(g.models ?? []).map(normModel).filter((m) => /\d/.test(m)),
    ...modelsNamed(g.headline, knownIds),
  ]);
  return [...ids].sort().map((id) => ({ id, ...firstSeen(id, known, titles) }));
}

/** One grouped story -> Story. `ctx`: { edition, memory, idx, itemsById, unitsById, known, knownIds, titles }. */
export function assembleStory(g, ctx) {
  const units = g.unit_ids.map((uid) => ctx.unitsById.get(uid));
  const items = units.flatMap((u) => u.item_ids.map((id) => ctx.itemsById.get(id)));
  const keys = [...new Set(units.flatMap((u) => u.keys))].sort();
  // A changelog page all its entries share is not a member URL, or every entry would look like a rehash of the others.
  const memberUrls = [
    ...new Set(
      items
        .flatMap((i) => [i.extra?.shared_page ? null : i.url, i.discussion_url])
        .filter(Boolean)
        .map(canon)
        .filter(Boolean),
    ),
  ].sort();
  // A community post the grouping call merged in (no shared key) can't become the story's link: if
  // the merge is wrong (9/25: "Opus 5.5 is good at explainer videos" in the launch), the card still
  // points at the launch.
  const communityOnly = new Set(
    units.length > 1 ? units.filter((u) => u.families.every((f) => f === 'community')).flatMap((u) => u.item_ids) : [],
  );
  // A changelog entry is one line on a docs page: when an article from an outlet you can open
  // (yours or an established one) covers the story, the article is the link and the entry stays
  // among the extra links. You rated GPT-6 Sol/Luna's changelog link (9/22) "just a docs page".
  const isCoverage = (it) =>
    !communityOnly.has(it.id) &&
    primaryRank(it) >= 5 &&
    primaryRank(it) < 9 &&
    ['yours', 'known'].includes(outletTier(it.domain));
  const covered = items.some(isCoverage);
  const rank = (it) =>
    primaryRank(it) +
    (communityOnly.has(it.id) && primaryRank(it) >= 5 ? 4 : 0) +
    (covered && it.official_kind === 'changelog' ? 8 : 0);
  const primaryItem = [...items].sort(
    (a, b) => rank(a) - rank(b) || (b.engagement.points ?? 0) - (a.engagement.points ?? 0),
  )[0];
  const outlet = betterOutlet(primaryItem, items);
  const artifacts = items.map(artifactOf).filter(Boolean);
  const vendors = [...new Set(artifacts.map((a) => a.vendor).filter(Boolean))];
  const vendor =
    vendors.sort(
      (a, b) => artifacts.filter((x) => x.vendor === b).length - artifacts.filter((x) => x.vendor === a).length,
    )[0] ?? null;
  const officialModelIds = keys.filter((k) => k.startsWith('model:')).map((k) => k.slice(6)); // model: keys come only from official items
  const modelIds = [
    ...new Set([...officialModelIds, ...(g.models ?? []).map(normModel).filter((m) => /\d/.test(m))]),
  ].sort();
  const modelDates = namedModels(g, officialModelIds, ctx);
  const memory = matchMemory(
    { keys, member_urls: memberUrls, continues: g.continues },
    ctx.memory,
    ctx.edition,
    ctx.idx,
  );
  const fresh = new Set(memory.new_since_shown);
  memory.new_items = items
    .filter((i) => fresh.has(canon(i.url)) || (i.discussion_url && fresh.has(canon(i.discussion_url))))
    .slice(0, 5)
    .map((i) => ({ domain: i.domain, title: i.title, url: i.url }));
  memory.model_keys = memory.matched_story_id
    ? (ctx.memory[memory.matched_story_id]?.keys ?? []).filter((k) => k.startsWith('model:')).map((k) => k.slice(6))
    : [];
  // Stories with no identity keys (a changelog entry on a shared page) hash their item ids instead.
  const hashOf = keys.length ? keys : items.map((i) => i.id).sort();
  return {
    story_id: memory.matched_story_id ?? `s_${ctx.edition.replace(/-/g, '')}_${shortHash(...hashOf).slice(0, 6)}`,
    gid: g.gid,
    headline: g.headline,
    orgs: g.orgs ?? [],
    models: g.models ?? [],
    model_ids: modelIds,
    official_model_ids: officialModelIds,
    model_dates: modelDates,
    vendor,
    // Without an artifact, the vendor a named model is listed under (for the post-select release merge).
    model_vendor: vendor ?? modelDates.map((m) => ctx.known?.[m.id]?.vendor).find((v) => v && VENDORS[v]) ?? null,
    unit_ids: g.unit_ids,
    item_ids: items.map((i) => i.id),
    keys,
    member_urls: memberUrls,
    members: pickMembers(items, 8, rank).map((m) => ({
      id: m.id,
      source: m.source,
      family: m.family,
      kind: kindOf(m),
      domain: m.domain,
      title: m.title,
      url: m.url,
      snippet: m.snippet,
      date: itemDate(m),
    })),
    primary: outlet
      ? {
          url: outlet.url,
          class: 'reporting',
          title: primaryItem.title,
          domain: outlet.domain,
          first_reported: { url: primaryItem.url, domain: primaryItem.domain },
        }
      : {
          url: primaryItem.url,
          class: classOf(primaryRank(primaryItem)),
          title: primaryItem.title,
          domain: primaryItem.domain,
        },
    also: also(items, outlet?.url ?? primaryItem.url, outlet ? primaryItem : null),
    evidence: evidence(items),
    official: {
      artifacts,
      // Distinct model-bearing kinds from the story's own vendor; another vendor's listing isn't its confirmation.
      independent_confirmations: new Set(
        artifacts.filter((a) => a.vendor === vendor && MODEL_BEARING.has(a.kind)).map((a) => a.kind),
      ).size,
      tier1_vendor: Boolean(vendor && VENDORS[vendor]?.tier1),
    },
    lab_watch: artifacts.map((a) =>
      `${a.kind} ${a.vendor ?? ''} ${a.kind === 'openrouter_new' || a.kind === 'hf_org_new' ? a.ref : `"${a.title}"`}${a.date ? ` (${a.date.slice(5, 10)})` : ''}`.replace(
        /\s+/g,
        ' ',
      ),
    ),
    earliest_published_at:
      units
        .map((u) => u.earliest_published_at)
        .filter(Boolean)
        .sort()[0] ?? null,
    memory,
  };
}

export default {
  name: 'assemble',
  async run(ctx, { fetch, normalize, group }) {
    const known = fetch?.known_models ?? {}; // older saved runs have no dates: no model counts as stale
    const actx = {
      edition: ctx.edition,
      memory: ctx.state.stories ?? {},
      idx: memoryIndex(ctx.state.stories, ctx.edition),
      itemsById: new Map(normalize.items.map((i) => [i.id, i])),
      unitsById: new Map(normalize.units.map((u) => [u.uid, u])),
      known,
      knownIds: Object.keys(known),
      titles: titleIndex(fetch?.lab_titles),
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
      suppressed: suppressed.map((s) => ({
        story_id: s.story_id,
        headline: s.headline,
        matched: s.memory.matched_story_id,
        how: s.memory.how,
      })),
      stats: {
        stories: all.length,
        suppressed_rehash: suppressed.length,
        followup_candidates: stories.filter((s) => s.memory.status === 'followup_candidate').length,
      },
    };
  },
};
