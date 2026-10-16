// Stage 7 (plain code): judge scores -> tiers (docs/DESIGN.md §3.6). A pure, deterministic
// function, so it can be unit-tested and replayed on saved judge output for $0.

import { LAB_WATCH, SELECT } from '../config.mjs';
import { normModel } from '../lib/canon.mjs';
import { BAND_RANK } from '../lib/popularity.mjs';
import { clampRelevance } from '../lib/profile.mjs';

const VARIANT = /^(prime|turbo|fast|batch|preview|exp|experimental|latest|mini-high|\d{4,8})$/;
const RELEASE_CLASSES = new Set(['new_version', 'major_open_weights', 'notable_model']);
const MODEL_BEARING = new Set(['hf_org_new', 'openrouter_new', 'changelog']);
// Top labs with a changelog feed in Lab Watch. For the others (Meta, Qwen, Moonshot, ...) an
// OpenRouter listing is the only machine-readable release channel.
const CHANGELOG_VENDORS = new Set(
  LAB_WATCH.filter((f) => f.type === 'markdown' || f.type === 'html').map((f) => f.vendor),
);
const tokens = (id) => `-${id}-`;

/** A normalized model id's line and version: claude-opus-5-5 -> { line: 'claude-opus', version: [5,5], variant: false }. */
export function parseVersion(id) {
  const t = normModel(id).split('-').filter(Boolean);
  const i = t.findIndex((x) => /\d/.test(x));
  if (i < 0) return null;
  const m = /^([a-z]*)(\d+)$/.exec(t[i]);
  if (!m) return null;
  const version = [Number(m[2])];
  let j = i + 1;
  while (j < t.length && /^\d{1,2}$/.test(t[j])) version.push(Number(t[j++]));
  return {
    line: [...t.slice(0, i), m[1]].filter(Boolean).join('-'),
    version,
    variant: t.slice(j).some((x) => VARIANT.test(x)),
  };
}

const cmp = (a, b) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d;
  }
  return 0;
};

/** True if one of the story's official model ids is a higher version than every known id in its line. */
export function versionBump(story, knownIds) {
  const own = new Set(story.official_model_ids ?? []);
  return (story.official_model_ids ?? []).some((id) => {
    const v = parseVersion(id);
    if (!v || v.variant) return false;
    const same = knownIds
      .filter((k) => !own.has(k))
      .map(parseVersion)
      .filter((x) => x && x.line === v.line);
    return same.length > 0 && same.every((x) => cmp(v.version, x.version) > 0);
  });
}

/** A model the story names that was first seen at or after `cut`, or that no list or feed knows yet. */
const freshModel = (s, cut) => (s.model_dates ?? []).some((m) => !m.known || (m.at && m.at >= cut));

/**
 * Coverage of an earlier release (§3.6 stale releases): no model-bearing artifact today (a lab
 * post about a model it announced last week doesn't count), and every model the story names was
 * listed before `cut` (the window start minus a day).
 */
export const staleModels = (s, cut) =>
  Boolean(cut) &&
  !s.official.artifacts.some((a) => MODEL_BEARING.has(a.kind)) &&
  (s.model_dates ?? []).length > 0 &&
  s.model_dates.every((m) => m.known && (m.at == null || m.at < cut));

/**
 * The vendor's own confirmation: its changelog or weights, or a lab post. A lab post alone counts
 * only if it names a model first seen in this window: "Introducing Gemini 3.8 Live with Live
 * Avatar" (9/24) is a feature for a model DeepMind announced on 9/15, not a release.
 */
function vendorConfirmed(s, cut) {
  const own = s.official.artifacts.filter((a) => a.vendor === s.vendor && a.kind !== 'openrouter_new');
  if (own.some((a) => a.kind === 'changelog' || a.kind === 'hf_org_new')) return true;
  return own.length > 0 && (!cut || freshModel(s, cut));
}
/** For a top lab without a changelog feed: its own OpenRouter listing plus a code-detected version bump. */
const listingConfirmed = (s, knownIds) =>
  Boolean(s.vendor) &&
  !CHANGELOG_VENDORS.has(s.vendor) &&
  s.official.artifacts.some((a) => a.kind === 'openrouter_new' && a.vendor === s.vendor) &&
  versionBump(s, knownIds);
