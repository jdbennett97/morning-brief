import { test } from 'node:test';
import assert from 'node:assert/strict';
import hn from '../../engine/sources/hn.mjs';
import { fixture, runAdapter } from '../helpers.mjs';

const NOW = '2026-09-25T18:26:58Z';

test('hn: every story becomes an item with points, comments and a discussion link', async () => {
  const out = await runAdapter(hn, {
    stream: 'hn',
    now: NOW,
    bodies: { hn_algolia: fixture('hn', 'hn_algolia.json') },
  });
  assert.equal(out.parsed, 6);
  assert.equal(out.items.length, 6);
  const first = out.items[0];
  assert.equal(first.id, 'hn:49846391');
  assert.equal(first.url, 'https://github.com/Avinash-jetwani/jevmem');
  assert.equal(first.discussion_url, 'https://news.ycombinator.com/item?id=49846391');
  assert.deepEqual(first.engagement, { points: 49, comments: 36 });
  assert.equal(first.published_at, '2026-09-25T16:04:04.000Z');
  assert.equal(out.newest_entry_at, '2026-09-25T16:04:04Z');
  assert.equal(out.requests[0].label, 'hn_algolia');
  assert.match(out.requests[0].url, /points>=25/);
});

test('hn: a self post (Ask HN) links to its own thread and keeps its text as the snippet', async () => {
  const out = await runAdapter(hn, {
    stream: 'hn',
    now: NOW,
    bodies: { hn_algolia: fixture('hn', 'hn_algolia.json') },
  });
  const ask = out.items.find((i) => i.id === 'hn:49840001');
  assert.equal(ask.url, 'https://news.ycombinator.com/item?id=49840001');
  assert.equal(ask.extra.self_post, true);
  assert.equal(ask.snippet, 'We run "evals" nightly.');
});

test('hn: an HTTP failure yields no items and parsed 0 (health flags it)', async () => {
  const out = await runAdapter(hn, { stream: 'hn', now: NOW, bodies: { hn_algolia: { status: 503, body: '' } } });
  assert.equal(out.parsed, 0);
  assert.equal(out.items.length, 0);
});
