// Stage 3 (M0b): a readable run report, out/runs/<edition>/report.md, plus a console summary.
// It shows source health, notices, the funnel from raw items to units, newly detected releases,
// and the multi-source units. From M0c it grows the judged tiers.

import fs from 'node:fs';
import path from 'node:path';

const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
const day = (iso) => (iso ? iso.slice(0, 16).replace('T', ' ') : '');

function signals(u) {
  const e = u.engagement;
  return [
    e.hn_points && `HN ${e.hn_points}`,
    e.techmeme_outlets && `TM ${e.techmeme_outlets} outlets`,
    e.reddit_best_rank && `r/LL #${e.reddit_best_rank}`,
    e.hf_upvotes && `HF ${e.hf_upvotes}↑`,
    e.alphaxiv_likes && `aX ${e.alphaxiv_likes}♥`,
    e.hf_likes && `repo ${e.hf_likes}♥`,
  ].filter(Boolean).join(' · ');
}

export function renderReport(ctx, { fetch, normalize }) {
  const L = [];
  const failed = fetch.health.filter((h) => !h.ok);
  L.push(`# Morning Brief run report: ${fetch.edition}`, '');
  L.push(`${fetch.replay ? 'Replay' : 'Live run'} at ${day(fetch.now)} UTC · window from ${day(fetch.since)} UTC · ${fetch.health.length - failed.length} of ${fetch.health.length} streams ok`, '');

  L.push('## Streams', '', '| Stream | OK | Parsed | Emitted | ms | Newest entry | Error / notes |', '|---|---|---|---|---|---|---|');
  for (const h of fetch.health) {
    L.push(`| ${h.source} | ${h.ok ? 'ok' : '**NO**'}${h.stale ? ' (stale)' : ''} | ${h.parsed} | ${h.emitted} | ${h.ms} | ${day(h.newest_entry_at)} | ${cell(h.error ?? h.notes.join('; '))} |`);
  }
  for (const h of fetch.health.filter((x) => x.subfeeds?.length)) {
    L.push('', `**${h.source} feeds**`, '', '| Feed | OK | Parsed | Emitted | Newest | Error |', '|---|---|---|---|---|---|');
    for (const s of h.subfeeds) L.push(`| ${s.id} | ${s.ok ? 'ok' : '**NO**'}${s.stale ? ' (stale)' : ''} | ${s.parsed} | ${s.emitted} | ${day(s.newest_entry_at)} | ${cell(s.error)} |`);
  }

  L.push('', '## Notices', '');
  if (fetch.notices.length) for (const n of fetch.notices) L.push(`- [${n.level}] ${n.text}`);
  else L.push('None.');

  const st = normalize.stats;
  L.push('', '## Funnel', '');
  L.push(`${st.items_in} items → ${st.items_after_cut} after the paper cut (${normalize.dropped.length} dropped) → **${st.units} units**, of which ${st.multi_item_units} merged ${'items'} and ${st.multi_family_units} span more than one family.`);
  const bySource = {};
  for (const i of normalize.items) bySource[i.source] = (bySource[i.source] ?? 0) + 1;
  L.push('', `Items by source: ${Object.entries(bySource).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
  if (st.oversize_keys.length) L.push('', `Keys skipped as too broad: ${st.oversize_keys.map((k) => `${k.key} (${k.size})`).join(', ')}`);

  const releases = normalize.units.filter((u) => u.official);
  L.push('', `## Official items (${releases.length} units)`, '', '| Vendor | Sources | Title | Model families |', '|---|---|---|---|');
  for (const u of releases) L.push(`| ${u.vendors.join(', ')} | ${u.sources.join(', ')} | ${cell(u.title).slice(0, 110)} | ${u.model_families.join(', ')} |`);

  const multi = normalize.units.filter((u) => u.size > 1).slice(0, 40);
  L.push('', `## Merged units (${normalize.units.filter((u) => u.size > 1).length}; first 40)`, '', '| Unit | Families | Sources | Items | Signals | Title |', '|---|---|---|---|---|---|');
  for (const u of multi) L.push(`| ${u.uid} | ${u.families.join('+')} | ${u.sources.join(', ')} | ${u.size} | ${signals(u)} | ${cell(u.title).slice(0, 100)} |`);
  L.push('');
  return L.join('\n');
}

export default {
  name: 'report',
  async run(ctx, outputs) {
    const md = renderReport(ctx, outputs);
    const file = path.join(ctx.outDir, 'report.md');
    fs.writeFileSync(file, md);
    const { fetch, normalize } = outputs;
    const failed = fetch.health.filter((h) => !h.ok);
    console.log(`\n  ${fetch.health.length - failed.length}/${fetch.health.length} streams ok${failed.length ? ` (failing: ${failed.map((h) => `${h.source}: ${h.error}`).join('; ')})` : ''}`);
    console.log(`  ${normalize.stats.items_in} items → ${normalize.stats.units} units (${normalize.stats.multi_item_units} merged, ${normalize.stats.multi_family_units} multi-family) · ${normalize.units.filter((u) => u.official).length} official`);
    for (const n of fetch.notices) console.log(`  [${n.level}] ${n.text}`);
    console.log(`  Report: ${file}`);
    return { path: file };
  },
};
