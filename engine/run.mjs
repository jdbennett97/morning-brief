#!/usr/bin/env node
// Morning Brief engine CLI (docs/DESIGN.md §7). Stages: fetch → extract → normalize → group →
// assemble → judge → select → cards → remember → report. Every stage output is saved as
// NN-<stage>.json in the run folder, so --from can resume from saved outputs.
//
//   node engine/run.mjs                          live dry run; outputs in out/runs/<edition>/ (a rerun: <edition>-<HHMMSS>/)
//   node engine/run.mjs --no-llm                 sources only: fetch → normalize → report
//   node engine/run.mjs --replay <recording dir> replay a recorded day (a probe dir, a run's http/ dir or a backfill)
//   node engine/run.mjs --replay <dir> --from judge   rerun from a stage on the saved outputs (iterate prompts cheaply)
//   node engine/run.mjs --only hn,reddit         a subset of streams
//   node engine/run.mjs --until group            stop after a stage (e.g. before the judge spends quota)
//   --out <dir>        the run folder (default from the edition; required for --from on a live run)
//   --state <dir>      state to diff against (live default out/state; replay default: none = bootstrap)
//   --no-state-write   don't save state after a live run
//   --save-state       save state after a replay too (to replay recorded days in sequence)
//   --now <iso>        override the clock (replay defaults to the recording time)
//   --backup-judge     rank with the backup model only, sparing the judge model's daily quota (label batches)
//   --judge-model <id> judge with another model, with the judge's request cap: a Gemini id (gemini-3.7-flash)
//                      or an Azure deployment (azure:gpt-6-sol; needs AZURE_OPENAI_ENDPOINT and _API_KEY in .env)
//   --judge-effort <e> the judge's reasoning effort: low, medium or high (default LLM.thinking.judge)
// State is saved only by a run that didn't fail, ran fetch itself (not --from) and got as far as
// remember, so a run that stops early can't mark releases seen without remembering what it showed
// (a --no-llm run saves once normalize is done).
// Exit code: 0 ok, 2 some sources failed, 3 the edition failed, 1 crash.

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HTTP, LLM, PROFILE_PATH, UA } from './config.mjs';
import { createHttp } from './lib/http.mjs';
import { createLlm } from './lib/llm.mjs';
import { loadProfile } from './lib/profile.mjs';
import { loadState, saveState } from './lib/state.mjs';
import { runStatus } from './lib/status.mjs';
import { editionDate, windowStart } from './lib/time.mjs';

const STAGES = ['fetch', 'extract', 'normalize', 'group', 'assemble', 'judge', 'select', 'cards', 'remember', 'report'];
const NO_LLM = ['fetch', 'normalize', 'report'];
const STAGES_DIR = fileURLToPath(new URL('./stages/', import.meta.url));
const fileOf = (dir, name) => path.join(dir, `${String(STAGES.indexOf(name) + 1).padStart(2, '0')}-${name}.json`);

const { values: opt } = parseArgs({
  options: {
    replay: { type: 'string' },
    only: { type: 'string' },
    until: { type: 'string' },
    from: { type: 'string' },
    out: { type: 'string' },
    state: { type: 'string' },
    'no-state-write': { type: 'boolean', default: false },
    'save-state': { type: 'boolean', default: false },
    'no-llm': { type: 'boolean', default: false },
    now: { type: 'string' },
    'backup-judge': { type: 'boolean', default: false },
    'judge-model': { type: 'string' },
    'judge-effort': { type: 'string' },
  },
});

function recordingTime(dir) {
  for (const f of ['summary.json', 'run.json']) {
    try {
      return new Date(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).at);
    } catch {
      /* next */
    }
  }
  return null;
}

