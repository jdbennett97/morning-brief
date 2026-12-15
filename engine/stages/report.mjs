// Last stage: the run report, out/runs/<edition>/report.html (docs/DESIGN.md §10 M0c): status,
// notices, the funnel, the tiers, a below-bar table with I·R and reasons, the release monitor,
// source health, and per-call LLM tokens and latency (every call recorded in the run folder,
// including earlier --from runs). Once cards are written it also writes edition.json, the
// digest v2 shape the site renders (§6.6), with the headline list (D8). It returns the edition and
// the run summary (§6.5) for a --publish run to store. Every story in both carries its member
// URLs, so a rating or label maps onto any later run's stories.

import fs from 'node:fs';
import path from 'node:path';
import { belowCut } from './select.mjs';

const esc = (s) =>
  String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const day = (iso) => (iso ? iso.slice(0, 16).replace('T', ' ') : '');
const link = (url, text) => (url ? `<a href="${esc(url)}">${esc(text ?? url)}</a>` : esc(text));
const table = (head, rows) =>
  `<table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
const TIER_TITLES = { big: 'Big news', worth: 'Worth your time', lane: 'Worth reading' };

/** The edition (digest v2) from the stage outputs. */
export function buildEdition(ctx, o, status) {
  const stories = new Map((o.assemble?.stories ?? []).map((s) => [s.story_id, s]));
  const sel = o.select;
  const judged = o.judge?.judged ?? {};
  const cards = o.cards?.cards ?? [];
  const reason = (id) => {
    const p = sel.placements[id];
    const j = judged[id];
    return p?.I != null ? `I${p.I}·R${p.R} · ${j?.importance_reason ?? ''}` : '';
  };
  const urls = (id) => stories.get(id)?.member_urls ?? [];
  const scores = (id) => ({ importance: sel.placements[id]?.I ?? null, relevance: sel.placements[id]?.R ?? null });
  const cut = belowCut(sel, judged).map((id) => ({
    id,
    headline: stories.get(id).headline,
    url: stories.get(id).primary.url,
    reason: reason(id),
    scores: scores(id),
    urls: urls(id),
  }));
  return {
    schema: 2,
    edition: ctx.edition,
    generated_at: new Date().toISOString(),
    status: status.status,
    summary: {
      line: sel.summary_line,
      cleared: sel.counts.cleared,
      big: sel.counts.big,
      cards: cards.length,
      day_type: sel.day_type,
    },
    banner: sel.banner,
    notices: status.reasons.map((r) => r.text),
    tiers: ['big', 'worth', 'lane'].map((t) => ({
      id: t,
      title: TIER_TITLES[t],
      stories: cards.filter((c) => c.tier === t).map((c) => ({ ...c, urls: urls(c.story_id) })),
    })),
    list: (o.cards?.list ?? []).map((x) => ({
      id: x.story_id,
      headline: x.headline,
      kind: x.kind,
      summary: x.summary,
      primary: x.primary,
      cleared: x.cleared,
      followup: x.followup ?? null,
      reason: reason(x.story_id),
      scores: scores(x.story_id),
      text_read: x.text_read,
      urls: urls(x.story_id),
    })),
    unranked: (sel.tiers.unranked ?? []).map((id) => ({
      id,
      headline: stories.get(id).headline,
      url: stories.get(id).primary.url,
      urls: urls(id),
    })),
    below_cut: cut,
    ...(o.watchlist?.section ? { watchlist: o.watchlist.section } : {}),
  };
}

/**
 * edition.json without the watchlist: the run folder is the public Actions artifact, and the symbols
 * you watch are personal (§3.11). The stored edition keeps it.
 */
export const editionFile = (edition) => JSON.stringify({ ...edition, watchlist: undefined }, null, 1);

/** The run summary (§6.5) the store keeps for every published run, whatever its status. */
export function buildRunSummary(ctx, o, status) {
  const sel = o.select;
  const judged = o.judge?.judged ?? {};
  const listed = new Set(sel?.tiers.list ?? []);
  const calls = llmCalls(ctx);
  const sum = (k) => calls.reduce((s, c) => s + (c[k] ?? 0), 0);
  return {
    edition: ctx.edition,
    replay: Boolean(ctx.replay),
    window_from: ctx.since.toISOString(),
    status: status.status,
    reasons: status.reasons,
    judge_version: o.judge?.judge_version ?? null,
    funnel: {
      raw_items: o.fetch.items.length,
      units: o.normalize?.stats.units ?? null,
      stories: o.group?.stats.stories ?? null,
      dropped_not_ai: o.group?.stats.dropped_not_ai ?? null,
      dropped_promo: o.group?.stats.dropped_promo ?? null,
      suppressed_rehash: o.assemble?.stats.suppressed_rehash ?? null,
      ...sel?.counts,
    },
    sources: o.fetch.health.map((h) => ({
      source: h.source,
      ok: h.ok,
      parsed: h.parsed,
      emitted: h.emitted,
      ms: h.ms,
      stale: Boolean(h.stale),
      newest_entry_at: h.newest_entry_at ?? null,
      error: h.error ?? null,
    })),
    llm: {
      calls: calls.length,
      failed: calls.filter((c) => c.error).length,
      input_tokens: sum('input_tokens'),
      output_tokens: sum('output_tokens'),
      thinking_tokens: sum('thinking_tokens'),
      cost_usd: Number(sum('cost_usd').toFixed(5)),
      by_call: calls.map((c) => ({
        stage: c.stage,
        model: c.model,
        ms: c.ms,
        input_tokens: c.input_tokens,
        output_tokens: c.output_tokens,
        thinking_tokens: c.thinking_tokens,
        cost_usd: c.cost_usd,
        attempts: c.attempts,
        error: c.error ?? null,
      })),
    },
    sanity: sel?.sanity ?? null,
    rules: sel?.rules ?? null,
    release_monitor: sel?.release_monitor ?? [],
    stories: (o.assemble?.stories ?? []).map((s) => {
      const p = sel?.placements[s.story_id];
      const j = judged[s.story_id];
      return {
        story_id: s.story_id,
        headline: s.headline,
        urls: s.member_urls,
        band: s.evidence.band,
        memory: s.memory.status,
        event_type: j?.event_type ?? null,
        matched_interest: j?.matched_interest ?? null,
        importance: p?.I ?? null,
        relevance: p?.R ?? null,
        placement: p?.placement ?? null,
        below_reason: p?.below_reason ?? null,
        listed: listed.has(s.story_id),
      };
    }),
    // per symbol raw -> named -> kept items, full news days and quote times (the store is private)
    watchlist: o.watchlist?.report ?? null,
  };
}

function cardHtml(c) {
  return `<div class="card"><div class="h">${link(c.primary.url, c.headline)}${c.followup ? ' <span class="pill">Update</span>' : ''}</div>
