import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activeWatchlist, parseProfile, profileText } from '../../engine/lib/profile.mjs';
import { publish, triggerNotice } from '../../engine/lib/publish.mjs';
import { loadState } from '../../engine/lib/state.mjs';
import { openStore } from '../../engine/lib/store.mjs';
import { supabaseClient } from '../../engine/lib/supabase.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mb-store-'));
const KEY = 'sb_secret_test';

/**
 * Enough of Supabase's REST API (PostgREST) for the store: eq/lt/lte/in filters, order, limit, select,
 * upsert with merge-duplicates, insert with ignore-duplicates, delete. Identity columns get ids.
 */
function fakeSupabase() {
  const tables = {};
  const log = [];
  let nextId = 1;
  const UNIQUE = { feedback: ['tap_id'] };
  async function fetch(url, { method, headers, body }) {
    const u = new URL(url);
    const table = u.pathname.split('/').pop();
    log.push({ method, table, query: decodeURIComponent(u.search), headers, body });
    const rows = (tables[table] ??= []);
    const filters = [];
    let order = null;
    let limit = null;
    let select = null;
    let conflict = UNIQUE[table] ?? null;
    for (const [k, v] of u.searchParams) {
      if (k === 'order') order = v.split('.');
      else if (k === 'limit') limit = Number(v);
      else if (k === 'select') select = v.split(',');
      else if (k === 'on_conflict') conflict = v.split(',');
      else filters.push([k, v.slice(0, v.indexOf('.')), v.slice(v.indexOf('.') + 1)]);
    }
    const ops = {
      eq: (a, v) => a === v,
      lt: (a, v) => a < v,
      lte: (a, v) => a <= v,
      in: (a, v) => v.slice(1, -1).split(',').includes(a),
    };
    const match = (r) => filters.every(([k, op, v]) => ops[op](String(r[k]), v));
    if (method === 'GET') {
      let out = rows.filter(match);
      if (order) out.sort((a, b) => (a[order[0]] < b[order[0]] ? -1 : 1) * (order[1] === 'desc' ? -1 : 1));
      if (limit != null) out = out.slice(0, limit);
      if (select) out = out.map((r) => Object.fromEntries(select.map((c) => [c, r[c]])));
      return new Response(JSON.stringify(structuredClone(out)), { status: 200 });
    }
    if (method === 'DELETE') {
      tables[table] = rows.filter((r) => !match(r));
      return new Response(null, { status: 204 });
    }
    for (const row of JSON.parse(body)) {
      const dup = conflict && rows.find((r) => conflict.every((c) => r[c] != null && r[c] === row[c]));
      if (dup && headers.prefer.includes('merge-duplicates')) Object.assign(dup, row);
      else if (dup && !headers.prefer.includes('ignore-duplicates'))
        return new Response('{"code":"23505","message":"duplicate key"}', { status: 409 });
      else if (!dup) rows.push({ ...(['runs', 'feedback', 'evals'].includes(table) ? { id: nextId++ } : {}), ...row });
    }
    return new Response(null, { status: 201 });
  }
  return { fetch, tables, log };
}

const backends = {
  files: () => {
    const dir = tmp();
    return { store: openStore({ backend: 'files', dir }), dir };
  },
  supabase: () => {
    const fake = fakeSupabase();
    const env = { SUPABASE_URL: 'https://x.supabase.co/', SUPABASE_SECRET_KEY: KEY };
    return { store: openStore({ env, fetch: fake.fetch }), fake };
  },
};

const stateWith = (id) => {
  const s = loadState(null);
  s.seen.openrouter = new Set([id, 'a/b']);
  s.stories = { [`s_${id}`]: { headline: id, shown: [] } };
  return s;
};

