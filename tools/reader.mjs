#!/usr/bin/env node
// Re-run only the reader step (lib/reader.mjs) on a saved run's judge scores, and place the day
// again, so a taste.md or prompt change costs one reader call (about $0.0025 on Luna), not a judge run.
//
//   node tools/reader.mjs <run dir> <new run dir>   copies 01-06, replaces the judge output's reader,
//                                                   writes 07-select.json; then node tools/eval.mjs <new run dir>

import fs from 'node:fs';
import path from 'node:path';
import { SELECT } from '../engine/config.mjs';
import { createLlm } from '../engine/lib/llm.mjs';
import { readerPass } from '../engine/lib/reader.mjs';
import { seededShuffle } from '../engine/stages/judge.mjs';
import { select } from '../engine/stages/select.mjs';

const [src, dst] = process.argv.slice(2);
if (!src || !dst) { console.error('usage: node tools/reader.mjs <run dir> <new run dir>'); process.exit(1); }
if (fs.existsSync('.env')) process.loadEnvFile('.env');
const read = (f) => JSON.parse(fs.readFileSync(path.join(dst, f), 'utf8'));
fs.mkdirSync(dst, { recursive: true });
for (const f of fs.readdirSync(src).filter((x) => /^0[1-6]-.*\.json$/.test(x) && !x.includes('.backup'))) fs.copyFileSync(path.join(src, f), path.join(dst, f));

const [fetchOut, assemble, judge] = ['01-fetch.json', '05-assemble.json', '06-judge.json'].map(read);
const llm = createLlm({ apiKey: process.env.GEMINI_API_KEY, azure: { endpoint: process.env.AZURE_OPENAI_ENDPOINT, apiKey: process.env.AZURE_OPENAI_API_KEY }, dir: path.join(dst, 'llm') });
// The judge's own seeded order, as in a normal run.
const stories = seededShuffle(assemble.stories, fetchOut.edition).filter((s) => judge.judged[s.story_id]);
judge.reader = await readerPass(llm, stories, { edition: fetchOut.edition });
judge.judge_version = `${judge.judge_version.replace(/\+reader:\w+$/, '')}${judge.reader.error ? '' : `+reader:${judge.reader.version}`}`;
fs.writeFileSync(path.join(dst, '06-judge.json'), JSON.stringify(judge, null, 1));

const health = fetchOut.health;
const out = select(assemble.stories, judge, {
  knownIds: fetchOut.known_model_ids ?? [],
  counts: { items: fetchOut.items.length, streamsOk: health.filter((h) => h.ok).length, streamsExpected: health.length, suppressed: assemble.suppressed.length },
  staleBefore: new Date(new Date(fetchOut.since).getTime() - SELECT.staleModelHours * 3600e3).toISOString(),
});
fs.writeFileSync(path.join(dst, '07-select.json'), JSON.stringify(out, null, 1));
const e = llm.log[0];
console.log(`${fetchOut.edition}: reader ${judge.reader.error ?? `rated ${judge.reader.rated} of ${judge.reader.of}`} · ${e?.model} $${e?.cost_usd ?? 0} · ${out.counts.cards} cards, ${out.counts.cleared} cleared -> ${dst}`);