/** Weights from the list's own facts: a task, library or weight-file tag, and not another org's model fine-tuned or quantized. */
const hasWeights = (s) => s.official.artifacts.some((a) => a.kind === 'hf_org_new' && a.weights && !a.derived_from);
const derivativesOnly = (s) =>
  s.official.artifacts.length > 0 && s.official.artifacts.every((a) => a.kind === 'hf_org_new' && a.derived_from);
const laneEligible = (s, j, R) =>
  ['opinion_analysis', 'tool_or_repo', 'research'].includes(j.event_type) &&
  ['analysis', 'primary'].includes(j.source_quality) &&
  R >= 4 &&
  BAND_RANK[s.evidence.band] >= BAND_RANK.high;
const related = (a, b) => tokens(a).includes(tokens(b)) || tokens(b).includes(tokens(a)); // qwen3-8 ~ qwen3-8-27b

/**
 * Score and place one story. Returns { placement, below_reason, I, R, rules }.
 * opts.staleBefore: ISO time; models listed before it are not new today (none if omitted).
 */
export function placeStory(s, j, knownIds, { staleBefore = null } = {}) {
  if (!j) return { placement: 'below', below_reason: 'unjudged', I: null, R: null, rules: [] };
  let I = j.importance;
  const R = clampRelevance(j.relevance, j.matched_interest);
  const rules = [];
  // 1. follow-ups: only a story that matched memory can be one; a matched story needs a real update.
  const followup = s.memory.status === 'followup_candidate';
  const status = followup
    ? j.followup_status === 'substantive_update'
      ? 'substantive_update'
      : 'repeat'
    : 'not_followup';
  if (status === 'repeat') return { placement: 'below', below_reason: 'repeat', I, R, rules, followup: status };
  let floorOk = true;
  if (status === 'substantive_update') {
    // New weights or a GA listing of that same model (the remembered one, or the one grouping names).
    const names = [...(s.memory.model_keys ?? []), ...(s.models ?? []).map(normModel)];
    floorOk =
      j.followup_kind === 'new_artifact' &&
      s.official.artifacts.some((a) => MODEL_BEARING.has(a.kind)) &&
      (!names.length || (s.official_model_ids ?? []).some((id) => names.some((n) => related(id, n))));
    // a follow-up can't be Big news again
    if (!floorOk && I > 4) {
      I = 4;
      rules.push('followup_cap');
    }
  }
  const releaseLabel = RELEASE_CLASSES.has(j.release_class) || j.event_type === 'model_release';
  const stale = releaseLabel && staleModels(s, staleBefore);
  // coverage of an earlier release is not Big news
  if (stale) {
    rules.push('stale_release');
    if (I > 4) I = 4;
  }
  // 2. release rule, only with the vendor's own confirmation
  if (floorOk && !stale) {
    if (
      j.release_class === 'new_version' &&
      s.official.tier1_vendor &&
      (vendorConfirmed(s, staleBefore) || listingConfirmed(s, knownIds)) &&
      I < 5
    ) {
      I = 5;
      rules.push('release_rule');
    }
    // A judge that calls a repo near-SOTA but scores it 3 contradicts itself: outside the top labs, the rule needs I >= 4.
    if (j.release_class === 'major_open_weights' && hasWeights(s) && (s.official.tier1_vendor || I >= 4) && I < 5) {
      I = 5;
      rules.push('open_weights_rule');
    }
  }
  // A top lab's own confirmed version bump (a version number above every one it listed before, with
  // no variant word) is not a variant, whatever the judge says: on the L1 backtest the judge called
  // Muse Spark 1.3 (9/03) a variant because the story's headline was its Contributor tier.
  const confirmedBump =
    s.official.tier1_vendor &&
    ((s.official.independent_confirmations >= 2 && versionBump(s, knownIds)) || listingConfirmed(s, knownIds));
  if (j.release_class === 'variant_or_relisting' && I > 2 && !confirmedBump) {
    I = 2;
    rules.push('variant_cap');
  }
  // fine-tunes and quantizations of another org's model
  if (RELEASE_CLASSES.has(j.release_class) && derivativesOnly(s) && I > 2) {
    I = 2;
    rules.push('derivative_cap');
  }
  // 3. popularity bump: never for follow-ups or coverage of an earlier release, never at importance <= 2
  if (!followup && !stale) {
    if (I === 3 && BAND_RANK[s.evidence.band] >= BAND_RANK.high) {
      I = 4;
      rules.push('bump');
    } else if (I === 4 && s.evidence.band === 'exceptional' && R >= 3) {
      I = 5;
      rules.push('bump');
    }
  }
  // 4. release guard: catches a judge that under-called a real release
  if (floorOk && I < 5 && j.event_type === 'model_release' && confirmedBump) {
    I = 5;
    rules.push('guard_fired');
  }
  // 5. placement
  const base = { I, R, rules, followup: status };
  if (['hot_take', 'promotional'].includes(j.source_quality) && I < 5)
    return { placement: 'below', below_reason: 'quality', ...base };
  if (I === 5) return { placement: 'big', below_reason: null, ...base };
  if ((I >= 4 && R >= 3) || (I >= 3 && R >= 4)) return { placement: 'worth', below_reason: null, ...base };
  if (I >= 4) return { placement: 'overflow', below_reason: null, ...base };
  if (laneEligible(s, j, R)) return { placement: 'lane', below_reason: null, ...base };
  return { placement: 'below', below_reason: 'bar', ...base };
}

