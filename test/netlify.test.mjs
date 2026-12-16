import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { STORE } from '../engine/config.mjs';
import { parseProfile, readProfileFile } from '../engine/lib/profile.mjs';
import { openStore } from '../engine/lib/store.mjs';
import { editionDate } from '../engine/lib/time.mjs';
import digest from '../netlify/functions/digest.mjs';
import feedback, { findStory } from '../netlify/functions/feedback.mjs';
import readArticle from '../netlify/functions/read-article.mjs';
import { dispatch } from '../netlify/functions/trigger-digest.mjs';
import watchlist from '../netlify/functions/watchlist.mjs';

const KEY = 'test-key';
const SITE = 'https://brief.example';

/** The functions on a fresh files store, with SHARED_SECRET set; restored after the test. */
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-fn-'));
  const saved = { dir: STORE.dir, secret: process.env.SHARED_SECRET, backend: process.env.BRIEF_STORE };
  STORE.dir = dir;
  process.env.SHARED_SECRET = KEY;
  process.env.BRIEF_STORE = 'files';
  t.after(() => {
    STORE.dir = saved.dir;
    for (const [k, v] of [
      ['SHARED_SECRET', saved.secret],
      ['BRIEF_STORE', saved.backend],
    ])
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  });
  return { dir, store: openStore({ backend: 'files', dir }) };
}

