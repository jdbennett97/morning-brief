import { test } from 'node:test';
import assert from 'node:assert/strict';
import fetchStage, { assessHealth } from '../../engine/stages/fetch.mjs';
import labwatch from '../../engine/sources/labwatch.mjs';
import { loadState } from '../../engine/lib/state.mjs';
import { fixture, runAdapter } from '../helpers.mjs';

const NOW = new Date('2026-09-28T13:05:00Z');
const h = (f) => ({
  source: 's',
  ok: false,
  error: null,
  parsed: 10,
  emitted: 10,
  notes: [],
  requests: [{ label: 'a', error: null }],
  newest_entry_at: '2026-09-28T10:00:00Z',
  ...f,
});
const conf = (f) => ({ expected: { min: 5, max: 100 }, ...f });

test('a 200 that parses to nothing is a failure (markup changed), not a quiet day', () => {
  const health = h({ parsed: 0, emitted: 0 });
  const notices = assessHealth(health, conf(), NOW, false);
  assert.equal(health.ok, false);
  assert.equal(health.error, 'empty_parse');
  assert.deepEqual(
    notices.map((n) => n.code),
    ['source_failed'],
  );
});

test('fewer entries than expected fails; weekends can expect zero', () => {
  const low = h({ parsed: 2 });
  assessHealth(low, conf(), NOW, false);
  assert.equal(low.error, 'below_expected (2 < 5)');
  const weekend = h({ parsed: 0 });
  assessHealth(weekend, conf({ expected: { min: 5, max: 200, weekendMin: 0 } }), NOW, true);
  assert.equal(weekend.ok, true, 'HF Daily Papers has no papers on weekends');
});

test('all required requests failing is the error; optional misses do not count', () => {
  const all = h({
    parsed: 0,
    requests: [
      { label: 'a', error: 'HTTP 403' },
      { label: 'b', error: 'HTTP 403' },
      { label: 'r', error: 'replay_miss', optional: true },
    ],
  });
  assessHealth(all, conf(), NOW, false);
  assert.equal(all.error, 'all requests failed (HTTP 403)');
  const some = h({
    parsed: 50,
    requests: [
      { label: 'a', error: null },
      { label: 'b', error: 'timeout' },
      { label: 'r', error: 'replay_miss', optional: true },
    ],
  });
  assessHealth(some, conf(), NOW, false);
  assert.equal(some.ok, true);
  assert.deepEqual(some.notes, ['1 of 2 requests failed: b timeout']);
});

test('a source still answering 200 with only old entries is flagged stale', () => {
  const health = h({ newest_entry_at: '2026-09-20T00:00:00Z' });
  const notices = assessHealth(health, conf({ maxStalenessDays: 4 }), NOW, false);
  assert.equal(health.ok, true, 'stale is a warning, not a failure');
  assert.equal(health.stale, true);
  assert.equal(notices[0].code, 'stale');
  assert.match(notices[0].text, /newest entry is from 2026-09-20, older than 4 days/);
});

test('stale and failing subfeeds (Lab Watch) produce their own notices', () => {
  const health = h({
    source: 'labwatch',
    subfeeds: [
      {
        id: 'zai_release_notes',
        parsed: 17,
        newest_entry_at: '2026-06-01T00:00:00Z',
        maxStalenessDays: 60,
        error: null,
      },
      { id: 'openai_news_rss', parsed: 20, newest_entry_at: '2026-09-28T07:00:00Z', maxStalenessDays: 7, error: null },
      { id: 'deepmind_rss', parsed: 0, newest_entry_at: null, maxStalenessDays: 21, error: 'HTTP 503' },
    ],
  });
  const notices = assessHealth(health, conf(), NOW, false);
  assert.deepEqual(
    notices.map((n) => `${n.code} ${n.text.split(':')[0]}`),
    ['stale labwatch/zai_release_notes', 'subfeed_failed labwatch/deepmind_rss'],
  );
  assert.equal(health.subfeeds[1].stale, false);
});

test('more entries than expected is a note, not a failure', () => {
  const health = h({ parsed: 500 });
  assessHealth(health, conf(), NOW, false);
  assert.equal(health.ok, true);
  assert.deepEqual(health.notes, ['above expected (500 > 100)']);
});

test('some requests failing and nothing parsed names the failed request, not a markup change', () => {
  const health = h({
    source: 'hf_papers',
    parsed: 0,
    requests: [
      { label: 'hf_papers_today', error: 'HTTP 503' },
      { label: 'hf_papers_yesterday', error: null },
    ],
  });
  assessHealth(health, conf(), NOW, false); // Monday: yesterday (Sunday) has no papers
  assert.equal(health.error, '1 of 2 requests failed: hf_papers_today HTTP 503');
});

test('a feed whose entries stop carrying dates is flagged stale (the date format changed)', () => {
  const health = h({
    newest_entry_at: null,
    subfeeds: [{ id: 'deepseek_updates', parsed: 22, newest_entry_at: null, maxStalenessDays: 60, error: null }],
  });
  const notices = assessHealth(health, conf({ maxStalenessDays: 4 }), NOW, false);
  assert.deepEqual(
    notices.map((n) => n.text),
    [
      's: no entry dates parsed (the date format may have changed)',
      's/deepseek_updates: no entry dates parsed (the date format may have changed)',
    ],
  );
});

