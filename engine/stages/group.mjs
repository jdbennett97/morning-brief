// Stage 4: group units into stories and screen out non-AI and promotional units (docs/DESIGN.md
// §3.3), one bulk call. The answer lists only stories of 2+ units, single units that continue a
// recently shown story, and drops; every unit it doesn't mention is its own story. (Asking the
// bulk model to list all ~220 units lost a quarter of them on 9/25, so omission now means
// "alone".) Code then checks the answer: each unit at most once, official, research and popular
// units never dropped, `continues` only to a recently shown story, no giant stories, and a sane
// keep rate. If the call fails, every unit becomes its own story and the run is degraded.

import { GROUP, LLM } from '../config.mjs';
import { BAND_RANK, evidence } from '../lib/popularity.mjs';
import { promptSchema, promptText } from '../lib/prompts.mjs';
import { truncate } from '../lib/text.mjs';

const DAY_MS = 864e5;
// A title that names AI outright can't be "not_ai" (the bulk model over-drops these; 9/25 replay).
// Only a restore guard: a keyword filter would miss most AI stories, but a match is reliable.
const AI_TERMS = /\b(A\.?I\.?|AGI|LLMs?|GPT[-\w.]*|ChatGPT|Claude|Gemini|Gemma|Llama|Qwen\w*|DeepSeek|Mistral|Grok|Copilot|OpenAI|Anthropic|DeepMind|Hugging ?Face|machine learning|neural|transformers?|agents?|agentic|chatbots?|subagents?|inference|RLHF|fine-?tun\w*)\b/i;
const domainOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };

/** Stories shown in the last `days` days before this edition: [{ id, date, headline }]. */
export function recentShown(memory, edition, days = GROUP.recentDays) {
  const cut = new Date(`${edition}T00:00:00Z`).getTime() - days * DAY_MS;
  return Object.entries(memory ?? {}).flatMap(([id, s]) => {
    const last = (s.shown ?? []).filter((x) => x.date < edition && new Date(`${x.date}T00:00:00Z`).getTime() >= cut).at(-1);
    return last ? [{ id, date: last.date, headline: last.headline }] : [];
  }).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}

/** The UNITS lines: official units first (by vendor, then time), then the rest by time. */
export function unitLines(units, itemsById) {
  const time = (u) => u.earliest_published_at ?? '9999';
  const ordered = [
    ...units.filter((u) => u.official).sort((a, b) => a.vendors.join().localeCompare(b.vendors.join()) || time(a).localeCompare(time(b))),
    ...units.filter((u) => !u.official).sort((a, b) => time(a).localeCompare(time(b)) || a.uid.localeCompare(b.uid)),
  ];
  return ordered.map((u) => {
    const tags = [...u.families].map((f) => (f === 'official' || f === 'research' ? `[${f}]` : f)).join('+');
    const snippet = u.item_ids.map((id) => itemsById.get(id)?.snippet).find(Boolean) ?? '';
    return `${u.uid} | ${tags} | ${domainOf(u.url)} | ${u.title.replace(/\s+/g, ' ')} || ${truncate(snippet.replace(/\s+/g, ' '), 160) ?? ''}`;
  });
}

/**
 * Check and repair one grouping answer. `units` are normalize's units, `bands` uid -> band,
 * `recentIds` the RECENT story ids. Returns { stories, dropped, stats }.
 */
