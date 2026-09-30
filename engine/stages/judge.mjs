// Stage 6: score every story on importance and relevance, with typed labels (docs/DESIGN.md §3.5,
// §5). Stories are shuffled with a seed from the date and judged in parallel chunks; the rubric
// is absolute, so chunking doesn't change scores. Code checks the answer: every id exactly once
// (missing ids retried once), valid scores and member ids. A truncated, timed-out or dropped
// chunk is split in half. Whatever the judge model leaves unscored (it failed, or left ids out
// twice) goes to the backup model, and the run is degraded; if nothing is scored at all, the
// judge has failed (and select falls back to confirmed releases only). With labels from earlier
// days, each chunk's USER TASTE EXAMPLES list your ratings of the stories most like its stories
// (lib/taste.mjs, D8); --no-taste leaves them out. Then the reader step predicts your own rating of
// every judged story (lib/reader.mjs); --no-reader skips it.

import { JUDGE, LLM, PROFILE_PATH, VENDORS } from '../config.mjs';
import { loadProfile, profileText } from '../lib/profile.mjs';
import { anchorsText, fill, promptSchema, promptText, shortHash } from '../lib/prompts.mjs';
import { readerPass } from '../lib/reader.mjs';
import { similarRatings, textOfStory } from '../lib/taste.mjs';
import { truncate } from '../lib/text.mjs';

