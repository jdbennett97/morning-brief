#!/usr/bin/env node
// Morning Brief engine CLI (docs/DESIGN.md §7). Stages: fetch → extract → normalize → group →
// assemble → judge → select → cards → remember → watchlist → report. Every stage output is saved as
// NN-<stage>.json in the run folder, so --from can resume from saved outputs. The watchlist (§3.11)
// comes after remember so the earlier stages keep their numbers, and it never changes the status.
//
//   node engine/run.mjs                          live dry run; outputs in out/runs/<edition>/ (a rerun: <edition>-<HHMMSS>/)
//   node engine/run.mjs --no-llm                 sources only: fetch → normalize → report
//   node engine/run.mjs --replay <recording dir> replay a recorded day (a probe dir, a run's http/ dir or a backfill)
//   node engine/run.mjs --replay <dir> --from judge   rerun from a stage on the saved outputs (iterate prompts cheaply)
//   node engine/run.mjs --only hn,techmeme       a subset of streams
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
//
// The daily run (docs/DESIGN.md §7.2-7.3):
//   --publish          skip if today's edition is already published (ok or degraded); otherwise take
//                      state and the profile from the store and write the edition, the run summary
//                      and state back. The store is Supabase when SUPABASE_URL and SUPABASE_SECRET_KEY
//                      are set, else out/store/.
//   --force            run even if today's edition is published (it starts from the last published
//                      edition's state, so today's own stories aren't repeats)
//   --trigger <name>   what started the run: netlify, schedule (the backup cron) or manual (default)
//   --store <backend>  files or supabase, instead of choosing by the keys
// State is saved only by a run that didn't fail, ran fetch itself (not --from) and got as far as
// remember, so a run that stops early can't mark releases seen without remembering what it showed
// (a --no-llm run saves once normalize is done). A published run also stores its edition (a failed
// one never replaces an edition already published that day) and its run summary, even a crash's.
// Exit code: 0 ok (or already published), 2 some sources failed, 3 the edition failed, 1 crash.

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HTTP, LLM, OUTLETS, UA } from './config.mjs';
import { createHttp } from './lib/http.mjs';
import { createLlm } from './lib/llm.mjs';
import { activeWatchlist, parseProfile, readProfileFile } from './lib/profile.mjs';
import { costOf, publish, secondsSince, triggerNotice } from './lib/publish.mjs';
import { loadState, saveState } from './lib/state.mjs';
import { runStatus } from './lib/status.mjs';
import { openStore, PUBLISHED } from './lib/store.mjs';
import { editionDate, windowStart } from './lib/time.mjs';

