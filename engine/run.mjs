#!/usr/bin/env node
// Morning Brief engine CLI (docs/DESIGN.md §7). M0b: fetch → normalize → report, no LLM.
//
//   node engine/run.mjs                          live dry run; outputs in out/runs/<edition>/ (a rerun: <edition>-<HHMMSS>/)
//   node engine/run.mjs --replay <recording dir> replay a recorded day (a probe dir or a run's http/ dir)
//   node engine/run.mjs --only hn,reddit         a subset of streams
//   node engine/run.mjs --until fetch            stop after a stage
//   --state <dir>      state to diff against (live default out/state; replay default: none = bootstrap)
//   --no-state-write   don't save state after a live run
//   --save-state       save state after a replay too (to replay recorded days in sequence)
//   --now <iso>        override the clock (replay defaults to the recording time)

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HTTP, UA } from './config.mjs';
import { createHttp } from './lib/http.mjs';
import { loadState, saveState } from './lib/state.mjs';
import { editionDate, windowStart } from './lib/time.mjs';

const STAGES = ['fetch', 'normalize', 'report'];
const STAGES_DIR = fileURLToPath(new URL('./stages/', import.meta.url));

const { values: opt } = parseArgs({
  options: {
    replay: { type: 'string' },
    only: { type: 'string' },
    until: { type: 'string' },
    state: { type: 'string' },
    'no-state-write': { type: 'boolean', default: false },
    'save-state': { type: 'boolean', default: false },
    'no-llm': { type: 'boolean', default: true }, // accepted for forward compatibility; M0b has no LLM stages
    now: { type: 'string' },
  },
});

function recordingTime(dir) {
  for (const f of ['summary.json', 'run.json']) {
    try { return new Date(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).at); } catch { /* next */ }
  }
  return null;
}

async function main() {
  const replay = Boolean(opt.replay);
  if (replay && !fs.existsSync(opt.replay)) throw new Error(`replay dir not found: ${opt.replay}`);
  const now = opt.now ? new Date(opt.now) : (replay && recordingTime(opt.replay)) || new Date();
  if (Number.isNaN(now.getTime())) throw new Error('could not determine the run time; pass --now <iso>');
  const edition = editionDate(now);
  let outDir = path.join('out', 'runs', replay ? `${edition}-replay-${path.basename(path.resolve(opt.replay))}` : edition);
  // Another live run of the same edition gets its own folder: the earlier run already advanced
  // state, so overwriting its outputs and recordings would lose what it found.
  if (!replay && fs.existsSync(outDir)) outDir = `${outDir}-${now.toISOString().slice(11, 19).replace(/:/g, '')}`;
  fs.mkdirSync(outDir, { recursive: true });

  const stateDir = opt.state ?? (replay ? null : path.join('out', 'state'));
  const state = loadState(stateDir);
  const http = createHttp({ mode: replay ? 'replay' : 'live', dir: replay ? opt.replay : path.join(outDir, 'http'), userAgent: UA, ...HTTP });
  if (!replay) fs.writeFileSync(path.join(outDir, 'http', 'run.json'), JSON.stringify({ at: now.toISOString() }));

  const ctx = {
    edition, now, since: windowStart(now, null), replay, outDir, http, state,
    only: opt.only ? opt.only.split(',').map((s) => s.trim()) : null,
  };
  console.log(`Edition ${edition} · ${replay ? `replay of ${opt.replay}` : 'live'} · window from ${ctx.since.toISOString()}`);

  const outputs = {};
  for (const [i, name] of STAGES.entries()) {
    const file = path.join(STAGES_DIR, `${name}.mjs`);
    if (!fs.existsSync(file)) { console.log(`Stage "${name}" isn't built yet; stopping.`); break; }
    const stage = (await import(pathToFileURL(file).href)).default;
    const t0 = Date.now();
    outputs[name] = await stage.run(ctx, outputs);
    fs.writeFileSync(path.join(outDir, `${String(i + 1).padStart(2, '0')}-${name}.json`), JSON.stringify(outputs[name], null, 1));
    console.log(`  ${name}: ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    if (opt.until === name) break;
  }

  if (outputs.fetch && !outputs.report) printHealth(outputs.fetch);
  if (stateDir && !opt['no-state-write'] && (!replay || opt['save-state'])) saveState(state, stateDir);
  console.log(`Outputs in ${outDir}`);
  return outputs.fetch?.health.some((h) => !h.ok) ? 2 : 0; // 2 = ran, but some sources failed
}

function printHealth(fetch) {
  console.log('\nsource      ok  parsed  emitted  ms     error / notes');
  for (const h of fetch.health) {
    console.log(`${h.source.padEnd(11)} ${h.ok ? 'ok ' : 'NO '} ${String(h.parsed).padStart(6)}  ${String(h.emitted).padStart(7)}  ${String(h.ms).padStart(5)}  ${h.error ?? h.notes.join('; ')}`);
  }
  for (const n of fetch.notices) console.log(`  [${n.level}] ${n.text}`);
}

// exitCode rather than process.exit(): exiting with open fetch connections trips a libuv assertion on Windows.
main().then((code) => { process.exitCode = code; }, (e) => { console.error(e); process.exitCode = 1; });