for (const [name, make] of Object.entries(backends)) {
  test(`${name} store: editions by date, and the last one before a day`, async () => {
    const { store } = make();
    assert.equal(store.backend, name);
    assert.equal(await store.lastEdition(), null);
    const row = (edition, trigger) => ({
      edition,
      status: 'ok',
      trigger,
      generated_at: `${edition}T13:10:00.000Z`,
      data: { schema: 2, edition },
    });
    await store.putEdition(row('2026-10-05', 'netlify'));
    await store.putEdition(row('2026-10-06', 'schedule'));
    await store.putEdition({ ...row('2026-10-06', 'manual'), status: 'degraded' }); // a forced rerun replaces it
    assert.deepEqual(await store.getEdition('2026-10-06'), { ...row('2026-10-06', 'manual'), status: 'degraded' });
    assert.equal(await store.getEdition('2026-10-07'), null);
    assert.equal((await store.lastEdition('2026-10-06')).edition, '2026-10-05');
    assert.equal((await store.lastEdition()).edition, '2026-10-06');
    // A failed day is stored for the site, but the next day starts from the last published one.
    await store.putEdition({ ...row('2026-10-07', 'netlify'), status: 'failed' });
    assert.equal((await store.getEdition('2026-10-07')).status, 'failed');
    assert.equal((await store.lastEdition('2026-10-08')).edition, '2026-10-06');
    assert.equal((await store.lastEdition()).edition, '2026-10-06');
  });

  test(`${name} store: state as saved with an edition (or the newest before it); old state is pruned`, async () => {
    const { store } = make();
    assert.equal(await store.loadState('2026-10-06'), null);
    await store.saveState('2026-10-05', stateWith('m5'));
    await store.saveState('2026-10-06', stateWith('m6'));
    const with5 = await store.loadState('2026-10-05'); // a forced rerun of 10-06: its last published edition is 10-05
    assert.equal(with5.edition, '2026-10-05');
    assert.deepEqual([...with5.state.seen.openrouter].sort(), ['a/b', 'm5']);
    assert.deepEqual(Object.keys(with5.state.stories), ['s_m5']);
    const with6 = await store.loadState('2026-10-06');
    assert.equal(with6.edition, '2026-10-06');
    assert.deepEqual(with6.state.listed, {});
    assert.equal((await store.loadState('2026-10-09')).edition, '2026-10-06'); // an edition that saved no state
    await store.saveState('2026-10-20', stateWith('m20')); // keeps 14 days: 10-06 onward
    assert.equal(await store.loadState('2026-10-05'), null);
    assert.equal((await store.loadState('2026-10-19')).edition, '2026-10-06');
    await store.saveState('2026-10-21', stateWith('m21'));
    assert.equal((await store.loadState('2026-10-20')).edition, '2026-10-20');
    assert.equal(await store.loadState('2026-10-19'), null);
  });

  test(`${name} store: labels replace their day and round-trip; labeled days merge the batch and the day row`, async () => {
    const { store } = make();
    const label = (sid, l) => ({
      day: '2026-09-25',
      split: 'tune',
      sid,
      kind: 'card',
      label: l,
      reasons: ['release'],
      note: 'n',
      title: `T ${sid}`,
      urls: [`https://a.com/${sid}`],
      not_same: [],
      dup_of: null,
      link: `https://a.com/${sid}`,
      where: 'a.com',
      blocked: false,
      at: '2026-09-29T04:00:00.000Z',
    });
    await store.replaceLabels('2026-09-25', [label('s1', 'must'), label('s2', 'no')]);
    await store.replaceLabels('2026-09-22', [{ ...label('s9', 'meh'), day: '2026-09-22' }]);
    assert.deepEqual(await store.labels('2026-09-25'), [label('s1', 'must'), label('s2', 'no')]);
    await store.replaceLabels('2026-09-25', [label('s2', 'want')]); // importing a day again replaces it
    assert.deepEqual(await store.labels('2026-09-25'), [label('s2', 'want')]);
    assert.equal((await store.labels('2026-09-22')).length, 1);

    await store.putLabelDay({ day: '2026-09-25', split: 'tune', batch: { stories: [1, 2] } });
    await store.putLabelDay({ day: '2026-09-25', split: 'tune', data: { day_tag: 'busy' } });
    assert.deepEqual(await store.getLabelDay('2026-09-25'), {
      day: '2026-09-25',
      split: 'tune',
      batch: { stories: [1, 2] },
      data: { day_tag: 'busy' },
    });
    assert.equal(await store.getLabelDay('2026-09-26'), null);
  });
}

