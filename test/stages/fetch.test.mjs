import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessHealth } from '../../engine/stages/fetch.mjs';

const NOW = new Date('2026-09-28T13:05:00Z');
const h = (f) => ({ source: 's', ok: false, error: null, parsed: 10, emitted: 10, notes: [], requests: [{ label: 'a', error: null }], newest_entry_at: '2026-09-28T10:00:00Z', ...f });
const conf = (f) => ({ expected: { min: 5, max: 100 }, ...f });

test('a 200 that parses to nothing is a failure (markup changed), not a quiet day', () => {
  const health = h({ parsed: 0, emitted: 0 });
  const notices = assessHealth(health, conf(), NOW, false);
  assert.equal(health.ok, false);
  assert.equal(health.error, 'empty_parse');
  assert.deepEqual(notices.map((n) => n.code), ['source_failed']);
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
  const all = h({ parsed: 0, requests: [{ label: 'a', error: 'HTTP 403' }, { label: 'b', error: 'HTTP 403' }, { label: 'r', error: 'replay_miss', optional: true }] });
  assessHealth(all, conf(), NOW, false);
  assert.equal(all.error, 'all requests failed (HTTP 403)');
  const some = h({ parsed: 50, requests: [{ label: 'a', error: null }, { label: 'b', error: 'timeout' }, { label: 'r', error: 'replay_miss', optional: true }] });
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
      { id: 'zai_release_notes', newest_entry_at: '2026-06-01T00:00:00Z', maxStalenessDays: 60, error: null },
      { id: 'openai_news_rss', newest_entry_at: '2026-09-28T07:00:00Z', maxStalenessDays: 7, error: null },
      { id: 'deepmind_rss', newest_entry_at: null, maxStalenessDays: 21, error: 'HTTP 503' },
    ],
  });
  const notices = assessHealth(health, conf(), NOW, false);
  assert.deepEqual(notices.map((n) => `${n.code} ${n.text.split(':')[0]}`), ['stale labwatch/zai_release_notes', 'subfeed_failed labwatch/deepmind_rss']);
  assert.equal(health.subfeeds[1].stale, false);
});

test('more entries than expected is a note, not a failure', () => {
  const health = h({ parsed: 500 });
  assessHealth(health, conf(), NOW, false);
  assert.equal(health.ok, true);
  assert.deepEqual(health.notes, ['above expected (500 > 100)']);
});
