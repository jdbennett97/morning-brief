#!/usr/bin/env node
// L1 release backtest (docs/DESIGN.md §1 L1, §10 M0c gate 3), on the official streams only
// (OpenRouter, HF orgs, Lab Watch). Each day from backfilled official-only recordings
// (tools/backfill.mjs --official) runs through group and assemble; the stories of all days are
// then judged together (the rubric is absolute, so pooling days doesn't change scores and saves
// the judge's daily quota), and select places each day's stories. Every L1 release must land in
// Big news on the first day it appears; the listed variants must stay below.
//
//   node tools/backfill.mjs 2026-08-31 2026-09-24 --official
//   node tools/backtest.mjs 2026-08-31 2026-09-24            -> out/backtest/<first>_<last>/report.json
//   --no-judge   stop after group and assemble (e.g. while the judge's daily quota is used up)
//   --judge-model=<id>  judge with another model than LLM.models.judge (e.g. azure:gpt-6-sol)
//   --judge-effort=<low|medium|high>  the judge's reasoning effort (default LLM.thinking.judge)
// Scores are kept in judge-<model>-<effort>-<prompt version>.json, so a changed prompt, model or effort is judged again.
//   --refresh    redo fetch, normalize and assemble from the recordings (no LLM calls), keeping
//                each day's saved grouping; needed after a code change to those stages

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { LLM, PROFILE_PATH, SELECT } from '../engine/config.mjs';
import { createLlm } from '../engine/lib/llm.mjs';
import { loadProfile } from '../engine/lib/profile.mjs';
import judgeStage, { judgeSetup } from '../engine/stages/judge.mjs';
import { select } from '../engine/stages/select.mjs';

// The L1 lists (§1). Matched against a story's headline, model ids and lab_watch lines.
const MUST_BIG = {
  'Fable 5.1': /fable[- ]?5[.-]1/i,
  'Gemini 3.8 Flash': /gemini[- ]?3[.-]8[- ]?flash(?![- ]?(tts|lite|live|image|text))/i,
  'Muse Spark 1.3': /muse[- ]?spark[- ]?1[.-]3/i,
  'GPT-6 Astra': /gpt[- ]?6[- ]?astra/i,
  'DeepSeek V4.1 Flash': /deepseek[- ]?v4[.-]1[- ]?flash/i,
  'Grok 4.7': /grok[- ]?4[.-]7/i,
  'GPT-6 Sol/Luna': /gpt[- ]?6[- ]?(sol|luna)/i,
};
const MUST_NOT_BIG = {
  'GLM 5.3 Prime': /glm[- ]?5[.-]3[- ]?prime/i,
  'Space Bunny Alpha': /space[- ]?bunny/i,
  'Ember-1': /ember[- ]?1\b/i,
};

const [from, to] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const NO_JUDGE = process.argv.includes('--no-judge');
const JUDGE_MODEL = process.argv.find((a) => a.startsWith('--judge-model='))?.slice('--judge-model='.length) || null;
if (JUDGE_MODEL) {
  LLM.maxRequestsPerRun[JUDGE_MODEL] ??= LLM.maxRequestsPerRun[LLM.models.judge];
  LLM.models.judge = JUDGE_MODEL;
}
const JUDGE_EFFORT = process.argv.find((a) => a.startsWith('--judge-effort='))?.slice('--judge-effort='.length) || null;
if (JUDGE_EFFORT) {
  if (!['low', 'medium', 'high'].includes(JUDGE_EFFORT))
    throw new Error(`--judge-effort=${JUDGE_EFFORT}: use low, medium or high`);
  LLM.thinking.judge = JUDGE_EFFORT;
}
const REFRESH = process.argv.includes('--refresh');
const ONLY = 'openrouter,hf_orgs,labwatch';
if (!from || !to) {
  console.error('usage: node tools/backtest.mjs <first YYYY-MM-DD> <last YYYY-MM-DD>');
  process.exitCode = 1;
} else process.exitCode = await main();

