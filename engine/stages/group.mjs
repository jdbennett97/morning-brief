// Stage 4: group units into stories and screen out non-AI and promotional stories (docs/DESIGN.md
// §3.3), one bulk call. The answer lists only stories of 2+ units, single units that continue a
// recently shown story, and stories to drop; every unit it doesn't mention is its own story.
// (Asking the bulk model to list all ~220 units lost a quarter of them on 9/25, so omission now
// means "alone".) Screening is per story, not per unit: when the model dropped units one by one,
// code restored the popular ones as singletons, which split 6 of the 8 gold pairs it missed (9/22,
// 9/24). Code then checks the answer: each unit at most once, a dropped story with an official,
// research or popular unit kept whole, `continues` only to a recently shown story, no giant
// stories, and a sane keep rate. If Azure's content filter refuses the call, it is retried once
// without the units that mention sexual content, which then stand alone. If the call fails, every
// unit becomes its own story and the run is degraded.

import { GROUP, LLM, VENDORS } from '../config.mjs';
import { BAND_RANK, evidence } from '../lib/popularity.mjs';
import { promptSchema, promptText } from '../lib/prompts.mjs';
import { truncate } from '../lib/text.mjs';

const DAY_MS = 864e5;
// A title that names AI outright can't be "not_ai" (the bulk model over-drops these; 9/25 replay).
// Only a restore guard: a keyword filter would miss most AI stories, but a match is reliable.
const AI_TERMS =
  /\b(A\.?I\.?|AGI|LLMs?|GPT[-\w.]*|ChatGPT|Claude|Gemini|Gemma|Llama|Qwen\w*|DeepSeek|Mistral|Grok|Copilot|OpenAI|Anthropic|DeepMind|Hugging ?Face|artificial intelligence|machine learning|neural|transformers?|agents?|agentic|chatbots?|subagents?|inference|RLHF|fine-?tun\w*)\b/i;