/**
 * stories: assembled stories; judge: the judge stage output; counts: { items, streamsOk, streamsExpected, suppressed }.
 * listedKeys: keys of list headlines listed on earlier days (not listed again). staleBefore: see placeStory.
 * Returns the tiers, placements, honesty copy, notices, flags and sanity numbers.
 */
export function select(
  stories,
  judge,
  { knownIds = [], counts = {}, conf = SELECT, listedKeys = new Set(), staleBefore = null } = {},
) {
  const byId = new Map(stories.map((s) => [s.story_id, s]));
  const notices = [];
  const flags = [];
  const placements = {};
  const releaseStory = (s) =>
    s.official.tier1_vendor &&
    ((s.official.independent_confirmations >= 2 && versionBump(s, knownIds)) || listingConfirmed(s, knownIds));

  if (judge.failed) {
    // never fall back to feed order: only code-confirmed releases, unranked
    const unranked = stories.filter(releaseStory).map((s) => s.story_id);
    for (const s of stories)
      placements[s.story_id] = {
        placement: unranked.includes(s.story_id) ? 'unranked' : 'below',
        below_reason: unranked.includes(s.story_id) ? null : 'judge_failed',
        I: null,
        R: null,
        rules: [],
      };
    const first = String(judge.error ?? 'no scores').split('; ')[0];
    const short = first.length > 80 ? `${first.slice(0, 80).replace(/\s+\S*$/, '')}…` : first;
    return {
      placements,
      tiers: { big: [], worth: [], lane: [], overflow: [], list: [], unranked },
      cards: [],
      counts: { stories: stories.length, judged: 0, cleared: 0, big: 0, cards: 0, lane: 0, overflow: 0, list: 0 },
      day_type: 'failed',
      summary_line: `Scanned ${counts.items ?? 0} items from ${counts.streamsOk ?? 0} of ${counts.streamsExpected ?? 0} streams · ${stories.length} stories · ranking failed`,
      banner: unranked.length
        ? `Ranking failed today (${short}). Confirmed model releases are listed below, unranked.`
        : `Ranking failed today (${short}). Nothing is shown rather than unranked headlines.`,
      notices,
      flags: [{ level: 'failed', code: 'judge_failed', text: 'The judge failed' }],
      rules: { guard_fired: [], floors: [], bumps: [], stale: [] },
      release_monitor: [],
      sanity: null,
    };
  }

  for (const s of stories) {
    const j = judge.judged[s.story_id];
    // A story the judge couldn't score is still listed if code alone confirms a release.
    placements[s.story_id] =
      !j && releaseStory(s)
        ? { placement: 'unranked', below_reason: null, I: null, R: null, rules: [] }
        : placeStory(s, j, knownIds, { staleBefore });
  }
  const ev = (id) => byId.get(id).evidence.evidence_score;
  const P = (id) => placements[id];
  const ids = (p) => stories.map((s) => s.story_id).filter((id) => P(id).placement === p);

  // Last defense against duplicate Big cards: release stories with a vendor and a model in common
  // merge. Without an artifact, the vendor comes from the named model's listing, for release classes only.
  const rank = { big: 0, worth: 1, overflow: 2, lane: 3 };
  const vendorOf = (s) =>
    s.vendor ?? (RELEASE_CLASSES.has(judge.judged[s.story_id]?.release_class) ? s.model_vendor : null);
  const shown = stories
    .filter((s) => vendorOf(s) && rank[P(s.story_id).placement] != null)
    .sort((a, b) => rank[P(a.story_id).placement] - rank[P(b.story_id).placement] || P(b.story_id).I - P(a.story_id).I);
  for (const [n, s] of shown.entries()) {
    if (P(s.story_id).placement === 'merged') continue;
    for (const t of shown.slice(n + 1)) {
      if (
        vendorOf(t) === vendorOf(s) &&
        P(t.story_id).placement !== 'merged' &&
        t.model_ids.some((m) => s.model_ids.includes(m))
      ) {
        placements[t.story_id] = { ...P(t.story_id), placement: 'merged', merged_into: s.story_id };
      }
    }
  }

  // Overflow headlines listed in the last 3 days (§3.9) aren't listed again, and aren't counted.
  const listedBefore = (id) => byId.get(id).keys.some((k) => listedKeys.has(k));
  const unlist = (id) => {
    placements[id] = { ...P(id), placement: 'below', below_reason: 'listed_before' };
  };
  ids('overflow').filter(listedBefore).forEach(unlist);
  const big = ids('big').sort((a, b) => P(b).R - P(a).R || ev(b) - ev(a));
  const cap = Math.max(3, conf.cardBudget - big.length);
  const worthSorted = ids('worth').sort((a, b) => P(b).I - P(a).I || P(b).R - P(a).R || ev(b) - ev(a));
  worthSorted.slice(cap).filter(listedBefore).forEach(unlist); // Worth stories past the cards would be overflow headlines
  const worth = worthSorted.filter((id) => P(id).placement === 'worth');
  const cards = [...big, ...worth.slice(0, cap)];
  const laneAll = ids('lane').sort((a, b) => ev(b) - ev(a));
  const lane = laneAll.slice(0, Math.max(0, Math.min(conf.laneMax, conf.cardBudget - cards.length)));
  for (const id of laneAll.slice(lane.length))
    placements[id] = { ...P(id), placement: 'below', below_reason: 'lane_full' };
  // A story you've seen comes back only as a card: an update that gets no card isn't listed (on
  // 10/07, three of 10/06's stories came back in the list as thin updates).
  const isUpdate = (id) => P(id).followup === 'substantive_update';
  const overflow = [...worth.slice(cap), ...ids('overflow')].filter((id) => !isUpdate(id));
  for (const id of worth.slice(cap)) placements[id] = { ...P(id), overflowed: true };
  const cleared = big.length + worth.length + lane.length + ids('overflow').length;
  // The headline list under the cards (D8): the stories that cleared the bar without a card, then
  // the best of the rest by importance + relevance down to listMinScore, listMax in all. Repeats,
  // updates, hot takes, promotions, non-AI and avoided topics, and stories listed on an earlier day
  // stay out.
  const listable = (id) => {
    const p = P(id);
    const j = judge.judged[id];
    return (
      p.placement === 'below' &&
      !isUpdate(id) &&
      ['bar', 'lane_full'].includes(p.below_reason) &&
      j.event_type !== 'not_ai' &&
      !String(j.matched_interest).startsWith('avoid:') &&
      p.I + p.R >= conf.listMinScore
    );
  };
  const candidates = stories.map((s) => s.story_id).filter(listable);
  candidates.filter(listedBefore).forEach(unlist); // so "didn't make the cut" doesn't show them again either
  const more = candidates
    .filter((id) => !listedBefore(id))
    .sort((a, b) => P(b).I + P(b).R - (P(a).I + P(a).R) || P(b).I - P(a).I || ev(b) - ev(a));
  const list = [...overflow, ...more].slice(0, conf.listMax);
  const listedCleared = list.filter((id) => P(id).placement !== 'below').length;
  const unranked = ids('unranked');

  // Sanity (§7.5): output that is well-formed but wrong.
  const judgedList = Object.values(judge.judged);
  const aiJudged = judgedList.filter((j) => j.event_type !== 'not_ai');
  const sanity = {
    i3plus_share: aiJudged.length
      ? Number((aiJudged.filter((j) => j.importance >= 3).length / aiJudged.length).toFixed(3))
      : null,
    big_count: big.length,
    cleared,
  };
  if (big.length > conf.bigNoticeOver)
    flags.push({ level: 'degraded', code: 'many_big', text: `Unusually many Big stories today (${big.length})` });
  if (
    judgedList.length &&
    !judgedList.some((j) => j.importance >= 3) &&
    stories.some((s) => BAND_RANK[s.evidence.band] >= BAND_RANK.high)
  ) {
    flags.push({
      level: 'degraded',
      code: 'flatline',
      text: 'Scoring looks off today (no story rated notable despite heavy coverage). Treat the cut with caution.',
    });
  }
  if (aiJudged.length >= 20 && sanity.i3plus_share > conf.inflatedShare) {
    flags.push({
      level: 'degraded',
      code: 'inflated',
      text: `Scoring looks inflated today (${Math.round(sanity.i3plus_share * 100)}% of AI stories rated notable). Treat the cut with caution.`,
    });
  }

  // Release monitor: top-lab release artifacts and where they landed (a version bump outside Big
  // news gets a notice), top-lab posts (listed, no notice), and Big releases with no artifact.
  const monitored = (s) =>
    s.official.tier1_vendor &&
    s.official.artifacts.some((a) => MODEL_BEARING.has(a.kind) || a.kind === 'lab_post' || a.kind === 'sitemap_new');
  const releaseMonitor = stories
    .filter(
      (s) =>
        monitored(s) ||
        (P(s.story_id).placement === 'big' &&
          !s.official.artifacts.length &&
          RELEASE_CLASSES.has(judge.judged[s.story_id]?.release_class)),
    )
    .map((s) => ({
      story_id: s.story_id,
      vendor: s.vendor ?? s.model_vendor,
      refs: s.official.artifacts.map((a) => a.ref).slice(0, 4),
      headline: s.headline,
      placement: P(s.story_id).placement,
      kind: !s.official.artifacts.length
        ? 'no_artifact'
        : s.official.artifacts.some((a) => MODEL_BEARING.has(a.kind))
          ? 'release'
          : 'post',
      version_bump: versionBump(s, knownIds),
    }));
  for (const r of releaseMonitor.filter(
    (x) => x.kind === 'release' && x.version_bump && !['big', 'merged', 'unranked'].includes(x.placement),
  )) {
    notices.push({
      source: 'select',
      level: 'warn',
      code: 'release_missed',
      text: `Possible missed release: "${r.headline}" (${r.vendor}) is a version bump but landed in ${r.placement}`,
    });
  }
  for (const r of releaseMonitor.filter((x) => x.kind === 'no_artifact')) {
    notices.push({
      source: 'select',
      level: 'warn',
      code: 'big_no_artifact',
      text: `Big news without an official release artifact: "${r.headline}"`,
    });
  }

  const dayType = big.length === 0 && cleared <= 3 ? 'quiet' : worth.length > cap ? 'busy' : 'normal';
  const nStories = stories.length;
  const summary = `Scanned ${counts.items ?? 0} items from ${counts.streamsOk ?? 0} of ${counts.streamsExpected ?? 0} streams · ${nStories} stories · ${cleared} cleared the bar`;
  let banner = null;
  if (cleared === 0) {
    const closest = stories
      .map((s) => ({ s, p: P(s.story_id), j: judge.judged[s.story_id] }))
      .filter(({ p, j }) => j && p.below_reason !== 'quality' && !String(j.matched_interest).startsWith('avoid:'))
      .sort((a, b) => b.p.I + b.p.R - (a.p.I + a.p.R))[0];
    banner = closest
      ? `Nothing cleared the bar today. Closest call: "${closest.s.headline}" (I${closest.p.I}·R${closest.p.R}: ${closest.j.importance_reason}).`
      : 'Nothing cleared the bar today.';
  } else if (dayType === 'quiet') banner = `Quiet day: ${cleared} of ${nStories} stories cleared the bar.`;
  else if (dayType === 'busy')
    banner = `Busy day: ${cleared} stories cleared the bar. Showing the top ${cards.length + lane.length}; ${listedCleared} more are listed below.`;
  for (const f of flags) notices.push({ source: 'select', level: 'warn', code: f.code, text: f.text });

  const ruleIds = (r) =>
    Object.entries(placements)
      .filter(([, p]) => p.rules?.includes(r))
      .map(([id]) => id);
  return {
    placements,
    tiers: { big, worth: worth.slice(0, cap), lane, overflow, list, unranked },
    cards: [...cards, ...lane],
    counts: {
      stories: nStories,
      suppressed: counts.suppressed ?? 0,
      judged: judgedList.length,
      cleared,
      big: big.length,
      cards: cards.length,
      lane: lane.length,
      overflow: overflow.length,
      list: list.length,
    },
    day_type: dayType,
    summary_line: summary,
    banner,
    notices,
    flags,
    rules: {
      guard_fired: ruleIds('guard_fired'),
      floors: [...ruleIds('release_rule'), ...ruleIds('open_weights_rule')],
      bumps: ruleIds('bump'),
      stale: ruleIds('stale_release'),
    },
    release_monitor: releaseMonitor,
    sanity,
  };
}

