import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeItem } from '../../engine/lib/item.mjs';
import { memoryIndex } from '../../engine/lib/memory.mjs';
import { assembleStory } from '../../engine/stages/assemble.mjs';
import { normalize } from '../../engine/stages/normalize.mjs';
import { buildEdition, editionFile, renderReport } from '../../engine/stages/report.mjs';
import { select } from '../../engine/stages/select.mjs';

test('report (LLM stages, no cards written): the picked stories are shown as headlines, and a flag is not repeated as a notice', () => {
  const items = [
    makeItem({
      id: 'hn:1',
      source: 'hn',
      family: 'community',
      title: 'Lab X releases Model Y',
      url: 'https://labx.com/y',
      engagement: { points: 250, comments: 190 },
    }),
  ];
  const n = normalize(items);
  const story = assembleStory(
    { gid: 'g1', unit_ids: [n.units[0].uid], headline: 'Lab X releases Model Y', models: [] },
    {
      edition: '2026-09-25',
      memory: {},
      idx: memoryIndex({}, '2026-09-25'),
      itemsById: new Map(n.items.map((i) => [i.id, i])),
      unitsById: new Map(n.units.map((u) => [u.uid, u])),
    },
  );
  const judged = {
    [story.story_id]: {
      importance: 5,
      relevance: 5,
      matched_interest: 'none',
      event_type: 'model_release',
      release_class: 'new_version',
      source_quality: 'primary',
      followup_status: 'not_followup',
      importance_reason: 'a new version',
      judged_by: 'bulk',
    },
  };
  const flag = { level: 'degraded', code: 'judge_backup', text: 'Ranked by the backup model today' };
  const judge = {
    judged,
    backup_used: true,
    judged_by_backup: 1,
    judge_version: 'j1:test',
    flags: [flag],
    notices: [{ source: 'judge', level: 'warn', code: 'judge_backup', text: flag.text }],
  };
  const sel = select([story], judge, { counts: { items: 1, streamsOk: 1, streamsExpected: 1 } });
  const fetch = {
    edition: '2026-09-25',
    now: '2026-09-25T18:34:00.000Z',
    since: '2026-09-24T06:34:00.000Z',
    replay: true,
    items,
    health: [{ source: 'hn', ok: true, parsed: 1, emitted: 1, ms: 1, notes: [], error: null }],
    notices: [],
  };
  const html = renderReport(
    {},
    {
      fetch,
      normalize: n,
      group: { stats: { stories: 1, keep_rate: 1, llm_keep_rate: 1 } },
      assemble: { stories: [story], suppressed: [], stats: { suppressed_rehash: 0, followup_candidates: 0 } },
      judge,
      select: sel,
    },
    { status: 'degraded', reasons: [flag] },
  );
  assert.match(html, /<h2>Big news \(1, no cards written\)<\/h2>/);
  assert.match(html, /Lab X releases Model Y<\/a><\/td><td>I5·R2<\/td>/);
  assert.match(html, /model_release · new_version · primary · backup/);
  assert.equal(html.match(/Ranked by the backup model today/g).length, 1, 'the flag shows once');
});