const domainOf = (u) => {
  try {
    return new URL(u).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
};
// Hosts where anyone posts: a unit from one of these isn't suspect just for being merged.
const PLATFORMS =
  /(^|\.)(x\.com|twitter\.com|reddit\.com|github\.com|huggingface\.co|arxiv\.org|youtube\.com|news\.ycombinator\.com)$/;
const MODALITY = /\b(TTS|text-to-speech|voice|image|live|embedding|diarization|video)\b/i;
// Every content-filter refusal so far was AI news about sexual images, deepfakes or child abuse
// (docs/DESIGN.md §3.3). Used only after a refusal: the same units group fine on most days.
const SENSITIVE =
  /\b(sex\w*|nud(e|es|ity|ify\w*)|naked|porn\w*|csam|explicit|onlyfans|rape[ds]?|molest\w*|grooming|pedophil\w*|deepfakes?)\b|child (sexual|abuse)|abuse material/i;
const isFilterRefusal = (error) => /content_filter|content management policy/i.test(error ?? '');

/** A URL's path as words ("/tech-industry/artificial-intelligence/x" -> "tech industry artificial intelligence x"), at most 100 characters. */
export function urlWords(u) {
  let path;
  try {
    path = decodeURIComponent(new URL(u).pathname);
  } catch {
    return '';
  }
  return (
    truncate(
      path
        .split(/[/\-_.+]+/)
        .filter((w) => w && !/^\d+$/.test(w) && !/^[0-9a-f]{8,}$/i.test(w) && !/^(html?|php|aspx?)$/i.test(w))
        .join(' '),
      100,
    ) ?? ''
  );
}

/** Stories shown in the last `days` days before this edition: [{ id, date, headline }]. */
export function recentShown(memory, edition, days = GROUP.recentDays) {
  const cut = new Date(`${edition}T00:00:00Z`).getTime() - days * DAY_MS;
  return Object.entries(memory ?? {})
    .flatMap(([id, s]) => {
      const last = (s.shown ?? [])
        .filter((x) => x.date < edition && new Date(`${x.date}T00:00:00Z`).getTime() >= cut)
        .at(-1);
      return last ? [{ id, date: last.date, headline: last.headline }] : [];
    })
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}

/** The UNITS lines: official units first (by vendor, then time), then the rest by time. */
export function unitLines(units, itemsById) {
  const time = (u) => u.earliest_published_at ?? '9999';
  const ordered = [
    ...units
      .filter((u) => u.official)
      .sort((a, b) => a.vendors.join().localeCompare(b.vendors.join()) || time(a).localeCompare(time(b))),
    ...units.filter((u) => !u.official).sort((a, b) => time(a).localeCompare(time(b)) || a.uid.localeCompare(b.uid)),
  ];
  return ordered.map((u) => {
    const tags = [...u.families].map((f) => (f === 'official' || f === 'research' ? `[${f}]` : f)).join('+');
    // No snippet: the URL's path words often say what a bare title doesn't (".../artificial-intelligence/...").
    const snippet =
      u.item_ids.map((id) => itemsById.get(id)?.snippet).find(Boolean) ??
      (urlWords(u.url) ? `(url: ${urlWords(u.url)})` : '');
    return `${u.uid} | ${tags} | ${domainOf(u.url)} | ${u.title.replace(/\s+/g, ' ')} || ${truncate(snippet.replace(/\s+/g, ' '), 160) ?? ''}`;
  });
}

/**
 * Grouping merges worth a look in the report (never undone in code; the M0c review found a code
 * split as likely to break right merges as fix wrong ones). In a story of 2+ units: a community
 * post from a site that is neither a platform, a news outlet seen today, nor a lab's own; or
 * units that name a modality (TTS, Live, Image...) next to units that don't.
 */
export function suspectMerges(stories, unitsById, { outlets = new Set(), isVendorDomain = () => false } = {}) {
  const out = [];
  for (const s of stories.filter((x) => x.unit_ids.length > 1 && ['llm', 'restored'].includes(x.origin))) {
    const units = s.unit_ids.map((uid) => unitsById.get(uid));
    for (const u of units) {
      const host = domainOf(u.url);
      if (
        u.families.every((f) => f === 'community') &&
        !PLATFORMS.test(host) &&
        !outlets.has(host) &&
        !isVendorDomain(host)
      )
        out.push({ gid: s.gid, uid: u.uid, why: `community post from ${host}`, title: u.title });
    }
    const withMode = units.filter((u) => MODALITY.test(u.title));
    if (withMode.length && withMode.length < units.length)
      out.push({
        gid: s.gid,
        uid: withMode.map((u) => u.uid).join(','),
        why: "units name a modality the others don't",
        title: s.headline,
      });
  }
  return out;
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
  const dropped = [];
  // Never dropped: official, research and popular units, and a not_ai unit whose title names AI outright.
  const isProtected = (u, reason) =>
    u.official ||
    u.families.includes('research') ||
    BAND_RANK[bands[u.uid] ?? 'low'] >= BAND_RANK.medium ||
    (reason === 'not_ai' && AI_TERMS.test(`${u.title} ${urlWords(u.url)}`));
  for (const [n, s] of (answer?.stories ?? []).entries()) {
    const ids = [];
    for (const uid of s.units ?? []) {
      if (!byUid.has(uid)) {
        stats.unknown++;
        continue;
      }
      // a duplicate keeps its first placement
      if (placed.has(uid)) {
        stats.duplicates++;
        continue;
      }
      placed.add(uid);
      ids.push(uid);
    }
    if (!ids.length) continue;
    // A dropped story goes as a whole (`story`: its place in the answer, so its units stay one
    // event in the eval); one protected unit keeps all of it, still as one story.
    const drop = ['not_ai', 'promo'].includes(s.drop) ? s.drop : null;
    if (drop && !ids.some((uid) => isProtected(byUid.get(uid), drop))) {
      dropped.push(...ids.map((uid) => ({ uid, reason: drop, story: n })));
      continue;
    }
    if (drop) stats.restored += ids.length;
    let continues = s.continues && s.continues !== 'null' ? s.continues : null;
    if (continues && !recentIds.has(continues)) {
      stats.bad_continues++;
      continues = null;
    }
    const story = {
      unit_ids: ids,
      headline: s.headline || byUid.get(ids[0]).title,
      orgs: s.orgs ?? [],
      models: s.models ?? [],
      continues,
      origin: drop ? 'restored' : 'llm',
    };
    if (ids.length > GROUP.maxStoryUnits) {
      // too big to be one event: split back into its units
      stats.split++;
      stories.push(
        ...ids.map((uid) => ({
          unit_ids: [uid],
          headline: byUid.get(uid).title,
          orgs: [],
          models: [],
          continues: null,
          origin: 'split',
        })),
      );
    } else stories.push(story);
  }
  for (const u of units) {
    // not mentioned: its own story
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
    const bands = Object.fromEntries(
      units.map((u) => [u.uid, evidence(u.item_ids.map((id) => itemsById.get(id))).band]),
    );
    const recent = recentShown(ctx.state.stories, ctx.edition);
    const recentIds = new Set(recent.map((r) => r.id));
    const user = (shown) =>
      [
        `RECENT (stories shown in the last ${GROUP.recentDays} days, as id | shown MM-DD | headline):`,
        recent.length ? recent.map((r) => `${r.id} | shown ${r.date.slice(5)} | ${r.headline}`).join('\n') : '(none)',
        '',
        `UNITS (${shown.length}, as uid | family | domain | title || snippet):`,
        unitLines(shown, itemsById).join('\n'),
      ].join('\n');
    // High thinking uses about 16K tokens before the answer, which counts against maxOutputTokens.
    const callGroup = (shown) =>
      ctx.llm.call({
        stage: 'group',
        role: LLM.roles.group,
        thinkingLevel: LLM.thinking.group,
        timeoutMs: LLM.timeoutMs.group,
        system: promptText('group'),
        user: user(shown),
        schema: promptSchema('group'),
        maxOutputTokens: 65_536,
        expectOutputTokens: 24_000,
      });

    const notices = [];
    const flags = [];
    let result = null;
    let error = null;
    let raw = null;
    let setAside = [];
    if (units.length) {
      let res = await callGroup(units);
      if (!res.ok && isFilterRefusal(res.error)) {
        // Units left out of the prompt are their own stories, so only they lose their grouping.
        setAside = units.filter((u) => SENSITIVE.test(unitLines([u], itemsById)[0]));
        if (setAside.length) {
          const refused = res.error;
          res = await callGroup(units.filter((u) => !setAside.includes(u)));
          const n = `${setAside.length} item${setAside.length === 1 ? '' : 's'}`;
          if (res.ok)
            notices.push({
              source: 'group',
              level: 'warn',
              code: 'group_filter_retry',
              text: `Azure's content filter refused grouping (${refused}); grouped again without ${n} about sexual content, which stand alone today`,
            });
          else res = { ...res, error: `${refused}; again without ${n}: ${res.error}` };
        }
      }
      if (res.ok) {
        raw = res.json;
        result = checkGrouping(res.json, units, { bands, recentIds });
        for (const s of result.stories) if (setAside.some((u) => u.uid === s.unit_ids[0])) s.origin = 'set_aside';
      } else error = res.error;
    }
    if (!result && units.length) {
      // the call failed: every unit is its own story
      result = checkGrouping({ stories: [] }, units);
      for (const s of result.stories) s.origin = 'fallback';
      result.stats = { fallback: true, error };
      flags.push({
        level: 'degraded',
        code: 'group_fallback',
        text: `Grouping failed (${error}); every item is its own story today`,
      });
    }
    result ??= { stories: [], dropped: [], stats: {} };

    // The keep rate counts only units the model may drop (official and research units never are, and
    // it never saw units set aside), and the sanity band applies to the model's own rate, before
    // popular units are restored.
    const droppable = units.filter((u) => !u.official && !u.families.includes('research') && !setAside.includes(u));
    const llmDropped = (raw?.stories ?? [])
      .filter((s) => ['not_ai', 'promo'].includes(s.drop))
      .flatMap((s) => s.units ?? [])
      .filter((uid) => droppable.some((u) => u.uid === uid)).length;
    const llmKeepRate = droppable.length ? 1 - llmDropped / droppable.length : 1;
    const kept = units.length - result.dropped.length;
    Object.assign(result.stats, {
      units: units.length,
      droppable: droppable.length,
      stories: result.stories.length,
      kept,
      keep_rate: Number((droppable.length ? 1 - result.dropped.length / droppable.length : 1).toFixed(3)),
      llm_keep_rate: Number(llmKeepRate.toFixed(3)),
      dropped_not_ai: result.dropped.filter((d) => d.reason === 'not_ai').length,
      dropped_promo: result.dropped.filter((d) => d.reason === 'promo').length,
      set_aside: setAside.length,
    });
    if (
      droppable.length >= 20 &&
      !result.stats.fallback &&
      (llmKeepRate < GROUP.keepRate[0] || llmKeepRate > GROUP.keepRate[1])
    ) {
      flags.push({
        level: 'degraded',
        code: 'keep_rate',
        text: `Screening looks wrong today (kept ${Math.round(llmKeepRate * 100)}% of items)`,
      });
    }
    for (const f of flags) notices.push({ source: 'group', level: 'warn', code: f.code, text: f.text });
    result.stories.forEach((s, i) => {
      s.gid = `g${i + 1}`;
    });
    const outlets = new Set(items.filter((i) => i.source === 'techmeme').map((i) => domainOf(i.url)));
    const suspects = suspectMerges(result.stories, new Map(units.map((u) => [u.uid, u])), {
      outlets,
      isVendorDomain: (h) => Object.values(VENDORS).some((v) => v.domains.some((d) => h === d || h.endsWith(`.${d}`))),
    });
    return { ...result, recent_ids: [...recentIds], suspects, notices, flags, raw_answer: raw };
  },
};
