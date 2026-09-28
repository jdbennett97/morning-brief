// Stage 7 (plain code): judge scores -> tiers (docs/DESIGN.md §3.6). A pure, deterministic
// function, so it can be unit-tested and replayed on saved judge output for $0.

import { SELECT } from '../config.mjs';
import { normModel } from '../lib/canon.mjs';
import { BAND_RANK } from '../lib/popularity.mjs';
import { clampRelevance } from '../lib/profile.mjs';

const VARIANT = /^(prime|turbo|fast|batch|preview|exp|experimental|latest|mini-high|\d{4,8})$/;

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
  return { line: [...t.slice(0, i), m[1]].filter(Boolean).join('-'), version, variant: t.slice(j).some((x) => VARIANT.test(x)) };
}

const cmp = (a, b) => { for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] ?? 0) - (b[i] ?? 0); if (d) return d; } return 0; };

/** True if one of the story's official model ids is a higher version than every known id in its line. */
export function versionBump(story, knownIds) {
  const own = new Set(story.official_model_ids ?? []);
  return (story.official_model_ids ?? []).some((id) => {
    const v = parseVersion(id);
    if (!v || v.variant) return false;
    const same = knownIds.filter((k) => !own.has(k)).map(parseVersion).filter((x) => x && x.line === v.line);
    return same.length > 0 && same.every((x) => cmp(v.version, x.version) > 0);
  });
}

const hasVendorArtifact = (s) => s.official.artifacts.some((a) => a.vendor === s.vendor && a.kind !== 'openrouter_new'); // the lab's own channel
const hasWeights = (s) => s.official.artifacts.some((a) => a.kind === 'hf_org_new');
const laneEligible = (s, j, R) => ['opinion_analysis', 'tool_or_repo', 'research'].includes(j.event_type) && ['analysis', 'primary'].includes(j.source_quality)
  && R >= 4 && BAND_RANK[s.evidence.band] >= BAND_RANK.high;

/** Score and place one story. Returns { placement, below_reason, I, R, rules }. */
export function placeStory(s, j, knownIds) {
  if (!j) return { placement: 'below', below_reason: 'unjudged', I: null, R: null, rules: [] };
  let I = j.importance;
  const R = clampRelevance(j.relevance, j.matched_interest);
  const rules = [];
  // 1. follow-ups: only a story that matched memory can be one; a matched story needs a real update.
  const followup = s.memory.status === 'followup_candidate';
  const status = followup ? (j.followup_status === 'substantive_update' ? 'substantive_update' : 'repeat') : 'not_followup';
  if (status === 'repeat') return { placement: 'below', below_reason: 'repeat', I, R, rules, followup: status };
  let floorOk = true;
  if (status === 'substantive_update') {
    floorOk = j.followup_kind === 'new_artifact' && s.official.artifacts.some((a) => ['hf_org_new', 'openrouter_new', 'changelog'].includes(a.kind));
    if (!floorOk && I > 4) { I = 4; rules.push('followup_cap'); } // a follow-up can't be Big news again
  }
  // 2. release rule, only with the vendor's own confirmation
  if (floorOk) {
    if (j.release_class === 'new_version' && s.official.tier1_vendor && hasVendorArtifact(s) && I < 5) { I = 5; rules.push('release_rule'); }
    if (j.release_class === 'major_open_weights' && hasWeights(s) && I < 5) { I = 5; rules.push('open_weights_rule'); }
  }
  if (j.release_class === 'variant_or_relisting' && I > 2) { I = 2; rules.push('variant_cap'); }
  // 3. popularity bump: never for follow-ups, never at importance <= 2
  if (!followup) {
    if (I === 3 && BAND_RANK[s.evidence.band] >= BAND_RANK.high) { I = 4; rules.push('bump'); } else if (I === 4 && s.evidence.band === 'exceptional' && R >= 3) { I = 5; rules.push('bump'); }
  }
  // 4. release guard: catches a judge that under-called a real release
  if (floorOk && I < 5 && s.official.tier1_vendor && j.event_type === 'model_release' && j.release_class !== 'variant_or_relisting'
    && s.official.independent_confirmations >= 2 && versionBump(s, knownIds)) { I = 5; rules.push('guard_fired'); }
  // 5. placement
  const base = { I, R, rules, followup: status };
  if (['hot_take', 'promotional'].includes(j.source_quality) && I < 5) return { placement: 'below', below_reason: 'quality', ...base };
  if (I === 5) return { placement: 'big', below_reason: null, ...base };
  if ((I >= 4 && R >= 3) || (I >= 3 && R >= 4)) return { placement: 'worth', below_reason: null, ...base };
  if (I >= 4) return { placement: 'overflow', below_reason: null, ...base };
  if (laneEligible(s, j, R)) return { placement: 'lane', below_reason: null, ...base };
  return { placement: 'below', below_reason: 'bar', ...base };
}