export function checkGrouping(answer, units, { bands = {}, recentIds = new Set() } = {}) {
  const byUid = new Map(units.map((u) => [u.uid, u]));
  const placed = new Set();
  const stats = { duplicates: 0, unknown: 0, restored: 0, singles: 0, split: 0, bad_continues: 0 };
  const stories = [];
  for (const s of answer?.stories ?? []) {
    const ids = [];
    for (const uid of s.units ?? []) {
      if (!byUid.has(uid)) { stats.unknown++; continue; }
      if (placed.has(uid)) { stats.duplicates++; continue; } // a duplicate keeps its first placement
      placed.add(uid);
      ids.push(uid);
    }
    if (!ids.length) continue;
    let continues = s.continues && s.continues !== 'null' ? s.continues : null;
    if (continues && !recentIds.has(continues)) { stats.bad_continues++; continues = null; }
    const story = { unit_ids: ids, headline: s.headline || byUid.get(ids[0]).title, orgs: s.orgs ?? [], models: s.models ?? [], continues, origin: 'llm' };
    if (ids.length > GROUP.maxStoryUnits) { // too big to be one event: split back into its units
      stats.split++;
      stories.push(...ids.map((uid) => ({ unit_ids: [uid], headline: byUid.get(uid).title, orgs: [], models: [], continues: null, origin: 'split' })));
    } else stories.push(story);
  }
  const dropped = [];
  for (const d of answer?.dropped ?? []) {
    const u = byUid.get(d.uid);
    if (!u) { stats.unknown++; continue; }
    if (placed.has(d.uid)) { stats.duplicates++; continue; }
    placed.add(d.uid);
    const protectedUnit = u.official || u.families.includes('research') || BAND_RANK[bands[d.uid] ?? 'low'] >= BAND_RANK.medium
      || (d.reason === 'not_ai' && AI_TERMS.test(u.title));
    if (protectedUnit) { stats.restored++; stories.push({ unit_ids: [d.uid], headline: u.title, orgs: [], models: [], continues: null, origin: 'restored' }); } else dropped.push({ uid: d.uid, reason: d.reason });
  }
  for (const u of units) { // not mentioned: its own story
    if (placed.has(u.uid)) continue;
    stats.singles++;
    stories.push({ unit_ids: [u.uid], headline: u.title, orgs: [], models: [], continues: null, origin: 'single' });
  }
  return { stories, dropped, stats };
}

export default {
  name: 'group',
  llm: true,
  async run(ctx, { normalize }) {
    const { units, items } = normalize;
    const itemsById = new Map(items.map((i) => [i.id, i]));
    const bands = Object.fromEntries(units.map((u) => [u.uid, evidence(u.item_ids.map((id) => itemsById.get(id))).band]));
    const recent = recentShown(ctx.state.stories, ctx.edition);
    const recentIds = new Set(recent.map((r) => r.id));
    const user = [
      `RECENT (stories shown in the last ${GROUP.recentDays} days, as id | shown MM-DD | headline):`,
      recent.length ? recent.map((r) => `${r.id} | shown ${r.date.slice(5)} | ${r.headline}`).join('\n') : '(none)',
      '',
      `UNITS (${units.length}, as uid | family | domain | title || snippet):`,
      unitLines(units, itemsById).join('\n'),
    ].join('\n');

    const notices = [];
    const flags = [];
    let result = null;
    let error = null;
    if (units.length) {
      const res = await ctx.llm.call({ stage: 'group', role: LLM.roles.group, thinkingLevel: LLM.thinking.group, system: promptText('group'), user, schema: promptSchema('group') });
      if (res.ok) result = checkGrouping(res.json, units, { bands, recentIds });
      else error = res.error;
    }
    if (!result && units.length) { // the call failed: every unit is its own story
      result = checkGrouping({ stories: [], dropped: [] }, units);
      for (const s of result.stories) s.origin = 'fallback';
      result.stats = { fallback: true, error };
      flags.push({ level: 'degraded', code: 'group_fallback', text: `Grouping failed (${error}); every item is its own story today` });
    }
    result ??= { stories: [], dropped: [], stats: {} };

    const kept = units.length - result.dropped.length;
    const keepRate = units.length ? kept / units.length : 1;
    Object.assign(result.stats, {
      units: units.length, stories: result.stories.length, kept, keep_rate: Number(keepRate.toFixed(3)),
      dropped_not_ai: result.dropped.filter((d) => d.reason === 'not_ai').length,
      dropped_promo: result.dropped.filter((d) => d.reason === 'promo').length,
    });
    if (units.length && !result.stats.fallback && (keepRate < GROUP.keepRate[0] || keepRate > GROUP.keepRate[1])) {
      flags.push({ level: 'degraded', code: 'keep_rate', text: `Screening looks wrong today (kept ${Math.round(keepRate * 100)}% of items)` });
    }
    for (const f of flags) notices.push({ source: 'group', level: 'warn', code: f.code, text: f.text });
    result.stories.forEach((s, i) => { s.gid = `g${i + 1}`; });
    return { ...result, recent_ids: [...recentIds], notices, flags };
  },
};