/**
 * "Didn't make the cut" (§3.8): the top `max` stories below the bar and not in the headline list,
 * by importance + relevance, leaving out repeats and updates, quality and listed-before cuts, and
 * non-AI and avoided topics. The edition shows them and memory keeps them (§3.9): you've seen them.
 */
export function belowCut(sel, judged, max = 5) {
  const listed = new Set(sel.tiers?.list ?? []);
  return Object.entries(sel.placements ?? {})
    .filter(
      ([id, p]) =>
        p.placement === 'below' &&
        !listed.has(id) &&
        judged[id] &&
        !['quality', 'repeat', 'listed_before'].includes(p.below_reason) &&
        p.followup !== 'substantive_update' &&
        judged[id].event_type !== 'not_ai' &&
        !String(judged[id].matched_interest).startsWith('avoid:'),
    )
    .sort(([, a], [, b]) => b.I + b.R - (a.I + a.R))
    .slice(0, max)
    .map(([id]) => id);
}

export default {
  name: 'select',
  async run(ctx, { fetch, assemble, judge }) {
    const health = fetch.health;
    const listedKeys = new Set(
      Object.values(ctx.state.listed ?? {})
        .filter((r) => r.listed_on < ctx.edition && r.until >= ctx.edition)
        .flatMap((r) => r.keys),
    );
    return select(assemble.stories, judge, {
      knownIds: fetch.known_model_ids ?? [],
      counts: {
        items: fetch.items.length,
        streamsOk: health.filter((h) => h.ok).length,
        streamsExpected: health.length,
        suppressed: assemble.suppressed.length,
      },
      listedKeys,
      staleBefore: new Date(new Date(fetch.since).getTime() - SELECT.staleModelHours * 3600e3).toISOString(),
    });
  },
};