<div class="meta">${esc(c.kind)} · I${c.scores.importance}·R${c.scores.relevance}${c.signals_label ? ` · ${esc(c.signals_label)}` : ''}${c.text_read ? '' : ' · <b>not read</b>'}${c.error ? ` · <b>card failed: ${esc(c.error)}</b>` : ''}</div>
<p>${esc(c.summary)}</p><p class="why">${esc(c.why_it_matters)}</p>
<div class="links">${c.links.map((l) => link(l.url, l.label)).join(' · ')}</div></div>`;
}

function listHtml(x, p) {
  return `<div class="li"><div class="h">${link(x.primary.url, x.headline)}${x.followup ? ' <span class="pill">Update</span>' : ''}</div>
<div class="meta">${esc(x.kind)} · I${p.I}·R${p.R} · ${x.cleared ? 'cleared the bar' : 'below the bar'} · ${esc(x.primary.label)}${x.text_read ? '' : ' · <b>not read</b>'}${x.error ? ` · <b>summary failed: ${esc(x.error)}</b>` : ''}</div>
<p>${esc(x.summary)}</p></div>`;
}

/** Every LLM call recorded in the run folder (earlier --from runs too), else this run's log. */
function llmCalls(ctx) {
  const dir = ctx.outDir && path.join(ctx.outDir, 'llm');
  if (!dir || !fs.existsSync(dir)) return ctx.llm?.log ?? [];
  return fs
    .readdirSync(dir)
    .filter((f) => /^\d+-.*\.json$/.test(f))
    .sort()
    .flatMap((f) => {
      try {
        return [{ file: f, ...JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).entry }];
      } catch {
        return [];
      }
    });
}

export function renderReport(ctx, o, status) {
  const f = o.fetch;
  const n = o.normalize;
  const failed = f.health.filter((h) => !h.ok);
  const H = [];
  H.push(`<h1>Morning Brief run report: ${esc(f.edition)}</h1>`);
  H.push(
    `<p>${f.replay ? 'Replay' : 'Live run'} at ${day(f.now)} UTC · window from ${day(f.since)} UTC · ${f.health.length - failed.length} of ${f.health.length} streams ok · status <b class="st-${status.status}">${status.status}</b></p>`,
  );
  if (o.select)
    H.push(
      `<p class="summary">${esc(o.select.summary_line)}</p>${o.select.banner ? `<p class="banner">${esc(o.select.banner)}</p>` : ''}`,
    );

  // A flag is already a status reason; its stage notice would say the same thing twice.
  const flagged = new Set(status.reasons.map((r) => r.code));
  const notices = [
    ...(f.notices ?? []),
    ...['extract', 'group', 'judge', 'select', 'cards'].flatMap((k) => o[k]?.notices ?? []),
  ].filter((x) => !flagged.has(x.code));
  H.push(
    '<h2>Status and notices</h2>',
    status.reasons.length || notices.length
      ? `<ul>${status.reasons.map((r) => `<li><b>${esc(r.level)}</b>: ${esc(r.text)}</li>`).join('')}${notices.map((x) => `<li>[${esc(x.level)}] ${esc(x.text)}</li>`).join('')}</ul>`
      : '<p>None.</p>',
  );

  const fn = [`${f.items.length} items fetched`];
  if (o.extract)
    fn.push(
      `${o.extract.items.length} after AINews extraction (${o.extract.issues.map((i) => `${i.events} events${i.error ? `, failed: ${i.error}` : ''}`).join('; ') || 'no issues'})`,
    );
  fn.push(`${n.stats.items_after_cut} after the paper cut`, `${n.stats.units} units`);
  if (o.group)
    fn.push(
      `${o.group.stats.stories} stories (dropped ${o.group.stats.dropped_not_ai ?? 0} not AI, ${o.group.stats.dropped_promo ?? 0} promo; keep rate ${o.group.stats.keep_rate}, the model's own ${o.group.stats.llm_keep_rate ?? '?'})`,
    );
  if (o.assemble)
    fn.push(
      `${o.assemble.stats.suppressed_rehash} rehashes suppressed, ${o.assemble.stats.followup_candidates} follow-up candidates`,
    );
  if (o.select)
    fn.push(
      `${o.select.counts.judged} judged`,
      `${o.select.counts.cleared} cleared`,
      `${o.select.counts.cards} cards + ${o.select.counts.lane} lane, ${o.select.counts.overflow} overflow`,
      `${o.select.counts.list ?? 0} in the headline list`,
    );
  H.push('<h2>Funnel</h2>', `<p>${fn.map(esc).join(' → ')}</p>`);

  // The watchlist in counts only: the report goes into the Actions artifact, and what you watch is personal.
  const w = o.watchlist?.section;
  if (w) {
    const events = w.symbols.reduce((s, x) => s + x.events.length, 0);
    const r = o.watchlist.report;
    H.push(
      '<h2>Watchlist</h2>',
      `<p>${esc(`${w.status} · ${w.symbols.length} symbols · ${events} events · ${w.notices.length} notices${r ? ` · ${r.calls} calls, ${r.failed} failed · ${r.flags.length} sentences flagged as advice` : ''}`)}</p>`,
    );
  }

  if (o.select && o.assemble) {
    const stories = new Map(o.assemble.stories.map((s) => [s.story_id, s]));
    const judged = o.judge.judged;
    const cards = o.cards?.cards ?? [];
    const row = (id) => {
      const s = stories.get(id);
      const p = o.select.placements[id];
      const j = judged[id];
      return [
        link(s.primary.url, s.headline),
        p.I != null ? `I${p.I}·R${p.R}` : '',
        esc(p.below_reason ?? p.placement),
        esc(s.evidence.band),
        esc(
          j
            ? `${j.event_type} · ${j.release_class} · ${j.source_quality}${['backup', 'bulk'].includes(j.judged_by) ? ' · backup' : ''}`
            : '',
        ),
        esc(j?.importance_reason ?? ''),
        esc((p.rules ?? []).join(', ')),
      ];
    };
    for (const t of ['big', 'worth', 'lane']) {
      if (o.cards) {
        const cs = cards.filter((c) => c.tier === t);
        H.push(`<h2>${TIER_TITLES[t]} (${cs.length})</h2>`, cs.map(cardHtml).join('') || '<p>None.</p>');
      } else {
        // the cards stage didn't run (--until select): what select picked, as headlines
        const picked = o.select.tiers[t] ?? [];
        H.push(
          `<h2>${TIER_TITLES[t]} (${picked.length}, no cards written)</h2>`,
          picked.length
            ? table(['Story', 'I·R', 'Placement', 'Band', 'Labels', 'Reason', 'Rules'], picked.map(row))
            : '<p>None.</p>',
        );
      }
    }
    if (o.select.tiers.unranked?.length)
      H.push(
        '<h2>Confirmed releases (unranked)</h2>',
        table(['Story', 'I·R', 'Placement', 'Band', 'Labels', 'Reason', 'Rules'], o.select.tiers.unranked.map(row)),
      );
    const listIds = o.select.tiers.list ?? [];
    if (o.cards)
      H.push(
        `<h2>Headline list (${(o.cards.list ?? []).length})</h2>`,
        (o.cards.list ?? []).map((x) => listHtml(x, o.select.placements[x.story_id])).join('') || '<p>None.</p>',
      );
    else
      H.push(
        `<h2>Headline list (${listIds.length}, no summaries written)</h2>`,
        listIds.length
          ? table(['Story', 'I·R', 'Placement', 'Band', 'Labels', 'Reason', 'Rules'], listIds.map(row))
          : '<p>None.</p>',
      );
    const unlisted = o.select.tiers.overflow.filter((id) => !listIds.includes(id));
    if (unlisted.length)
      H.push(
        `<h2>Cleared the bar, past the list's cap (${unlisted.length})</h2>`,
        table(['Story', 'I·R', 'Placement', 'Band', 'Labels', 'Reason', 'Rules'], unlisted.map(row)),
      );
    const below = Object.entries(o.select.placements)
      .filter(([, p]) => !['big', 'worth', 'lane', 'overflow', 'unranked'].includes(p.placement) || p.below_reason)
      .filter(([id]) => !o.select.tiers.overflow.includes(id) && !listIds.includes(id))
      .sort(([, a], [, b]) => (b.I ?? 0) + (b.R ?? 0) - ((a.I ?? 0) + (a.R ?? 0)))
      .map(([id]) => id);
    H.push(
      `<h2>Below the bar (${below.length})</h2>`,
      table(['Story', 'I·R', 'Placement', 'Band', 'Labels', 'Reason', 'Rules'], below.map(row)),
    );
    if (o.assemble.suppressed.length)
      H.push(
        `<h2>Suppressed rehashes (${o.assemble.suppressed.length})</h2>`,
        table(
          ['Story', 'Matches', 'How'],
          o.assemble.suppressed.map((s) => [esc(s.headline), esc(s.matched), esc(s.how)]),
        ),
      );
    H.push(
      '<h2>Release monitor</h2>',
      o.select.release_monitor.length
        ? table(
            ['Vendor', 'Story', 'Refs', 'Placement', 'Version bump'],
            o.select.release_monitor.map((r) => [
              esc(r.vendor),
              esc(r.headline),
              esc(r.refs.join(', ')),
              esc(r.placement),
              r.version_bump ? 'yes' : '',
            ]),
          )
        : '<p>No top-lab release artifacts today.</p>',
    );
    const rules = o.select.rules;
    const sanity = o.select.sanity;
    H.push(
      '<h2>Rules fired</h2>',
      `<p>guard: ${rules.guard_fired.length} · release floors: ${rules.floors.length} · popularity bumps: ${rules.bumps.length} · stale releases: ${rules.stale?.length ?? 0}${o.judge.backup_used ? ` · backup judge used (${o.judge.judged_by_backup ?? '?'} stories)` : ''} · judge ${esc(o.judge.judge_version)}</p>`,
      sanity
        ? `<p>Sanity: ${sanity.i3plus_share != null ? Math.round(sanity.i3plus_share * 100) : '?'}% of AI stories rated 3+ · ${sanity.big_count} Big · ${sanity.cleared} cleared${o.judge.checks ? ` · judge answers dropped ${o.judge.checks.bad}, interests coerced ${o.judge.checks.coerced}` : ''}</p>`
        : '',
    );
    if (o.group?.suspects?.length) {
      const gs = new Map(o.assemble.stories.map((s) => [s.gid, s]));
      H.push(
        `<h2>Grouping merges to check (${o.group.suspects.length})</h2>`,
        table(
          ['Story', 'Units', 'Why', 'Unit title'],
          o.group.suspects.map((x) => [esc(gs.get(x.gid)?.headline ?? x.gid), esc(x.uid), esc(x.why), esc(x.title)]),
        ),
      );
    }
  } else if (n) {
    // --no-llm: the exact-key units
    const multi = n.units.filter((u) => u.size > 1);
    H.push(
      `<h2>Merged units (${multi.length})</h2>`,
      table(
        ['Unit', 'Families', 'Sources', 'Items', 'Title'],
        multi
          .slice(0, 60)
          .map((u) => [esc(u.uid), esc(u.families.join('+')), esc(u.sources.join(', ')), String(u.size), esc(u.title)]),
      ),
    );
    const releases = n.units.filter((u) => u.official);
    H.push(
      `<h2>Official units (${releases.length})</h2>`,
      table(
        ['Vendor', 'Sources', 'Title', 'Model families'],
        releases.map((u) => [
          esc(u.vendors.join(', ')),
          esc(u.sources.join(', ')),
          esc(u.title),
          esc(u.model_families.join(', ')),
        ]),
      ),
    );
  }

  H.push(
    '<h2>Streams</h2>',
    table(
      ['Stream', 'OK', 'Parsed', 'Emitted', 'ms', 'Newest entry', 'Error / notes'],
      f.health.map((h) => [
        esc(h.source),
        h.ok ? `ok${h.stale ? ' (stale)' : ''}` : '<b>NO</b>',
        String(h.parsed),
        String(h.emitted),
        String(h.ms),
        day(h.newest_entry_at),
        esc(h.error ?? h.notes.join('; ')),
      ]),
    ),
  );
  for (const h of f.health.filter((x) => x.subfeeds?.length)) {
    H.push(
      `<h3>${esc(h.source)} feeds</h3>`,
      table(
        ['Feed', 'OK', 'Parsed', 'Emitted', 'Newest', 'Error'],
        h.subfeeds.map((s) => [
          esc(s.id),
          s.ok ? `ok${s.stale ? ' (stale)' : ''}` : '<b>NO</b>',
          String(s.parsed),
          String(s.emitted),
          day(s.newest_entry_at),
          esc(s.error),
        ]),
      ),
    );
  }
  const calls = llmCalls(ctx);
  if (calls.length) {
    const sum = (k) => calls.reduce((s, c) => s + (c[k] ?? 0), 0);
    // The watchlist call's errors can quote its answer (a JSON parse error does), which names
    // symbols, so for it the report keeps only the kind of error.
    const watchlistCall = (c) => c.stage === 'watchlist';
    const tries = (c) =>
      (c.tries ?? [])
        .filter((t) => t.error)
        .map((t) => (watchlistCall(c) ? String(t.status ?? 'net') : `${t.status ?? 'net'} ${t.error}`.slice(0, 60)))
        .join('; ');
    H.push(
      `<h2>LLM calls (${calls.length})</h2>`,
      table(
        [
          'Record',
          'Stage',
          'Model',
          's',
          'In',
          'Out',
          'Thinking',
          'Attempts',
          'Finish',
          'Paid-tier $',
          'Error',
          'Failed attempts',
        ],
        calls.map((c) => [
          esc(c.file ?? ''),
          esc(c.stage),
          esc(c.model),
          (c.ms / 1000).toFixed(1),
          String(c.input_tokens),
          String(c.output_tokens),
          String(c.thinking_tokens),
          String(c.attempts),
          esc(c.finish),
          c.paid_cost_usd != null ? c.paid_cost_usd.toFixed(4) : '',
          esc(watchlistCall(c) && c.error ? String(c.error).split(':')[0] : c.error),
          esc(tries(c)),
        ]),
      ),
      `<p>Total: ${sum('input_tokens')} in, ${sum('output_tokens')} out, ${sum('thinking_tokens')} thinking tokens; ${(sum('ms') / 1000).toFixed(0)} s of calls; $${sum('cost_usd').toFixed(4)} billed to the Azure credit (the Gemini free tier is $0).</p>`,
    );
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Run report ${esc(f.edition)}</title>
<style>:root{--bg:#fff;--fg:#1a1a1a;--mute:#666;--line:#ddd;--card:#f7f7f5;--accent:#0b57d0}
@media (prefers-color-scheme: dark){:root{--bg:#161616;--fg:#e8e8e8;--mute:#9a9a9a;--line:#333;--card:#202020;--accent:#8ab4f8}}
body{background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,sans-serif;max-width:1100px;margin:0 auto;padding:16px}
a{color:var(--accent)}table{border-collapse:collapse;width:100%;margin:6px 0 14px;font-size:13px}th,td{border-bottom:1px solid var(--line);padding:4px 6px;text-align:left;vertical-align:top}
.card{background:var(--card);border-radius:8px;padding:10px 12px;margin:8px 0}.card .h,.li .h{font-weight:600;font-size:15px}.li{border-bottom:1px solid var(--line);padding:6px 0}.li p{margin:4px 0}.meta,.links{color:var(--mute);font-size:12px}.why{font-style:italic}
.pill{background:var(--accent);color:var(--bg);border-radius:9px;padding:0 6px;font-size:11px}.banner{font-weight:600}.st-failed{color:#c5221f}.st-degraded{color:#b06000}</style></head>
<body>${H.join('\n')}</body></html>`;
}

export default {
  name: 'report',
  async run(ctx, outputs) {
    const status = ctx.status ?? { status: 'ok', reasons: [] };
    const file = path.join(ctx.outDir, 'report.html');
    fs.writeFileSync(file, renderReport(ctx, outputs, status));
    const edition = outputs.select && outputs.cards ? buildEdition(ctx, outputs, status) : null; // no edition without cards
    if (edition) fs.writeFileSync(path.join(ctx.outDir, 'edition.json'), editionFile(edition));
    const summary = buildRunSummary(ctx, outputs, status);
    const { fetch, normalize } = outputs;
    const failed = fetch.health.filter((h) => !h.ok);
    console.log(
      `\n  ${fetch.health.length - failed.length}/${fetch.health.length} streams ok${failed.length ? ` (failing: ${failed.map((h) => `${h.source}: ${h.error}`).join('; ')})` : ''}`,
    );
    console.log(
      `  ${normalize.stats.items_in} items → ${normalize.stats.units} units (${normalize.stats.multi_item_units} merged)${outputs.group ? ` → ${outputs.group.stats.stories} stories` : ''}`,
    );
    if (outputs.select) {
      console.log(`  ${outputs.select.summary_line}`);
      if (outputs.select.banner) console.log(`  ${outputs.select.banner}`);
      for (const c of outputs.cards?.cards ?? [])
        console.log(`   [${c.tier}] I${c.scores.importance}·R${c.scores.relevance} ${c.headline}`);
      if (outputs.cards?.list?.length) console.log(`   + ${outputs.cards.list.length} stories in the headline list`);
    }
    console.log(
      `  status: ${status.status}${status.reasons.length ? ` (${status.reasons.map((r) => r.text).join('; ')})` : ''}`,
    );
    const llm = ctx.llm?.log ?? [];
    if (llm.length)
      console.log(
        `  LLM: ${llm.length} calls, ${llm.reduce((s, c) => s + c.input_tokens, 0)} in / ${llm.reduce((s, c) => s + c.output_tokens + c.thinking_tokens, 0)} out tokens, ${llm.filter((c) => c.error).length} failed`,
      );
    console.log(`  Report: ${file}`);
    return { path: file, status: status.status, edition, summary };
  },
};