/**
 * stories: assembled stories; judge: the judge stage output; counts: { items, streamsOk, streamsExpected, suppressed }.
 * Returns the tiers, placements, honesty copy, notices and flags.
 */
export function select(stories, judge, { knownIds = [], counts = {}, conf = SELECT } = {}) {
  const byId = new Map(stories.map((s) => [s.story_id, s]));
  const notices = [];
  const flags = [];
  const placements = {};
  const releaseStory = (s) => s.official.tier1_vendor && s.official.independent_confirmations >= 2 && versionBump(s, knownIds);

  if (judge.failed) { // never fall back to feed order: only code-confirmed releases, unranked
    const unranked = stories.filter(releaseStory).map((s) => s.story_id);
    for (const s of stories) placements[s.story_id] = { placement: unranked.includes(s.story_id) ? 'unranked' : 'below', below_reason: unranked.includes(s.story_id) ? null : 'judge_failed', I: null, R: null, rules: [] };
    const short = String(judge.error ?? 'no scores').slice(0, 80);
    return {
      placements, tiers: { big: [], worth: [], lane: [], overflow: [], unranked }, cards: [],
      counts: { stories: stories.length, judged: 0, cleared: 0, big: 0, cards: 0, lane: 0, overflow: 0 },
      day_type: 'failed',
      summary_line: `Scanned ${counts.items ?? 0} items from ${counts.streamsOk ?? 0} of ${counts.streamsExpected ?? 0} streams · ${stories.length} stories · ranking failed`,
      banner: unranked.length ? `Ranking failed today (${short}). Confirmed model releases are listed below, unranked.` : `Ranking failed today (${short}). Nothing is shown rather than unranked headlines.`,
      notices, flags: [{ level: 'failed', code: 'judge_failed', text: 'The judge failed' }], rules: { guard_fired: [], floors: [], bumps: [] }, release_monitor: [],
    };
  }

  for (const s of stories) placements[s.story_id] = placeStory(s, judge.judged[s.story_id], knownIds);
  const ev = (id) => byId.get(id).evidence.evidence_score;
  const P = (id) => placements[id];
  const ids = (p) => stories.map((s) => s.story_id).filter((id) => P(id).placement === p);

  // Last defense against duplicate Big cards: release stories with a vendor and a model in common merge.
  const rank = { big: 0, worth: 1, overflow: 2, lane: 3 };
  const shown = stories.filter((s) => s.vendor && rank[P(s.story_id).placement] != null)
    .sort((a, b) => rank[P(a.story_id).placement] - rank[P(b.story_id).placement] || P(b.story_id).I - P(a.story_id).I);
  for (const [n, s] of shown.entries()) {
    if (P(s.story_id).placement === 'merged') continue;
    for (const t of shown.slice(n + 1)) {
      if (t.vendor === s.vendor && P(t.story_id).placement !== 'merged' && t.model_ids.some((m) => s.model_ids.includes(m))) {
        placements[t.story_id] = { ...P(t.story_id), placement: 'merged', merged_into: s.story_id };
      }
    }
  }

  const big = ids('big').sort((a, b) => P(b).R - P(a).R || ev(b) - ev(a));
  const worth = ids('worth').sort((a, b) => P(b).I - P(a).I || P(b).R - P(a).R || ev(b) - ev(a));
  const cap = Math.max(3, conf.cardBudget - big.length);
  const cards = [...big, ...worth.slice(0, cap)];
  const laneAll = ids('lane').sort((a, b) => ev(b) - ev(a));
  const lane = laneAll.slice(0, Math.max(0, Math.min(conf.laneMax, conf.cardBudget - cards.length)));
  for (const id of laneAll.slice(lane.length)) placements[id] = { ...P(id), placement: 'below', below_reason: 'lane_full' };
  const overflow = [...worth.slice(cap), ...ids('overflow')];
  for (const id of worth.slice(cap)) placements[id] = { ...P(id), overflowed: true };
  const cleared = big.length + worth.length + lane.length + ids('overflow').length;

  if (big.length > conf.bigNoticeOver) flags.push({ level: 'degraded', code: 'many_big', text: `Unusually many Big stories today (${big.length})` });
  const judgedList = Object.values(judge.judged);
  if (judgedList.length && !judgedList.some((j) => j.importance >= 3) && stories.some((s) => BAND_RANK[s.evidence.band] >= BAND_RANK.high)) {
    flags.push({ level: 'degraded', code: 'flatline', text: 'Scoring looks off today (no story rated notable despite heavy coverage). Treat the cut with caution.' });
  }

  // Release monitor: every top-lab release artifact and where it landed; a version bump outside Big news gets a notice.
  const releaseMonitor = stories.filter((s) => s.official.tier1_vendor && s.official.artifacts.some((a) => ['openrouter_new', 'changelog', 'hf_org_new'].includes(a.kind)))
    .map((s) => ({ story_id: s.story_id, vendor: s.vendor, refs: s.official.artifacts.map((a) => a.ref).slice(0, 4), headline: s.headline, placement: P(s.story_id).placement, version_bump: versionBump(s, knownIds) }));
  for (const r of releaseMonitor.filter((x) => x.version_bump && x.placement !== 'big' && x.placement !== 'merged')) {
    notices.push({ source: 'select', level: 'warn', code: 'release_missed', text: `Possible missed release: "${r.headline}" (${r.vendor}) is a version bump but landed in ${r.placement}` });
  }

  const dayType = big.length === 0 && cleared <= 3 ? 'quiet' : cleared > cards.length + lane.length ? 'busy' : 'normal';
  const nStories = stories.length;
  const summary = `Scanned ${counts.items ?? 0} items from ${counts.streamsOk ?? 0} of ${counts.streamsExpected ?? 0} streams · ${nStories} stories · ${cleared} cleared the bar`;
  let banner = null;
  if (cleared === 0) {
    const closest = stories.map((s) => ({ s, p: P(s.story_id), j: judge.judged[s.story_id] }))
      .filter(({ p, j }) => j && p.below_reason !== 'quality' && !String(j.matched_interest).startsWith('avoid:'))
      .sort((a, b) => (b.p.I + b.p.R) - (a.p.I + a.p.R))[0];
    banner = closest ? `Nothing cleared the bar today. Closest call: "${closest.s.headline}" (I${closest.p.I}·R${closest.p.R}: ${closest.j.importance_reason}).` : 'Nothing cleared the bar today.';
  } else if (dayType === 'quiet') banner = `Quiet day: ${cleared} of ${nStories} stories cleared the bar.`;
  else if (dayType === 'busy') banner = `Busy day: ${cleared} stories cleared the bar. Showing the top ${cards.length + lane.length}; ${overflow.length} more are listed below.`;
  for (const f of flags) notices.push({ source: 'select', level: 'warn', code: f.code, text: f.text });

  const ruleIds = (r) => Object.entries(placements).filter(([, p]) => p.rules?.includes(r)).map(([id]) => id);
  return {
    placements,
    tiers: { big, worth: worth.slice(0, cap), lane, overflow },
    cards: [...cards, ...lane],
    counts: { stories: nStories, suppressed: counts.suppressed ?? 0, judged: judgedList.length, cleared, big: big.length, cards: cards.length, lane: lane.length, overflow: overflow.length },
    day_type: dayType, summary_line: summary, banner, notices, flags,
    rules: { guard_fired: ruleIds('guard_fired'), floors: [...ruleIds('release_rule'), ...ruleIds('open_weights_rule')], bumps: ruleIds('bump') },
    release_monitor: releaseMonitor,
  };
}

export default {
  name: 'select',
  async run(ctx, { fetch, assemble, judge }) {
    const health = fetch.health;
    const out = select(assemble.stories, judge, {
      knownIds: fetch.known_model_ids ?? [],
      counts: { items: fetch.items.length, streamsOk: health.filter((h) => h.ok).length, streamsExpected: health.length, suppressed: assemble.suppressed.length },
    });
    // Overflow headlines listed in the last 3 days (§3.9) aren't listed again.
    const listedKeys = new Set(Object.values(ctx.state.listed ?? {}).filter((r) => r.listed_on < ctx.edition && r.until >= ctx.edition).flatMap((r) => r.keys));
    const byId = new Map(assemble.stories.map((s) => [s.story_id, s]));
    out.tiers.overflow = (out.tiers.overflow ?? []).filter((id) => {
      if (!byId.get(id).keys.some((k) => listedKeys.has(k))) return true;
      out.placements[id] = { ...out.placements[id], placement: 'below', below_reason: 'listed_before' };
      return false;
    });
    return out;
  },
};
