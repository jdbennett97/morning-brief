#!/usr/bin/env node
// Backfill (docs/DESIGN.md §1 test data, §10 M0c): a replayable recording of a past day, for the
// grouping gold set (9/22, 9/24) and the release backtest (Aug 31-Sep 24). It is written in the
// same layout as a live run's http/ folder, so `node engine/run.mjs --replay <dir>` replays it.
//
// As of the day (sources that keep history):
//   hn_algolia       Algolia, stories created in the 36 h window (points are today's, so higher)
//   techmeme_live    the hourly snapshot /YYMMDD/h0900 (9 am ET, about 13:00 UTC)
//   hf_papers_*      the dated Daily Papers lists
// As of today (a replay without state is a bootstrap, which keeps only entries dated in the 48 h
// before the run time, so these act as that day's diffs):
//   openrouter_models, hf_org_*, lab_*, ainews (the feed reaches back about 2 weeks)
// Missed by construction: repos created early and made public on the day, models since removed,
// sitemap pages (they have no publish date). Not available for a past day: techmeme_river,
// alphaxiv_hot, reddit (they fail in the replay, as a failed stream would).
//
//   node tools/backfill.mjs 2026-09-24                        -> out/backfill/2026-09-24/
//   node tools/backfill.mjs 2026-08-31 2026-09-24 --official  official streams only, one folder per day

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { HTTP, LAB_WATCH, STREAMS, UA, VENDORS } from '../engine/config.mjs';
import { createHttp } from '../engine/lib/http.mjs';
import { orgsOf } from '../engine/sources/hf_orgs.mjs';

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: { official: { type: 'boolean', default: false }, hour: { type: 'string', default: '13:05' } },
});
const [first, last = first] = positionals;
if (!/^\d{4}-\d{2}-\d{2}$/.test(first ?? '') || !/^\d{4}-\d{2}-\d{2}$/.test(last)) {
  console.error('usage: node tools/backfill.mjs <YYYY-MM-DD> [<last YYYY-MM-DD>] [--official] [--hour HH:MM]');
  process.exitCode = 1;
} else {
  process.exitCode = await main(first, last);
}

async function main(from, to) {
  const today = new Date().toISOString().slice(0, 10);
  // Today's lists, fetched once and copied into every day's folder.
  const current = path.join('out', 'backfill', `_current-${today}`);
  if (!fs.existsSync(path.join(current, 'openrouter_models.gz'))) {
    const http = createHttp({ mode: 'live', dir: current, userAgent: UA, ...HTTP });
    const gets = [
      http.get('https://openrouter.ai/api/v1/models', { label: 'openrouter_models' }),
      ...orgsOf(VENDORS).map(({ org }) =>
        http.get(
          `https://huggingface.co/api/models?author=${org}&sort=createdAt&direction=-1&limit=${STREAMS.hf_orgs.limit}`,
          { label: `hf_org_${org}` },
        ),
      ),
      ...LAB_WATCH.map((f) => http.get(f.url, { label: `lab_${f.id}` })),
      http.get('https://www.latent.space/feed', { label: 'ainews' }),
    ];
    const res = await Promise.all(gets);
    const bad = res.filter((r) => !r.ok);
    console.log(
      `today's lists: ${res.length - bad.length}/${res.length} ok${bad.length ? ` (failed: ${bad.map((r) => `${r.label} ${r.error}`).join(', ')})` : ''}`,
    );
  }
  let failed = 0;
  for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d = new Date(d.getTime() + 864e5)) {
    const date = d.toISOString().slice(0, 10);
    const now = new Date(`${date}T${opt.hour}:00Z`);
    const dir = path.join('out', 'backfill', opt.official ? `${date}-official` : date);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(current)) {
      if (opt.official && f.startsWith('ainews')) continue;
      fs.copyFileSync(path.join(current, f), path.join(dir, f));
    }
    const notes = [];
    if (!opt.official) {
      const http = createHttp({ mode: 'live', dir, userAgent: UA, ...HTTP });
      const t = Math.floor(now.getTime() / 1000);
      const since = t - 36 * 3600;
      const yymmdd = date.slice(2).replace(/-/g, '');
      const ymd = (days) => new Date(now.getTime() - days * 864e5).toISOString().slice(0, 10);
      const res = await Promise.all([
        http.get(
          `https://hn.algolia.com/api/v1/search_by_date?tags=story&numericFilters=created_at_i>${since},created_at_i<${t},points>=${STREAMS.hn.minPoints}&hitsPerPage=1000`,
          { label: 'hn_algolia' },
        ),
        http.get(`https://www.techmeme.com/${yymmdd}/h0900`, { label: 'techmeme_live' }),
        http.get(`https://huggingface.co/api/daily_papers?date=${ymd(0)}`, { label: 'hf_papers_today' }),
        http.get(`https://huggingface.co/api/daily_papers?date=${ymd(1)}`, { label: 'hf_papers_yesterday' }),
      ]);
      for (const r of res.filter((x) => !x.ok)) {
        notes.push(`${r.label} ${r.error}`);
        failed++;
      }
    }
    fs.writeFileSync(
      path.join(dir, 'run.json'),
      JSON.stringify({ at: now.toISOString(), backfill: true, official_only: opt.official, lists_from: today }),
    );
    console.log(`${dir}: run time ${now.toISOString()}${notes.length ? `; failed: ${notes.join(', ')}` : ''}`);
  }
  return failed ? 2 : 0;
}