test('files store: a retried tap is stored once; runs and evals land in the folder', async () => {
  const { store, dir } = backends.files();
  const tap = (id, rating) => ({ tap_id: id, source: 'site', edition: '2026-10-06', story_id: 's', rating });
  await store.addRatings([tap('t1', 'up'), tap('t2', 'down'), tap('t2', 'down')]);
  await store.addRatings([tap('t1', 'up'), tap('t3', 'clear')]);
  const rows = fs
    .readFileSync(path.join(dir, 'feedback.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    rows.map((r) => r.tap_id),
    ['t1', 't2', 't3'],
  );
  await store.addRun({ edition: '2026-10-06', started_at: '2026-10-06T13:05:09.000Z', status: 'ok' });
  assert.ok(fs.existsSync(path.join(dir, 'runs', '2026-10-06_130509000.json')));
  await store.addEval({ at: 'x', day: '2026-09-25' });
  await store.addEval({ at: 'y', day: '2026-09-25' });
  assert.equal(fs.readFileSync(path.join(dir, 'evals.jsonl'), 'utf8').trim().split('\n').length, 2);
});

test('supabase store: the secret key goes only in the apikey header; taps, runs, evals and the profile', async () => {
  const { store, fake } = backends.supabase();
  await assert.rejects(store.getProfile(), /no profile in the settings table/);
  await store.putProfile('Strong interest in: x.');
  await store.putProfile('Strong interest in: y.');
  assert.equal(await store.getProfile(), 'Strong interest in: y.');
  assert.equal(await store.getWatchlist(), null);
  await store.putWatchlist('ZZZZ, QQQZ (Quux Corp)');
  assert.equal(await store.getWatchlist(), 'ZZZZ, QQQZ (Quux Corp)');
  assert.equal(await store.getProfile(), 'Strong interest in: y.', 'the watchlist is its own settings row');
  const tap = (id) => ({ tap_id: id, source: 'site', edition: '2026-10-06', story_id: 's', rating: 'up' });
  await store.addRatings([tap('t1'), tap('t2')]);
  await store.addRatings([tap('t1')]); // a retried batch
  assert.deepEqual(
    fake.tables.feedback.map((r) => r.tap_id),
    ['t1', 't2'],
  );
  await store.addRun({ edition: '2026-10-06', status: 'ok' });
  await store.addEval({ day: '2026-09-25', data: {} });
  assert.equal(fake.tables.runs.length, 1);
  assert.equal(fake.tables.evals.length, 1);
  for (const r of fake.log) {
    assert.ok(r.query === '' || !r.query.includes(KEY));
    assert.equal(r.headers.apikey, KEY);
    assert.equal(r.headers.authorization, undefined);
  }
  const insert = fake.log.find((r) => r.table === 'feedback' && r.method === 'POST');
  assert.equal(insert.query, '?on_conflict=tap_id');
  assert.equal(insert.headers.prefer, 'resolution=ignore-duplicates,return=minimal');
  assert.match(fake.log.find((r) => r.table === 'settings' && r.method === 'POST').headers.prefer, /merge-duplicates/);

  // Labels carry fixed ids, so an insert retried after a lost response adds nothing.
  await store.replaceLabels('2026-09-25', [{ day: '2026-09-25', sid: 's1', label: 'want', urls: [] }]);
  const labelInsert = fake.log.findLast((r) => r.table === 'feedback' && r.method === 'POST');
  assert.equal(JSON.parse(labelInsert.body)[0].tap_id, 'labels:2026-09-25:s1');
  assert.equal(labelInsert.query, '?on_conflict=tap_id');

  // Postgres rejects NUL in text, so it is dropped on the way in.
  const nul = String.fromCharCode(0);
  await store.putEdition({
    edition: '2026-10-06',
    status: 'ok',
    trigger: 'm',
    generated_at: 'x',
    data: { h: `a${nul}b` },
  });
  assert.equal((await store.getEdition('2026-10-06')).data.h, 'ab');
});

test('supabase client: retries 5xx and network errors, then reports the status without the key', async () => {
  let calls = 0;
  const flaky = async () => {
    calls++;
    if (calls === 1) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    if (calls === 2) return new Response('busy', { status: 503 });
    return new Response('[{"a":1}]', { status: 200 });
  };
  const db = supabaseClient({ url: 'https://x.supabase.co', key: KEY, fetch: flaky, backoffMs: [0, 0] });
  assert.deepEqual(await db.select('editions', 'limit=1'), [{ a: 1 }]);
  assert.equal(calls, 3);
  const bad = supabaseClient({
    url: 'https://x.supabase.co',
    key: KEY,
    fetch: async () => new Response('{"message":"permission denied for table editions"}', { status: 401 }),
    backoffMs: [0, 0],
  });
  await assert.rejects(bad.select('editions'), (e) => {
    assert.match(e.message, /Supabase GET editions: HTTP 401 .*permission denied/);
    assert.ok(!e.message.includes(KEY));
    return true;
  });
  const down = supabaseClient({
    url: 'https://x.supabase.co',
    key: KEY,
    fetch: async () => {
      throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } });
    },
    backoffMs: [0, 0],
  });
  await assert.rejects(down.select('editions'), /Supabase GET editions: ENOTFOUND/);
});