const STAGES = [
  'fetch',
  'extract',
  'normalize',
  'group',
  'assemble',
  'judge',
  'select',
  'cards',
  'remember',
  'watchlist',
  'report',
];
const NO_LLM = ['fetch', 'normalize', 'report'];
const STAGES_DIR = fileURLToPath(new URL('./stages/', import.meta.url));
const fileOf = (dir, name) => path.join(dir, `${String(STAGES.indexOf(name) + 1).padStart(2, '0')}-${name}.json`);
const TRIGGERS = ['netlify', 'schedule', 'manual'];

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
    publish: { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
    trigger: { type: 'string', default: 'manual' },
    store: { type: 'string' },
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
  const startedAt = new Date();
  const stages = opt['no-llm'] ? NO_LLM : STAGES;
  for (const k of ['until', 'from'])
    if (opt[k] && !stages.includes(opt[k])) throw new Error(`--${k} ${opt[k]}: not a stage (${stages.join(', ')})`);
  if (!TRIGGERS.includes(opt.trigger)) throw new Error(`--trigger ${opt.trigger}: use ${TRIGGERS.join(', ')}`);
  if (!opt.publish && (opt.force || opt.store)) throw new Error('--force and --store go with --publish');
  if (opt.publish && ['state', 'no-llm', 'no-state-write', 'save-state'].some((k) => opt[k]))
    throw new Error('--publish keeps state in the store (no --state, --no-llm, --no-state-write or --save-state)');
  const replay = Boolean(opt.replay);
  if (replay && !fs.existsSync(opt.replay)) throw new Error(`replay dir not found: ${opt.replay}`);
  if (replay && opt.publish && opt.store !== 'files') throw new Error('a replay publishes only to --store files');
  // An edition and its state advance together, so a published run runs every stage. Only a replay
  // into --store files may start later, to publish saved outputs for free (without state).
  if (opt.publish && !replay && (opt.from || opt.until))
    throw new Error('--publish runs every stage (no --from or --until), so the edition and its state advance together');
  const now = opt.now ? new Date(opt.now) : (replay && recordingTime(opt.replay)) || new Date();
  if (Number.isNaN(now.getTime())) throw new Error('could not determine the run time; pass --now <iso>');
  const edition = editionDate(now);

  // A published run skips a day already published, and starts from the last published edition and
  // the state saved with it (§7.3): not from a failed day, or from state whose edition never landed.
  const store = opt.publish ? openStore({ backend: opt.store }) : null;
  let llm = null;
  let current = 'setup';
  try {
    let today = null;
    let last = null;
    if (store) {
      today = await store.getEdition(edition);
      if (PUBLISHED.includes(today?.status) && !opt.force) {
        console.log(
          `Edition ${edition} is already published (${today.status}, from ${today.trigger}); nothing to do (--force runs it again).`,
        );
        return 0;
      }
      last = await store.lastEdition(edition);
    }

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

    const stateDir = store ? null : (opt.state ?? (replay ? null : path.join('out', 'state')));
    const saved = store && last ? await store.loadState(last.edition) : null;
    const state = store ? (saved?.state ?? loadState(null)) : loadState(stateDir);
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
    llm = opt['no-llm']
      ? null
      : createLlm({
          apiKey: process.env.GEMINI_API_KEY,
          azure: { endpoint: process.env.AZURE_OPENAI_ENDPOINT, apiKey: process.env.AZURE_OPENAI_API_KEY },
          dir: path.join(outDir, 'llm'),
        });

    const profile = opt['no-llm'] ? null : parseProfile(store ? await store.getProfile() : readProfileFile());
    if (profile) OUTLETS.yours = profile.subscriptions; // stories link to an outlet you can open first
    // A failed read costs only the watchlist (its section says why), never the brief, and never falls
    // back to the profile line, which the page's saved list may have replaced.
    if (profile && store)
      profile.watchlist = await store.getWatchlist().then(
        (saved) => activeWatchlist(profile, saved),
        (e) => ({ symbols: [], rejected: [], error: e.message }),
      );

    const ctx = {
      edition,
      now,
      since: windowStart(now, last?.generated_at ?? null),
      replay,
      outDir,
      http,
      llm,
      state,
      profile,
      trigger: opt.trigger,
      only: opt.only ? opt.only.split(',').map((s) => s.trim()) : null,
      backupJudge: opt['backup-judge'],
    };
    console.log(
      `Edition ${edition} · ${replay ? `replay of ${opt.replay}` : 'live'} · window from ${ctx.since.toISOString()}${opt.from ? ` · from ${opt.from}` : ''}`,
    );
    if (store)
      console.log(
        `  ${store.backend} store · ${saved ? `state saved with ${saved.edition}` : 'no saved state (a bootstrap run)'}${last ? ` · last edition ${last.edition} (${last.trigger})` : ''}`,
      );

    const outputs = {};
    const start = opt.from ? stages.indexOf(opt.from) : 0;
    let stopped = false;
    for (const [i, name] of stages.entries()) {
      if (name === 'report') break; // runs last, once the status is known
      if (i < start) {
        // a run folder from before the watchlist has no output for it
        if (name !== 'watchlist' || fs.existsSync(fileOf(outDir, name)))
          outputs[name] = JSON.parse(fs.readFileSync(fileOf(outDir, name), 'utf8'));
        continue;
      }
      current = name;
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

    current = 'report';
    ctx.status = runStatus(outputs, llm?.log);
    const notice = store && triggerNotice(opt.trigger, last);
    if (notice) ctx.status.reasons.push(notice);
    if (outputs.normalize)
      outputs.report = await (
        await import(pathToFileURL(path.join(STAGES_DIR, 'report.mjs')).href)
      ).default.run(ctx, outputs);
    else if (outputs.fetch) printHealth(outputs.fetch);

    const complete = opt['no-llm'] ? !stopped || opt.until === 'normalize' : Boolean(outputs.remember) && start === 0;
    if (store) {
      current = 'publish';
      await publish(store, ctx, outputs, { today, complete, startedAt });
    } else {
      const mayWrite = stateDir && !opt['no-state-write'] && (!replay || opt['save-state']);
      if (mayWrite && complete && ctx.status.status !== 'failed') saveState(state, stateDir);
      else if (mayWrite)
        console.log(
          `  State not saved (${ctx.status.status === 'failed' ? 'the edition failed' : start > 0 ? 'resumed with --from' : 'the run stopped before remember'}).`,
        );
    }
    console.log(`Outputs in ${outDir}`);
    if (ctx.status.status === 'failed') return 3;
    return outputs.fetch?.health.some((h) => !h.ok) ? 2 : 0;
  } catch (e) {
    if (store)
      await store
        .addRun({
          edition,
          started_at: startedAt.toISOString(),
          trigger: opt.trigger,
          status: 'crash',
          published: false,
          duration_s: secondsSince(startedAt),
          cost_usd: costOf(llm),
          summary: { stage: current, error: String(e?.message ?? e) },
        })
        .catch((err) => console.error(`  Could not store the crash: ${err.message}`));
    throw e;
  }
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