test('report (no LLM): status, streams, a failing source, a stale feed notice, the funnel and merged units', () => {
  const items = [
    makeItem({
      id: 'hn:1',
      source: 'hn',
      family: 'community',
      title: 'Court upholds blacklisting',
      url: 'https://www.cnbc.com/story',
      discussion_url: 'https://news.ycombinator.com/item?id=1',
      engagement: { points: 250, comments: 190 },
    }),
    makeItem({
      id: 'tm:260925p10',
      source: 'techmeme',
      family: 'coverage',
      title: "A federal appeals court upholds DOD's Anthropic blacklisting",
      url: 'https://www.cnbc.com/story',
      engagement: { outlets: 19 },
    }),
    makeItem({
      id: 'or:openai/gpt-6-sol',
      source: 'openrouter',
      family: 'official',
      vendor: 'openai',
      official_kind: 'model_catalog',
      title: 'OpenAI: GPT-6 Sol',
      url: 'https://openrouter.ai/openai/gpt-6-sol',
      model_ids: ['openai/gpt-6-sol'],
    }),
  ];
  const fetch = {
    edition: '2026-09-25',
    now: '2026-09-25T18:34:00.000Z',
    since: '2026-09-24T06:34:00.000Z',
    replay: true,
    items,
    health: [
      {
        source: 'hn',
        ok: true,
        parsed: 89,
        emitted: 1,
        ms: 40,
        newest_entry_at: '2026-09-25T16:04:04Z',
        notes: [],
        error: null,
      },
      {
        source: 'alphaxiv',
        ok: false,
        parsed: 0,
        emitted: 0,
        ms: 30,
        newest_entry_at: null,
        notes: [],
        error: 'all requests failed (HTTP 403)',
      },
      {
        source: 'labwatch',
        ok: true,
        parsed: 10,
        emitted: 0,
        ms: 90,
        notes: [],
        error: null,
        subfeeds: [
          {
            id: 'zai_release_notes',
            ok: true,
            stale: true,
            parsed: 17,
            emitted: 0,
            newest_entry_at: '2026-06-01T00:00:00Z',
            error: null,
          },
        ],
      },
    ],
    notices: [
      {
        level: 'warn',
        code: 'stale',
        text: 'labwatch/zai_release_notes: newest entry is from 2026-06-01, older than 60 days',
      },
    ],
  };
  const html = renderReport(
    {},
    { fetch, normalize: normalize(items) },
    { status: 'degraded', reasons: [{ level: 'degraded', code: 'x', text: 'Only 2 of 3 streams worked today' }] },
  );
  assert.match(html, /2 of 3 streams ok · status <b class="st-degraded">degraded<\/b>/);
  assert.match(
    html,
    /<td>alphaxiv<\/td><td><b>NO<\/b><\/td><td>0<\/td><td>0<\/td><td>30<\/td><td><\/td><td>all requests failed \(HTTP 403\)<\/td>/,
  );
  assert.match(html, /<td>zai_release_notes<\/td><td>ok \(stale\)<\/td>/);
  assert.match(html, /\[warn\] labwatch\/zai_release_notes: newest entry is from 2026-06-01/);
  assert.match(html, /3 items fetched → 3 after the paper cut → 2 units/);
  assert.match(html, /<td>openai<\/td><td>openrouter<\/td><td>OpenAI: GPT-6 Sol<\/td><td>gpt-6<\/td>/);
  assert.match(html, /<td>u1<\/td><td>community\+coverage<\/td><td>hn, techmeme<\/td><td>2<\/td>/);
});

test('edition: the headline list carries each story\'s summary; "didn\'t make the cut" skips stories listed today or on an earlier day', () => {
  const st = (id) => ({
    story_id: id,
    headline: `H ${id}`,
    primary: { url: `https://a.com/${id}` },
    member_urls: [`https://a.com/${id}`],
  });
  const j = (id) => ({ importance_reason: `r ${id}`, event_type: 'research', matched_interest: 'strong: x' });
  const sel = {
    placements: {
      l: { placement: 'below', below_reason: 'bar', I: 2, R: 5 },
      c: { placement: 'below', below_reason: 'bar', I: 2, R: 3 },
      y: { placement: 'below', below_reason: 'listed_before', I: 2, R: 5 },
    },
    tiers: { overflow: [], list: ['l'], unranked: [] },
    counts: { cleared: 0, big: 0 },
    summary_line: 'S',
    banner: null,
    day_type: 'quiet',
  };
  const primary = { url: 'https://a.com/l', label: 'a.com', type: 'reporting' };
  const list = [
    {
      story_id: 'l',
      headline: 'H l',
      kind: 'research',
      summary: 'What happened. Why it is interesting.',
      primary,
      cleared: false,
      text_read: true,
      source_url: 'https://a.com/l',
      supports_headline: true,
      error: null,
    },
  ];
  const e = buildEdition(
    { edition: '2026-09-25' },
    {
      assemble: { stories: [st('l'), st('c'), st('y')] },
      select: sel,
      judge: { judged: { l: j('l'), c: j('c'), y: j('y') } },
      cards: { cards: [], list },
    },
    { status: 'ok', reasons: [] },
  );
  assert.deepEqual(e.list, [
    {
      id: 'l',
      headline: 'H l',
      kind: 'research',
      summary: 'What happened. Why it is interesting.',
      primary,
      cleared: false,
      followup: null,
      reason: 'I2·R5 · r l',
      scores: { importance: 2, relevance: 5 },
      text_read: true,
      urls: ['https://a.com/l'],
    },
  ]);
  assert.deepEqual(
    e.below_cut.map((x) => [x.id, x.scores, x.urls]),
    [['c', { importance: 2, relevance: 3 }, ['https://a.com/c']]],
  );
  assert.equal('watchlist' in e, false, 'no watchlist field without a watchlist');
  const section = { status: 'ok', notices: [], market: [], symbols: [] };
  const withList = buildEdition(
    { edition: '2026-09-25' },
    {
      assemble: { stories: [st('l'), st('c'), st('y')] },
      select: sel,
      judge: { judged: { l: j('l'), c: j('c'), y: j('y') } },
      cards: { cards: [], list },
      watchlist: { section, report: null },
    },
    { status: 'ok', reasons: [] },
  );
  assert.deepEqual(withList.watchlist, section);
});