test('openStore picks Supabase only when both keys are set', () => {
  assert.equal(openStore({ env: {}, dir: tmp() }).backend, 'files');
  assert.throws(() => openStore({ env: { SUPABASE_URL: 'https://x.supabase.co' } }), /only one of SUPABASE_URL/);
  assert.equal(
    openStore({ backend: 'files', env: { SUPABASE_URL: 'https://x.supabase.co' }, dir: tmp() }).backend,
    'files',
  );
  assert.throws(() => openStore({ backend: 'supabase', env: {} }), /needs SUPABASE_URL and SUPABASE_SECRET_KEY/);
  assert.throws(() => openStore({ backend: 'postgres', env: {} }), /unknown store/);
});

test('publish: state, then the edition, then the run summary; a failed rerun never replaces a published edition', async () => {
  const dir = tmp();
  const store = openStore({ backend: 'files', dir });
  const at = (s) => new Date(`2026-10-06T13:05:0${s}.000Z`);
  const ctx = (status) => ({
    edition: '2026-10-06',
    trigger: 'netlify',
    status: { status, reasons: [] },
    state: stateWith('m6'),
    llm: { log: [{ cost_usd: 0.01 }, { cost_usd: 0.02 }] },
  });
  const outputs = (status) => ({
    report: { edition: { schema: 2, status, generated_at: '2026-10-06T13:11:00.000Z' }, summary: { status } },
  });

  const ok = await publish(store, ctx('ok'), outputs('ok'), { today: null, complete: true, startedAt: at(1) });
  assert.deepEqual(ok, { state: true, edition: true });
  assert.equal((await store.getEdition('2026-10-06')).status, 'ok');
  assert.equal((await store.loadState('2026-10-06')).edition, '2026-10-06');

  const today = await store.getEdition('2026-10-06');
  const failed = await publish(store, ctx('failed'), outputs('failed'), { today, complete: true, startedAt: at(2) });
  assert.deepEqual(failed, { state: false, edition: false });
  assert.equal((await store.getEdition('2026-10-06')).status, 'ok');

  const partial = await publish(store, ctx('ok'), {}, { today: null, complete: false, startedAt: at(3) });
  assert.deepEqual(partial, { state: false, edition: false });

  const runs = fs
    .readdirSync(path.join(dir, 'runs'))
    .sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, 'runs', f), 'utf8')));
  assert.deepEqual(
    runs.map((r) => [r.status, r.published, r.cost_usd, r.trigger]),
    [
      ['ok', true, 0.03, 'netlify'],
      ['failed', false, 0.03, 'netlify'],
      ['ok', false, 0.03, 'netlify'],
    ],
  );
  assert.deepEqual(runs[0].summary, { status: 'ok' });
  assert.equal(runs[2].summary.error, 'the run stopped before normalize');
});

