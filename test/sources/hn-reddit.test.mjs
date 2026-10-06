import { test } from 'node:test';
import assert from 'node:assert/strict';
import hn from '../../engine/sources/hn.mjs';
import reddit from '../../engine/sources/reddit.mjs';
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

test('reddit: rank order, outside links vs self and gallery posts', async () => {
  const out = await runAdapter(reddit, {
    stream: 'reddit',
    now: NOW,
    bodies: { reddit_localllama: fixture('reddit', 'reddit_localllama.xml') },
  });
  assert.equal(out.parsed, 5);
  assert.deepEqual(
    out.items.map((i) => i.engagement.rank),
    [1, 2, 3, 4, 5],
  );
  const self = out.items[0];
  assert.equal(self.id, 'reddit:1wpdho8');
  assert.equal(self.url, 'https://www.reddit.com/r/LocalLLaMA/comments/1wpdho8/qwen_38_27b_be_like/');
  assert.equal(self.extra.link_post, false);
  const linked = out.items.find((i) => i.id === 'reddit:1wpbeb7');
  assert.equal(linked.url, 'https://mouse.dev/blog/muse-runtime-export/');
  assert.equal(
    linked.discussion_url,
    'https://www.reddit.com/r/LocalLLaMA/comments/1wpbeb7/meta_muse_appears_to_be_excited_to_give_away_its/',
  );
  assert.equal(linked.extra.link_post, true);
  const gallery = out.items.find((i) => i.id === 'reddit:1wpkz0o');
  assert.equal(gallery.url, gallery.discussion_url, 'a gallery link is not an outside article');
  assert.ok(!/submitted by/i.test(self.snippet ?? ''), 'footer is stripped from the snippet');
  assert.equal(out.requests[0].label, 'reddit_localllama');
});

test('reddit: a feed with no entries is parsed 0 (empty_parse), not an error', async () => {
  const empty = '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>x</title></feed>';
  const out = await runAdapter(reddit, { stream: 'reddit', now: NOW, bodies: { reddit_localllama: empty } });
  assert.equal(out.parsed, 0);
  assert.equal(out.items.length, 0);
});