test('report: the LLM calls recorded in the run folder are listed, with what Azure billed', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-report-'));
  fs.mkdirSync(path.join(outDir, 'llm'));
  const entry = (stage, cost) => ({
    entry: {
      stage,
      model: 'azure:gpt-6-luna',
      ms: 2000,
      attempts: 1,
      input_tokens: 1000,
      output_tokens: 200,
      thinking_tokens: 50,
      finish: 'STOP',
      cost_usd: cost,
      paid_cost_usd: cost,
      error: null,
    },
  });
  fs.writeFileSync(path.join(outDir, 'llm', '01-judge.json'), JSON.stringify(entry('judge', 0.0065)));
  fs.writeFileSync(path.join(outDir, 'llm', '02-list.json'), JSON.stringify(entry('list', 0.0002)));
  // A JSON parse error quotes the answer, which names symbols: the report keeps only its kind.
  const wl = entry('watchlist', 0);
  wl.entry.error = `bad_json: Unexpected token 'x', ..."symbol":"ZZZZ"x... is not valid JSON`;
  wl.entry.tries = [{ status: 429, error: 'slow down on ZZZZ' }];
  fs.writeFileSync(path.join(outDir, 'llm', '03-watchlist.json'), JSON.stringify(wl));
  fs.writeFileSync(path.join(outDir, 'llm', 'notes.txt'), 'not a call record');
  const items = [makeItem({ id: 'hn:1', source: 'hn', family: 'community', title: 'T', url: 'https://a.com/t' })];
  const fetch = {
    edition: '2026-09-25',
    now: '2026-09-25T18:34:00.000Z',
    since: '2026-09-24T06:34:00.000Z',
    replay: true,
    items,
    health: [{ source: 'hn', ok: true, parsed: 1, emitted: 1, ms: 1, notes: [], error: null }],
    notices: [],
  };
  const html = renderReport({ outDir }, { fetch, normalize: normalize(items) }, { status: 'ok', reasons: [] });
  assert.match(html, /<h2>LLM calls \(3\)<\/h2>/);
  assert.match(html, /<td>watchlist<\/td>.*<td>bad_json<\/td><td>429<\/td>/);
  assert.doesNotMatch(html, /ZZZZ/);
  assert.match(html, /<td>01-judge\.json<\/td><td>judge<\/td>/);
  assert.match(html, /\$0\.0067 billed to the Azure credit/);
});

test('watchlist: in the stored edition, but not in edition.json or report.html (they go into the public artifact)', () => {
  const items = [makeItem({ id: 'hn:1', source: 'hn', family: 'community', title: 'T', url: 'https://a.com/t' })];
  const fetch = {
    edition: '2026-11-26',
    now: '2026-11-26T13:05:00.000Z',
    since: '2026-11-25T01:05:00.000Z',
    replay: true,
    items,
    health: [{ source: 'hn', ok: true, parsed: 1, emitted: 1, ms: 1, notes: [], error: null }],
    notices: [],
  };
  const watchlist = {
    section: {
      status: 'partial',
      notices: ['Watchlist: no quote for QQQZ today'],
      market: [],
      symbols: [{ symbol: 'ZZZZ', name: 'Zeez', events: [{ headline: 'Zeez wins' }], filings: [] }],
    },
    report: { calls: 9, failed: 1, flags: [] },
  };
  const html = renderReport({}, { fetch, normalize: normalize(items), watchlist }, { status: 'ok', reasons: [] });
  assert.match(html, /<h2>Watchlist<\/h2>\n<p>partial · 1 symbols · 1 events · 1 notices · 9 calls, 1 failed/);
  assert.doesNotMatch(html, /ZZZZ|QQQZ|Zeez/);
  const edition = { schema: 2, edition: '2026-11-26', watchlist: watchlist.section };
  assert.deepEqual(JSON.parse(editionFile(edition)), { schema: 2, edition: '2026-11-26' });
});