test('trigger health: a notice when the backup schedule published two days running', () => {
  assert.equal(triggerNotice('schedule', { trigger: 'schedule' }).code, 'trigger_health');
  assert.equal(triggerNotice('schedule', { trigger: 'netlify' }), null);
  assert.equal(triggerNotice('netlify', { trigger: 'schedule' }), null);
  assert.equal(triggerNotice('schedule', null), null);
});

test('profile: Subscriptions lists the outlets you can open; the judge never sees it', () => {
  const p = parseProfile(
    'Strong interest in: agents.\nAvoid:\nTone: plain.\nSubscriptions: www.NYTimes.com, ft.com\n# Some interest in: ignored',
  );
  assert.deepEqual(p.subscriptions, ['nytimes.com', 'ft.com']);
  assert.deepEqual(p.avoid, []); // an empty line doesn't take the next line's text
  assert.equal(p.tone, 'plain');
  assert.equal(profileText(p), 'Strong interest in: agents.\nTone: plain.');
  assert.deepEqual(parseProfile('Strong interest in: agents.\nSubscriptions:').subscriptions, []);
});

test('profile: the Watchlist line takes symbols with ;-separated aliases, rejects the rest, and stops at 15', () => {
  const p = parseProfile(
    'Strong interest in: agents.\nWatchlist: zzzz, QQQZ (Quux Corp; Jane Doe), brk.b, not a symbol, ZZZZ, X (Y, Z)\n',
  );
  assert.deepEqual(p.watchlist.symbols, [
    { symbol: 'ZZZZ', aliases: [] },
    { symbol: 'QQQZ', aliases: ['Quux Corp', 'Jane Doe'] },
    { symbol: 'BRK.B', aliases: [] },
  ]);
  // a duplicate, and commas inside parentheses (which split the entry) are rejected
  assert.deepEqual(p.watchlist.rejected, ['not a symbol', 'ZZZZ', 'X (Y', 'Z)']);
  assert.equal(profileText(p), 'Strong interest in: agents.', 'the judge never sees the watchlist');
  assert.deepEqual(parseProfile('Strong interest in: agents.\nWatchlist:').watchlist, { symbols: [], rejected: [] });
  // BRK-B and BRK.B are one symbol (Finnhub writes BRK.B), so the second is a duplicate
  assert.deepEqual(parseProfile('Strong interest in: agents.\nWatchlist: zzzz-b, ZZZZ.B').watchlist, {
    symbols: [{ symbol: 'ZZZZ.B', aliases: [] }],
    rejected: ['ZZZZ.B'],
  });
  const many = Array.from({ length: 17 }, (_, i) => `A${String.fromCharCode(65 + i)}`).join(', ');
  const capped = parseProfile(`Strong interest in: agents.\nWatchlist: ${many}`).watchlist;
  assert.deepEqual([capped.symbols.length, capped.rejected], [15, ['AP', 'AQ']]);
});

test("profile: once the page's watchlist box saves a list, even an empty one, it replaces the Watchlist line", () => {
  const p = parseProfile('Strong interest in: agents.\nWatchlist: ZZZZ');
  assert.deepEqual(activeWatchlist(p, null), p.watchlist);
  assert.deepEqual(activeWatchlist(p, 'qqqz (Quux Corp; Jane Doe)'), {
    symbols: [{ symbol: 'QQQZ', aliases: ['Quux Corp', 'Jane Doe'] }],
    rejected: [],
  });
  assert.deepEqual(activeWatchlist(p, ''), { symbols: [], rejected: [] });
});