const TIER1 = Object.entries(VENDORS).filter(([, v]) => v.tier1).map(([k]) => k);
const X_HANDLE = /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/([^/?#]+)\/status/;
const mmdd = (iso) => (iso ? iso.slice(5, 10) : null);

/** Where a member comes from, as the judge sees it: an X post shows its account (a lab's own post vs a recap account). */
const whereOf = (m) => { const h = X_HANDLE.exec(m.url ?? ''); return h && h[1] !== 'i' ? `x.com/${h[1]}` : m.domain; };

/** The models line: each named model and when it was first listed, so coverage of an earlier release isn't read as a launch. */
function modelsLine(s, since) {
  const parts = (s.model_dates ?? []).map((m) => {
    if (!m.known) return `${m.id} (not listed anywhere before)`;
    if (!m.at) return `${m.id} (listed before this run)`;
    return `${m.id} (listed ${mmdd(m.at)}${m.at < since ? ', before this window' : ''})`;
  });
  return parts.length ? `models: ${parts.join('; ')}` : null;
}

/** Deterministic shuffle (mulberry32 seeded from a string). */
export function seededShuffle(list, seed) {
  let a = parseInt(shortHash(seed), 16) >>> 0;
  const rand = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}

/**
 * One story as the judge sees it; `sid` is its short id (S01), `since` the window start (ISO).
 * Returns { text, members }.
 */
export function storyBlock(s, sid, since = '') {
  const members = [...s.members].sort((a, b) => (a.kind === 'primary' ? 0 : 1) - (b.kind === 'primary' ? 0 : 1)).slice(0, JUDGE.maxMembers);
  const mem = s.memory.status === 'followup_candidate'
    ? `shown ${s.memory.shown_date.slice(5)}: "${truncate(s.memory.shown_facts ?? '', 300)}"; new since shown: ${s.memory.new_items.map((i) => `${i.domain}: "${i.title}"`).join('; ') || '(new links)'}`
    : 'none';
  const lines = [
    `[${sid}] ${s.headline}`,
    s.lab_watch.length ? `lab_watch: ${s.lab_watch.slice(0, 6).join('; ')}` : null,
    modelsLine(s, since),
    `memory: ${mem}`,
    'members:',
    ...members.map((m, i) => ` - m${i + 1} [${m.kind}] ${whereOf(m)}${m.date ? ` ${mmdd(m.date)}` : ''}: "${truncate(m.title, 160)}"${m.snippet ? ` — ${truncate(m.snippet.replace(/\s+/g, ' '), JUDGE.snippetChars)}` : ''}`),
  ];
  return { text: lines.filter(Boolean).join('\n'), members };
}

export function judgeSetup(profile) {
  const system = fill(promptText('judge.system'), { tier1_vendors: TIER1.join(', '), anchors: anchorsText() });
  const schema = promptSchema('judge');
  schema.properties.stories.items.properties.matched_interest.enum = profile.interests;
  return { system, schema, version: shortHash(system, JSON.stringify(schema)) };
}

/** Check one chunk's answer against its stories: { results: Map sid -> parsed, missing: [sid], bad, coerced } */
export function checkJudged(answer, blocks, interests) {
  const results = new Map();
  let bad = 0; // entries thrown away: unknown or repeated ids, scores out of range
  let coerced = 0; // matched_interest outside the enum, set to 'none'
  for (const r of answer?.stories ?? []) {
    const b = blocks.get(r.story_id);
    if (!b || results.has(r.story_id)) { bad++; continue; }
    const importance = Number(r.importance);
    const relevance = Number(r.relevance);
    if (!(importance >= 1 && importance <= 5) || !(relevance >= 1 && relevance <= 5)) { bad++; continue; }
    const m = /^m(\d+)$/.exec(r.best_member_id ?? '');
    const best = b.members[(m ? Number(m[1]) : 1) - 1] ?? b.members[0];
    if (!interests.includes(r.matched_interest)) coerced++;
    results.set(r.story_id, {
      ...r, importance, relevance,
      matched_interest: interests.includes(r.matched_interest) ? r.matched_interest : 'none',
      best_member_id: best?.id ?? null,
    });
  }
  return { results, missing: [...blocks.keys()].filter((sid) => !results.has(sid)), bad, coerced };
}

export default {
  name: 'judge',
  llm: true,
  async run(ctx, { assemble }) {
    const profile = ctx.profile ?? loadProfile(PROFILE_PATH);
    const { system, schema, version } = judgeSetup(profile);
    const stories = seededShuffle(assemble.stories, ctx.edition);
    const sids = new Map(stories.map((s, i) => [`S${String(i + 1).padStart(2, '0')}`, s]));
    // `window_since` lets the release backtest judge several days' stories in one call, each against its own window.
    const blocks = new Map([...sids].map(([sid, s]) => [sid, storyBlock(s, sid, s.window_since ?? ctx.since.toISOString())]));
    const windowH = Math.round((ctx.now - ctx.since) / 3600e3);
    const taste = ctx.noTaste || !ctx.labels?.length ? { lines: new Map(), pool: 0, error: null }
      : await similarRatings(ctx.llm, stories.map(textOfStory), ctx.labels, ctx.edition);
    const sidList = [...sids.keys()];
    const tasteOf = new Map([...taste.lines].map(([i, line]) => [sidList[i], line]));
    const examples = (ids) => {
      const lines = ids.filter((sid) => tasteOf.has(sid)).map((sid) => `[${sid}] ${tasteOf.get(sid)}`);
      return lines.length ? `your ratings (must > want > meh > no) of the past stories most like these:\n${lines.join('\n')}` : '(none yet)';
    };
    const userFor = (ids) => fill(promptText('judge.user'), {
      date: ctx.edition, window_h: windowH, profile: profileText(profile), examples: examples(ids),
      n: ids.length, stories: ids.map((sid) => blocks.get(sid).text).join('\n\n'),
    });

    const calls = [];
    const results = new Map();
    const checks = { bad: 0, coerced: 0 };
    let backupUsed = false;
    const modelVersions = new Set();
    // Each model gets its own time budget, so a judge model that ate its time still leaves the backup its turn.
    const deadline = { judge: Date.now() + JUDGE.budgetMs, backup: Infinity };
    // Judge `ids` with `role`. A truncated, timed-out or dropped call is split in half (depth <= 2),
    // since shorter answers fail less; both halves are tried. Dropped connections aren't retried at
    // the same size (splitting replaces that), which also spares the judge model's daily quota.
    // Returns an error or null.
    const SPLIT = /^(max_tokens|timeout|network:)/;
    const judgeIds = async (ids, role, depth = 0) => {
      if (!ids.length) return null;
      if (Date.now() > deadline[role]) return `time_budget (${JUDGE.budgetMs / 60_000} min for the ${role === 'judge' ? 'judge' : 'backup'} model)`;
      const res = await ctx.llm.call({
        stage: 'judge', role, system, user: userFor(ids), schema, thinkingLevel: role === 'judge' ? LLM.thinking.judge : LLM.thinking.judge_backup,
        maxOutputTokens: 65_536, expectOutputTokens: 250 * ids.length + 4000, retryNetwork: false,
      });
      calls.push({ role, n: ids.length, ok: res.ok, error: res.error });
      if (res.ok && res.entry.model_version) modelVersions.add(res.entry.model_version);
      if (!res.ok && SPLIT.test(res.error) && depth < 2 && ids.length > 1) {
        const half = Math.ceil(ids.length / 2);
        const first = await judgeIds(ids.slice(0, half), role, depth + 1);
        const second = await judgeIds(ids.slice(half), role, depth + 1);
        return first ?? second;
      }
      if (!res.ok) return res.error;
      const checked = checkJudged(res.json, new Map(ids.map((sid) => [sid, blocks.get(sid)])), profile.interests);
      for (const [sid, r] of checked.results) results.set(sid, { ...r, judged_by: role });
      checks.bad += checked.bad;
      checks.coerced += checked.coerced;
      return null;
    };
    const chunkSize = Math.ceil(sids.size / JUDGE.chunks) || 1;
    const chunksOf = (list) => { const out = []; for (let i = 0; i < list.length; i += chunkSize) out.push(list.slice(i, i + chunkSize)); return out; };
    const pending = () => [...sids.keys()].filter((sid) => !results.has(sid));

    // --backup-judge (label batches) skips the judge model, so its daily quota stays untouched.
    const errors = ctx.backupJudge ? [] : await Promise.all(chunksOf([...sids.keys()]).map((c) => judgeIds(c, 'judge')));
    let error = errors.find(Boolean) ?? null;
    let missing = pending();
    if (missing.length && !error && !ctx.backupJudge) { // ids the judge left out: retried once
      error = await judgeIds(missing, 'judge');
      missing = pending();
      if (missing.length) error ??= `the judge left out ${missing.length} ${missing.length === 1 ? 'story' : 'stories'} twice`;
    }
    if (missing.length) { // whatever is still unscored goes to the backup model, in the same chunk size
      backupUsed = true;
      deadline.backup = Date.now() + JUDGE.budgetMs;
      const backupErrors = await Promise.all(chunksOf(missing).map((c) => judgeIds(c, 'backup')));
      missing = pending();
      const backupError = backupErrors.find(Boolean);
      if (backupError) error = error ? `${error}; backup: ${backupError}` : `backup: ${backupError}`;
    }

    const flags = [];
    const failed = sids.size > 0 && missing.length === sids.size;
    const byBackup = [...results.values()].filter((r) => r.judged_by === 'backup').length;
    if (failed) flags.push({ level: 'failed', code: 'judge_failed', text: `Ranking failed today (${error ?? 'no scores returned'})` });
    else if (backupUsed && byBackup) flags.push({ level: 'degraded', code: 'judge_backup', text: byBackup === results.size ? 'Ranked by the backup model today' : `${byBackup} of ${sids.size} stories ranked by the backup model today` });
    if (!failed && missing.length) flags.push({ level: 'degraded', code: 'judge_partial', text: `${missing.length} of ${sids.size} stories could not be ranked today` });
    const judged = Object.fromEntries([...results].map(([sid, r]) => [sids.get(sid).story_id, { sid, ...r, story_id: sids.get(sid).story_id }]));
    const thinking = `${LLM.thinking.judge}${backupUsed ? `/${LLM.thinking.judge_backup}` : ''}`;
    // The reader step (D8): your predicted rating of every judged story; --no-reader skips it.
    const reader = failed || ctx.noReader ? null : await readerPass(ctx.llm, stories.filter((s) => judged[s.story_id]), { edition: ctx.edition });
    if (reader?.error) flags.push({ level: 'degraded', code: 'reader_failed', text: `Picked by importance today (the reader step failed: ${reader.error.slice(0, 80)})` });
    return {
      judged,
      unjudged: failed ? [] : missing.map((sid) => sids.get(sid).story_id),
      judge_version: `j1:${backupUsed ? `${LLM.models.judge}+backup` : LLM.models.judge}:${thinking}:${[...modelVersions].sort().join('+') || 'none'}:${version}${tasteOf.size ? '+taste' : ''}${reader && !reader.error ? `+reader:${reader.version}` : ''}`,
      taste: { labels: taste.pool, stories: tasteOf.size, error: taste.error },
      reader,
      backup_used: backupUsed, judged_by_backup: byBackup, failed, error, calls, checks,
      notices: flags.map((f) => ({ source: 'judge', level: 'warn', code: f.code, text: f.text })),
      flags,
    };
  },
};