const get = (url, key = KEY) => new Request(`${SITE}${url}`, { headers: key ? { 'x-digest-key': key } : {} });
const post = (url, body, key = KEY) =>
  new Request(`${SITE}${url}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { 'x-digest-key': key } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const EDITION = {
  schema: 2,
  edition: '2026-10-02',
  status: 'ok',
  tiers: [
    {
      id: 'big',
      title: 'Big news',
      stories: [
        {
          story_id: 's_big',
          headline: 'A lab ships a model',
          kind: 'model_release',
          scores: { importance: 5, relevance: 5 },
          urls: ['https://lab.example/m'],
        },
      ],
    },
    { id: 'worth', title: 'Worth your time', stories: [] },
  ],
  list: [
    {
      id: 's_list',
      headline: 'A paper',
      kind: 'research',
      scores: { importance: 2, relevance: 5 },
      urls: ['https://arxiv.org/abs/1'],
    },
  ],
  below_cut: [
    { id: 's_cut', headline: 'A tool', scores: { importance: 3, relevance: 3 }, urls: ['https://gh.example/t'] },
  ],
  unranked: [],
};
const row = (edition, status, data = EDITION) => ({
  edition,
  status,
  trigger: 'netlify',
  generated_at: `${edition}T13:10:00.000Z`,
  data: { ...data, edition, status },
});

test('digest: the password gate, then today, else the last published edition', async (t) => {
  const { store } = setup(t);
  assert.equal((await digest(get('/api/digest', null))).status, 401);
  assert.equal((await digest(get('/api/digest', 'wrong-key'))).status, 401);
  assert.equal((await digest(get('/api/digest'))).status, 404); // nothing published yet

  await store.putEdition(row('2026-10-01', 'ok'));
  await store.putEdition(row('2026-10-02', 'failed'));
  const old = await (await digest(get('/api/digest'))).json();
  assert.equal(old.edition.edition, '2026-10-01'); // a failed day isn't shown in place of the last good one
  assert.equal(old.today, editionDate(new Date()));

  const today = editionDate(new Date());
  await store.putEdition(row(today, 'failed'));
  const res = await digest(get('/api/digest'));
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal((await res.json()).edition.status, 'failed'); // today's own edition shows, even a failed one
});

test('feedback: rows carry the story as shown (URLs, placement, scores); retried taps and bad ones add nothing', async (t) => {
  const { dir, store } = setup(t);
  await store.putEdition(row('2026-10-02', 'ok'));
  const tap = (id, story_id, rating, extra = {}) => ({
    tap_id: id,
    edition: '2026-10-02',
    story_id,
    rating,
    at: '2026-10-02T14:00:00.000Z',
    ...extra,
  });
  const batch = [
    tap('t1', 's_big', 'up', { note: 'great' }),
    tap('t2', 's_list', 'down'),
    tap('t3', 's_cut', 'miss'),
    tap('t4', 's_gone', 'up'),
    tap('t5', 's_big', 'meh'), // not a site rating
    { ...tap('t6', 's_big', 'up'), edition: '2026-02-30' }, // not a real day: Postgres would refuse the batch
    { story_id: 's_big', rating: 'up' }, // no id or edition
  ];
  assert.equal((await feedback(post('/api/feedback', { ratings: batch }, null))).status, 401);
  assert.equal((await feedback(get('/api/feedback'))).status, 405);
  assert.equal((await feedback(post('/api/feedback', 'not json'))).status, 400);
  assert.equal((await feedback(post('/api/feedback', { ratings: [] }))).status, 400);

  const res = await feedback(post('/api/feedback', { ratings: batch }));
  assert.deepEqual(await res.json(), { ok: true, stored: 4, skipped: 3 });
  await feedback(post('/api/feedback', { ratings: batch.slice(0, 2) })); // a retried batch
  const rows = fs
    .readFileSync(path.join(dir, 'feedback.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    rows.map((r) => [r.tap_id, r.rating, r.urls, r.data.placement ?? 'missing']),
    [
      ['t1', 'up', ['https://lab.example/m'], 'big'],
      ['t2', 'down', ['https://arxiv.org/abs/1'], 'list'],
      ['t3', 'miss', ['https://gh.example/t'], 'below_cut'],
      ['t4', 'up', [], 'missing'],
    ],
  );
  assert.deepEqual(rows[0], {
    tap_id: 't1',
    at: '2026-10-02T14:00:00.000Z',
    source: 'site',
    edition: '2026-10-02',
    story_id: 's_big',
    rating: 'up',
    note: 'great',
    urls: ['https://lab.example/m'],
    data: { placement: 'big', headline: 'A lab ships a model', kind: 'model_release', importance: 5, relevance: 5 },
  });
  assert.equal(findStory(EDITION, 's_list').placement, 'list');
  assert.equal(findStory(null, 's_list'), null);
});

test('watchlist: the gate, the profile line until the box saves, the format check, and an empty list', async (t) => {
  const { store } = setup(t);
  const symbols = async () => (await (await watchlist(get('/api/watchlist'))).json()).symbols;
  assert.equal((await watchlist(get('/api/watchlist', null))).status, 401);
  assert.equal((await watchlist(post('/api/watchlist', { watchlist: 'ZZZZ' }, 'wrong-key'))).status, 401);
  const del = new Request(`${SITE}/api/watchlist`, { method: 'DELETE', headers: { 'x-digest-key': KEY } });
  assert.equal((await watchlist(del)).status, 405);
  // Before a save: the profile's Watchlist line (the files store reads interests.md, or the example),
  // with the entries that aren't symbols, which the box shows rather than dropping on the first save.
  assert.deepEqual(await (await watchlist(get('/api/watchlist'))).json(), parseProfile(readProfileFile()).watchlist);

  assert.equal((await watchlist(post('/api/watchlist', 'not json'))).status, 400);
  assert.equal((await watchlist(post('/api/watchlist', { watchlist: ['ZZZZ'] }))).status, 400);
  assert.equal((await watchlist(post('/api/watchlist', { watchlist: 'ZZZZ, '.repeat(400) }))).status, 400);
  const bad = await watchlist(post('/api/watchlist', { watchlist: 'ZZZZ, not a symbol, zzzz' }));
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /: not a symbol, zzzz$/); // a repeat is rejected too
  assert.equal(await store.getWatchlist(), null, 'a rejected list saves nothing');

  const ok = await watchlist(post('/api/watchlist', { watchlist: 'zzzz, QQQZ (Quux Corp; Jane Doe) ' }));
  const saved = [
    { symbol: 'ZZZZ', aliases: [] },
    { symbol: 'QQQZ', aliases: ['Quux Corp', 'Jane Doe'] },
  ];
  assert.deepEqual(await ok.json(), { symbols: saved });
  assert.equal(await store.getWatchlist(), 'zzzz, QQQZ (Quux Corp; Jane Doe)');
  assert.deepEqual(await symbols(), saved);
  // Removing every symbol saves an empty list, which doesn't bring the profile line back.
  assert.equal((await watchlist(post('/api/watchlist', { watchlist: '' }))).status, 200);
  assert.deepEqual(await symbols(), []);
});

test('read-article: the gate, http(s) URLs only, and text from the shared extractor', async (t) => {
  setup(t);
  const realFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const paragraph = 'A model was released today with new weights and a long technical report. '.repeat(12);
  globalThis.fetch = async () =>
    new Response(`<html><body><nav>menu</nav><article><p>${paragraph}</p></article></body></html>`);
  assert.equal((await readArticle(get('/api/read-article?url=https://a.example/x', null))).status, 401);
  assert.equal((await readArticle(get('/api/read-article?url=javascript:alert(1)'))).status, 400);
  const ok = await readArticle(get(`/api/read-article?url=${encodeURIComponent('https://a.example/x')}`));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('cache-control'), 'private, max-age=3600');
  const { text } = await ok.json();
  assert.match(text, /^A model was released today/);
  assert.ok(!text.includes('menu'));
  globalThis.fetch = async () => new Response('<html><body>Subscribe to read</body></html>');
  assert.equal((await readArticle(get('/api/read-article?url=https://a.example/paywall'))).status, 422);
});

test('trigger: dispatches digest.yml on main as "netlify", retrying a 5xx once but not a 4xx', async () => {
  // GitHub's API: the workflow (with its state), its enable endpoint, and dispatches answering `statuses` in turn.
  const fake = (statuses, state = 'active') => {
    const seen = [];
    const fetch = async (url, init) => {
      seen.push({ url, method: init.method, init });
      if (init.method === 'GET') return new Response(JSON.stringify({ state }), { status: 200 });
      if (init.method === 'PUT') return new Response(null, { status: 204 });
      const status = statuses.shift();
      return new Response(status === 204 ? null : 'error', { status });
    };
    return { fetch, seen };
  };
  const base = 'https://api.github.com/repos/me/brief/actions/workflows/digest.yml';
  const ok = fake([204]);
  assert.deepEqual(await dispatch({ repo: 'me/brief', token: 'tok', fetch: ok.fetch }), {
    ok: true,
    status: 204,
    enabled: false,
  });
  assert.deepEqual(
    ok.seen.map((c) => `${c.method} ${c.url}`),
    [`GET ${base}`, `POST ${base}/dispatches`],
  );
  const post = ok.seen[1].init;
  assert.equal(post.headers.authorization, 'Bearer tok');
  assert.deepEqual(JSON.parse(post.body), { ref: 'main', inputs: { trigger: 'netlify' } });

  const flaky = fake([502, 204]);
  assert.equal((await dispatch({ repo: 'me/brief', token: 'tok', fetch: flaky.fetch, retryMs: 0 })).ok, true);
  assert.equal(flaky.seen.filter((c) => c.method === 'POST').length, 2);
  const denied = fake([403, 204]);
  const r = await dispatch({ repo: 'me/brief', token: 'tok', fetch: denied.fetch, retryMs: 0 });
  assert.equal(r.ok, false);
  assert.match(r.error, /GitHub answered 403/);
  assert.equal(denied.seen.filter((c) => c.method === 'POST').length, 1);
});

test('trigger: re-enables a workflow GitHub switched off for inactivity, never one switched off by hand', async () => {
  const run = async (state) => {
    const seen = [];
    const fetch = async (url, init) => {
      seen.push(init.method);
      if (init.method === 'GET') return new Response(JSON.stringify({ state }), { status: 200 });
      return new Response(null, { status: 204 });
    };
    const r = await dispatch({ repo: 'me/brief', token: 'tok', fetch });
    return { enabled: r.enabled, calls: seen };
  };
  assert.deepEqual(await run('disabled_inactivity'), { enabled: true, calls: ['GET', 'PUT', 'POST'] });
  assert.deepEqual(await run('disabled_manually'), { enabled: false, calls: ['GET', 'POST'] });
});

test("npm run demo: the sample edition is served as today's, with no .env, and holds nothing personal", async (t) => {
  const server = spawn(process.execPath, ['server.mjs', '--demo'], { env: { ...process.env, PORT: '0' } });
  t.after(() => server.kill());
  const [line] = await once(server.stdout, 'data');
  const url = /http:\/\/localhost:\d+/.exec(String(line))[0];
  assert.equal((await fetch(`${url}/`)).status, 200);
  assert.equal((await fetch(`${url}/api/digest`)).status, 401);
  const { today, edition } = await (await fetch(`${url}/api/digest`, { headers: { 'x-digest-key': 'demo' } })).json();
  assert.equal(today, edition.edition);
  assert.ok(edition.tiers.some((tier) => tier.stories.length) && edition.list.length);
  const box = await (await fetch(`${url}/api/watchlist`, { headers: { 'x-digest-key': 'demo' } })).json();
  assert.deepEqual(
    box.symbols.map((x) => x.symbol),
    ['AAPL', 'MSFT'], // demo/watchlist.txt, never the local interests.md
  );
  assert.equal(edition.watchlist, undefined); // Finnhub's free tier doesn't allow publishing its data
  assert.doesNotMatch(JSON.stringify(edition), /matched_interest|unlocked_article_code|accessToken/);
});

/** Local imports of a module, recursively (`import ... from './x.mjs'`), as repo-relative paths. */
function localImports(file, seen = new Set()) {
  for (const [, spec] of fs.readFileSync(file, 'utf8').matchAll(/^import .* from '(\.{1,2}\/[^']+)';$/gm)) {
    const dep = path.resolve(path.dirname(file), spec);
    if (seen.has(dep)) continue;
    seen.add(dep);
    localImports(dep, seen);
  }
  return seen;
}

test('netlify/ignore.sh deploys on a change to any file the functions import', () => {
  const root = path.resolve('.');
  const script = fs.readFileSync('netlify/ignore.sh', 'utf8');
  const watched = script
    .slice(script.indexOf('-- \\'))
    .split(/\s+/)
    .filter((w) => /^[\w./-]+$/.test(w) && w !== '--');
  const functions = fs.readdirSync('netlify/functions').map((f) => path.resolve('netlify/functions', f));
  const deps = [...new Set(functions.flatMap((f) => [...localImports(f)]))].map((f) =>
    path.relative(root, f).replace(/\\/g, '/'),
  );
  const missing = deps.filter((d) => !watched.some((w) => (w.endsWith('/') ? d.startsWith(w) : d === w)));
  assert.deepEqual(missing, [], 'add these to netlify/ignore.sh');
  assert.ok(deps.includes('engine/lib/store.mjs') && deps.includes('engine/lib/extract.mjs'));
});