async function main() {
  if (fs.existsSync('.env')) process.loadEnvFile('.env');
  const stages = opt['no-llm'] ? NO_LLM : STAGES;
  for (const k of ['until', 'from'])
    if (opt[k] && !stages.includes(opt[k])) throw new Error(`--${k} ${opt[k]}: not a stage (${stages.join(', ')})`);
  const replay = Boolean(opt.replay);
  if (replay && !fs.existsSync(opt.replay)) throw new Error(`replay dir not found: ${opt.replay}`);
  const now = opt.now ? new Date(opt.now) : (replay && recordingTime(opt.replay)) || new Date();
  if (Number.isNaN(now.getTime())) throw new Error('could not determine the run time; pass --now <iso>');
  const edition = editionDate(now);
  let outDir =
    opt.out ??
    path.join('out', 'runs', replay ? `${edition}-replay-${path.basename(path.resolve(opt.replay))}` : edition);
  if (opt.from && !fs.existsSync(outDir))
    throw new Error(`--from needs the earlier run's folder: ${outDir} not found (pass --out)`);
  // Another live run of the same edition gets its own folder: the earlier run already advanced
  // state, so overwriting its outputs and recordings would lose what it found.
  if (!replay && !opt.out && !opt.from && fs.existsSync(outDir))
    outDir = `${outDir}-${now.toISOString().slice(11, 19).replace(/:/g, '')}`;
  fs.mkdirSync(outDir, { recursive: true });

  const stateDir = opt.state ?? (replay ? null : path.join('out', 'state'));
  const state = loadState(stateDir);
  const http = createHttp({
    mode: replay ? 'replay' : 'live',
    dir: replay ? opt.replay : path.join(outDir, 'http'),
    userAgent: UA,
    ...HTTP,
  });
  if (!replay && !opt.from)
    fs.writeFileSync(path.join(outDir, 'http', 'run.json'), JSON.stringify({ at: now.toISOString() }));
  if (opt['judge-model']) {
    LLM.maxRequestsPerRun[opt['judge-model']] ??= LLM.maxRequestsPerRun[LLM.models.judge];
    LLM.models.judge = opt['judge-model'];
  }
  if (opt['judge-effort']) {
    if (!['low', 'medium', 'high'].includes(opt['judge-effort']))
      throw new Error(`--judge-effort ${opt['judge-effort']}: use low, medium or high`);
    LLM.thinking.judge = opt['judge-effort'];
  }
  const llm = opt['no-llm']
    ? null
    : createLlm({
        apiKey: process.env.GEMINI_API_KEY,
        azure: { endpoint: process.env.AZURE_OPENAI_ENDPOINT, apiKey: process.env.AZURE_OPENAI_API_KEY },
        dir: path.join(outDir, 'llm'),
      });

  const ctx = {
    edition,
    now,
    since: windowStart(now, null),
    replay,
    outDir,
    http,
    llm,
    state,
    profile: opt['no-llm'] ? null : loadProfile(PROFILE_PATH),
    only: opt.only ? opt.only.split(',').map((s) => s.trim()) : null,
    backupJudge: opt['backup-judge'],
  };
  console.log(
    `Edition ${edition} · ${replay ? `replay of ${opt.replay}` : 'live'} · window from ${ctx.since.toISOString()}${opt.from ? ` · from ${opt.from}` : ''}`,
  );

  const outputs = {};
  const start = opt.from ? stages.indexOf(opt.from) : 0;
  let stopped = false;
  for (const [i, name] of stages.entries()) {
    if (name === 'report') break; // runs last, once the status is known
    if (i < start) {
      outputs[name] = JSON.parse(fs.readFileSync(fileOf(outDir, name), 'utf8'));
      continue;
    }
    const stage = (await import(pathToFileURL(path.join(STAGES_DIR, `${name}.mjs`)).href)).default;
    const t0 = Date.now();
    outputs[name] = await stage.run(ctx, outputs);
    fs.writeFileSync(fileOf(outDir, name), JSON.stringify(outputs[name], null, 1));
    console.log(`  ${name}: ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    if (opt.until === name) {
      stopped = true;
      break;
    }
  }

  ctx.status = runStatus(outputs, llm?.log);
  if (outputs.normalize)
    outputs.report = await (
      await import(pathToFileURL(path.join(STAGES_DIR, 'report.mjs')).href)
    ).default.run(ctx, outputs);
  else if (outputs.fetch) printHealth(outputs.fetch);

  const complete = opt['no-llm'] ? !stopped || opt.until === 'normalize' : Boolean(outputs.remember) && start === 0;
  const mayWrite = stateDir && !opt['no-state-write'] && (!replay || opt['save-state']);
  if (mayWrite && complete && ctx.status.status !== 'failed') saveState(state, stateDir);
  else if (mayWrite)
    console.log(
      `  State not saved (${ctx.status.status === 'failed' ? 'the edition failed' : start > 0 ? 'resumed with --from' : 'the run stopped before remember'}).`,
    );
  console.log(`Outputs in ${outDir}`);
  if (ctx.status.status === 'failed') return 3;
  return outputs.fetch?.health.some((h) => !h.ok) ? 2 : 0;
}

function printHealth(fetch) {
  console.log('\nsource      ok  parsed  emitted  ms     error / notes');
  for (const h of fetch.health) {
    console.log(
      `${h.source.padEnd(11)} ${h.ok ? 'ok ' : 'NO '} ${String(h.parsed).padStart(6)}  ${String(h.emitted).padStart(7)}  ${String(h.ms).padStart(5)}  ${h.error ?? h.notes.join('; ')}`,
    );
  }
  for (const n of fetch.notices) console.log(`  [${n.level}] ${n.text}`);
}

// exitCode rather than process.exit(): exiting with open fetch connections trips a libuv assertion on Windows.
main().then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    console.error(e);
    process.exitCode = 1;
  },
);