async function main() {
  if (fs.existsSync('.env')) process.loadEnvFile('.env');
  const outDir = path.join('out', 'backtest', `${from}_${to}`);
  fs.mkdirSync(outDir, { recursive: true });
  const days = [];
  for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d = new Date(d.getTime() + 864e5))
    days.push(d.toISOString().slice(0, 10));

  // 1. Each day through group and assemble (one bulk call per day), skipping days already done.
  const perDay = {};
  const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
  for (const day of days) {
    const rec = path.join('out', 'backfill', `${day}-official`);
    const runDir = path.join(outDir, day);
    const assembled = path.join(runDir, '05-assemble.json');
    const run = (...args) =>
      execFileSync(process.execPath, ['engine/run.mjs', '--replay', rec, '--only', ONLY, ...args, '--out', runDir], {
        stdio: 'inherit',
      });
    if (!fs.existsSync(assembled)) run('--until', 'assemble');
    else if (REFRESH) {
      // Fetch and normalize are deterministic from the recording; the saved grouping still applies
      // as long as the units come out the same.
      const before = read(path.join(runDir, '03-normalize.json')).units.map((u) => u.title);
      run('--until', 'normalize');
      const after = read(path.join(runDir, '03-normalize.json')).units.map((u) => u.title);
      if (JSON.stringify(before) !== JSON.stringify(after))
        throw new Error(`${day}: units changed; delete ${runDir} to regroup`);
      run('--from', 'assemble', '--until', 'assemble');
    }
    perDay[day] = { fetch: read(path.join(runDir, '01-fetch.json')), assemble: read(assembled) };
  }

  if (NO_JUDGE) {
    console.log(`grouped ${days.length} days; stopping before the judge (--no-judge)`);
    return 0;
  }

  // 2. Judge every distinct story once (the same release shows on consecutive days of 48 h windows),
  // each against the window of the first day it appears (its model dates read "before this window" or not).
  const byKeys = new Map();
  for (const day of days)
    for (const s of perDay[day].assemble.stories) {
      const k = s.keys.join(' ') || s.item_ids.join(' ');
      if (!byKeys.has(k))
        byKeys.set(k, { ...s, story_id: `bt${byKeys.size + 1}`, window_since: perDay[day].fetch.since });
    }
  const judgedFile = path.join(
    outDir,
    `judge-${LLM.models.judge.replace(/[^\w.-]+/g, '_')}-${LLM.thinking.judge}-${judgeSetup(loadProfile(PROFILE_PATH)).version.slice(0, 8)}.json`,
  );
  let judge = fs.existsSync(judgedFile) ? JSON.parse(fs.readFileSync(judgedFile, 'utf8')) : null;
  if (!judge) {
    const llm = createLlm({
      apiKey: process.env.GEMINI_API_KEY,
      azure: { endpoint: process.env.AZURE_OPENAI_ENDPOINT, apiKey: process.env.AZURE_OPENAI_API_KEY },
      dir: path.join(outDir, 'llm'),
    });
    const now = new Date(`${to}T13:05:00Z`);
    judge = await judgeStage.run(
      { edition: to, now, since: new Date(now - 48 * 3600e3), llm, profile: loadProfile(PROFILE_PATH) },
      { assemble: { stories: [...byKeys.values()] } },
    );
    judge.llm = llm.log;
    fs.writeFileSync(judgedFile, JSON.stringify(judge, null, 1));
  }
  if (judge.failed) {
    console.error(`judge failed: ${judge.error}`);
    return 3;
  }

  // 3. Select per day, with that day's known model ids; then find each L1 release.
  const placements = [];
  for (const day of days) {
    const stories = perDay[day].assemble.stories.map((s) => ({
      ...s,
      story_id: byKeys.get(s.keys.join(' ') || s.item_ids.join(' ')).story_id,
    }));
    const judged = Object.fromEntries(stories.map((s) => [s.story_id, judge.judged[s.story_id]]).filter(([, j]) => j));
    const staleBefore = new Date(
      new Date(perDay[day].fetch.since).getTime() - SELECT.staleModelHours * 3600e3,
    ).toISOString();
    const out = select(
      stories,
      { judged, failed: false },
      { knownIds: perDay[day].fetch.known_model_ids ?? [], staleBefore },
    );
    for (const s of stories) {
      const text = [s.headline, ...s.model_ids, ...s.lab_watch].join(' ');
      const p = out.placements[s.story_id];
      const j = judge.judged[s.story_id];
      placements.push({
        day,
        story_id: s.story_id,
        headline: s.headline,
        text,
        vendor: s.vendor,
        placement: p.placement,
        I: p.I,
        R: p.R,
        rules: p.rules,
        release_class: j?.release_class,
        importance_raw: j?.importance,
        reason: j?.importance_reason,
      });
    }
  }
  const check = (lists, wantBig) =>
    Object.entries(lists).map(([name, re]) => {
      const hits = placements.filter((p) => re.test(p.text));
      const first = hits[0]?.day ?? null;
      const onFirst = hits.filter((p) => p.day === first);
      const big = onFirst.some((p) => p.placement === 'big');
      return {
        name,
        found: hits.length > 0,
        first_day: first,
        big_on_first_day: big,
        pass: hits.length > 0 && (wantBig ? big : !hits.some((p) => p.placement === 'big')),
        stories: onFirst.map(
          (p) => `${p.placement} I${p.I}·R${p.R} ${p.release_class} [${p.rules.join(',')}] ${p.headline}`,
        ),
      };
    });
  const must = check(MUST_BIG, true);
  const not = check(MUST_NOT_BIG, false);
  const report = {
    days: days.length,
    stories_judged: byKeys.size,
    judge_model: judge.backup_used ? `${LLM.models.backup} (backup)` : LLM.models.judge,
    judge_version: judge.judge_version,
    l1_pass: must.every((r) => r.pass) && not.every((r) => r.pass),
    must_be_big: must,
    must_stay_below: not,
    big_by_day: Object.fromEntries(
      days.map((d) => [d, placements.filter((p) => p.day === d && p.placement === 'big').map((p) => p.headline)]),
    ),
    llm_calls: (judge.llm ?? []).map((c) => ({
      model: c.model,
      ms: c.ms,
      in: c.input_tokens,
      out: c.output_tokens,
      thinking: c.thinking_tokens,
      error: c.error,
    })),
  };
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 1));
  fs.writeFileSync(path.join(outDir, 'placements.json'), JSON.stringify(placements, null, 1));
  console.log(
    `L1 ${report.l1_pass ? 'PASS' : 'FAIL'} · ${report.stories_judged} stories judged by ${report.judge_model}`,
  );
  for (const r of [...must, ...not])
    console.log(
      `  ${r.pass ? 'ok  ' : 'FAIL'} ${r.name}: ${r.found ? `first ${r.first_day}; ${r.stories.join(' | ')}` : 'not found in the official streams'}`,
    );
  return report.l1_pass ? 0 : 2;
}