test('the second failed run in a row makes a source failing, with the date it started; a good run resets it', () => {
  const first = h({ parsed: 0, requests: [{ label: 'a', error: 'HTTP 429' }] });
  assessHealth(first, conf(), new Date('2026-09-27T13:05:00Z'), false, {});
  assert.equal(first.fail_streak, 1);
  const second = h({ parsed: 0, requests: [{ label: 'a', error: 'HTTP 429' }] });
  const notices = assessHealth(second, conf(), NOW, false, { fail_streak: 1, failing_since: first.failing_since });
  assert.equal(notices.at(-1).text, 's: all requests failed (HTTP 429) (failing since 2026-09-27, 2 runs in a row)');
  const ok = h({});
  assessHealth(ok, conf(), NOW, false, { fail_streak: 2, failing_since: first.failing_since });
  assert.deepEqual([ok.fail_streak, ok.failing_since], [0, null]);
});

// The fetch stage end to end, with a fake http client: a source that times out keeps none of its
// seen-set changes (its entries come back next run), and its client refuses requests after that.
function stageHttp(handler) {
  const log = [];
  const get = async (url, opts = {}) => {
    const entry = {
      source: opts.source,
      label: opts.label,
      optional: Boolean(opts.optional),
      status: null,
      error: null,
      ms: 0,
    };
    log.push(entry);
    const r = await handler(url, opts);
    Object.assign(entry, { status: r.status ?? null, error: r.ok ? null : r.error });
    return { json: null, label: opts.label, ...r };
  };
  return {
    mode: 'replay',
    log,
    get,
    forSource: (source) => ({ mode: 'replay', get: (url, opts = {}) => get(url, { ...opts, source }) }),
  };
}

test('fetch stage: a timed-out source keeps no seen-set changes, its entries come back next run, and health is recorded', async () => {
  const lab = (name) => fixture('labwatch', name);
  const bodies = {
    lab_openai_changelog: lab('openai_changelog.md'),
    lab_claude_release_notes: lab('claude_release_notes.md'),
    lab_gemini_changelog: lab('gemini_changelog.md'),
    lab_xai_release_notes: lab('xai_release_notes.md'),
    lab_zai_release_notes: lab('zai_release_notes.md'),
    lab_deepseek_updates: lab('deepseek_updates.html'),
    lab_deepmind_rss: lab('deepmind_rss.xml'),
    lab_openai_news_rss: lab('deepmind_rss.xml'),
    lab_google_research_rss: lab('deepmind_rss.xml'),
    lab_anthropic_sitemap: lab('anthropic_sitemap.xml'),
  };
  const state = loadState(null);
  await runAdapter(labwatch, { stream: 'labwatch', now: '2026-09-25T18:34:00Z', state, bodies }); // bootstrap: fills the seen-sets
  bodies.lab_anthropic_sitemap = bodies.lab_anthropic_sitemap.replace(
    '</urlset>',
    '<url><loc>https://www.anthropic.com/claude-fable-5-1</loc></url><url><loc>https://www.anthropic.com/news/fable-safety</loc></url></urlset>',
  );
  bodies.lab_claude_release_notes = bodies.lab_claude_release_notes.replace(
    '### September 24, 2026\n',
    "### September 25, 2026\n\n* We've launched Claude Fable 5.1 (`claude-fable-5-1`).\n\n### September 24, 2026\n",
  );
  const sizes = () => Object.fromEntries(Object.entries(state.seen).map(([k, v]) => [k, v.size]));
  const before = sizes();
  const now = new Date('2026-09-26T13:05:00Z');
  const ctx = (http, extra) => ({
    edition: '2026-09-26',
    now,
    since: new Date(now - 36 * 3600e3),
    replay: true,
    only: ['labwatch'],
    state,
    http,
    ...extra,
  });
  const serve =
    (slowTitles) =>
    async (url, { label }) => {
      if (label.includes('_title_')) {
        if (slowTitles) await new Promise((r) => setTimeout(r, 300));
        return { ok: false, status: 404, error: 'HTTP 404' };
      }
      return bodies[label]
        ? { ok: true, status: 200, body: bodies[label] }
        : { ok: false, status: null, error: 'replay_miss' };
    };

  const slow = stageHttp(serve(true));
  const failed = await fetchStage.run(ctx(slow, { sourceTimeoutMs: 200 }));
  assert.equal(failed.health[0].error, 'timed out after 0.2 s');
  assert.equal(failed.items.length, 0);
  assert.deepEqual(sizes(), before, 'nothing the timed-out adapter saw is recorded as seen');
  assert.equal(state.health.labwatch.fail_streak, 1);
  await new Promise((r) => setTimeout(r, 400)); // the abandoned adapter wakes up and asks for the next title
  assert.equal(slow.log.filter((r) => r.label.includes('_title_')).length, 1, 'requests after the timeout are refused');

  state.health.reddit = { fail_streak: 7, last_ok: '2026-09-19T13:05:00.000Z' }; // a stream no longer in STREAMS
  const good = await fetchStage.run(ctx(stageHttp(serve(false))));
  assert.equal(state.health.reddit, undefined, 'a removed stream keeps no health record');
  assert.equal(good.health[0].ok, true);
  assert.deepEqual(good.items.map((i) => i.title).sort(), [
    'Claude fable 5 1',
    'Fable safety',
    "We've launched Claude Fable 5.1 (claude-fable-5-1).",
  ]);
  assert.equal(good.health[0].requests.length, 12, 'requests are tagged with their source');
  assert.deepEqual([state.health.labwatch.fail_streak, state.health.labwatch.last_ok], [0, now.toISOString()]);
});
