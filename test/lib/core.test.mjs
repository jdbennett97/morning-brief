import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHttp } from '../../engine/lib/http.mjs';
import { parseFeed, parseSitemap } from '../../engine/lib/feed.mjs';
import { makeItem } from '../../engine/lib/item.mjs';
import { loadState, openSeen, saveState } from '../../engine/lib/state.mjs';
import { decodeEntities, stripHtml, truncate } from '../../engine/lib/text.mjs';
import { editionDate, isWeekend, windowStart } from '../../engine/lib/time.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mb-'));

test('http pacing: requests queued for a paced host leave a gap apart, not in pairs', async () => {
  const real = globalThis.fetch;
  const starts = [];
  globalThis.fetch = async () => {
    starts.push(Date.now());
    return new Response('{}', { status: 200 });
  };
  try {
    const http = createHttp({ mode: 'live', dir: tmp(), userAgent: 't', perHost: 2, pacedHosts: { 'p.test': 150 } });
    await Promise.all(['a', 'b', 'c', 'd'].map((x) => http.get(`https://p.test/${x}`, { label: x })));
    const gaps = starts.slice(1).map((t, i) => t - starts[i]);
    assert.ok(
      gaps.every((g) => g >= 100), // 150 ms slots; timers can fire late, so allow some jitter (the bug gave 3 ms)
      `gaps ${gaps.join(', ')} ms`,
    );
  } finally {
    globalThis.fetch = real;
  }
});

test('http replay reads probe recordings and statuses from summary.json', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'hn_algolia.gz'), zlib.gzipSync('{"hits":[]}'));
  fs.writeFileSync(path.join(dir, 'blocked.gz'), zlib.gzipSync('Cloudflare'));
  fs.writeFileSync(
    path.join(dir, 'summary.json'),
    JSON.stringify({ at: '2026-09-25T18:26:58Z', rows: [{ name: 'blocked', status: 403 }] }),
  );
  const http = createHttp({ mode: 'replay', dir, userAgent: 't' });
  const hn = await http.get('https://hn.algolia.com/x', { label: 'hn_algolia', as: 'json' });
  assert.equal(hn.ok, true);
  assert.deepEqual(hn.json, { hits: [] });
  const blocked = await http.get('https://t/x', { label: 'blocked' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 403);
  const miss = await http.get('https://t/y', { label: 'hf_readme_x', optional: true });
  assert.equal(miss.error, 'replay_miss');
  await assert.rejects(() => http.get('https://t/z', { label: 'hn_algolia' }), /duplicate http label/);
  assert.equal(http.log.length, 3);
});

test('http replay reports bad JSON instead of throwing', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'x.gz'), zlib.gzipSync('<html>not json'));
  const r = await createHttp({ mode: 'replay', dir, userAgent: 't' }).get('https://t/x', { label: 'x', as: 'json' });
  assert.equal(r.ok, false);
  assert.match(r.error, /^bad_json/);
});

test('parseFeed handles RSS 2.0 and Atom', () => {
  const rss = parseFeed(`<?xml version="1.0"?><rss><channel><item><title>A &amp; B</title><link>https://a.com/1</link>
    <guid>g1</guid><pubDate>Thu, 24 Sep 2026 16:20:39 GMT</pubDate><description><![CDATA[<p>Hi</p>]]></description>
    <category>AI</category></item></channel></rss>`);
  assert.equal(rss.length, 1);
  assert.equal(rss[0].title, 'A & B');
  assert.equal(rss[0].id, 'g1');
  assert.equal(rss[0].summary, '<p>Hi</p>');
  assert.deepEqual(rss[0].categories, ['AI']);
  const atom = parseFeed(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>t3_abc</id><title>Post</title>
    <link rel="alternate" href="https://www.reddit.com/r/x/comments/abc/post/"/><updated>2026-09-25T10:00:00Z</updated>
    <content type="html">&lt;a href="https://ext.com"&gt;[link]&lt;/a&gt;</content></entry></feed>`);
  assert.equal(atom[0].link, 'https://www.reddit.com/r/x/comments/abc/post/');
  assert.match(atom[0].content, /https:\/\/ext\.com/);
  assert.throws(() => parseFeed('<html></html>'), /not an RSS or Atom/);
});

test('parseSitemap handles urlsets and indexes', () => {
  const s = parseSitemap(
    '<urlset><url><loc>https://a.com/x</loc><lastmod>2026-09-24</lastmod></url><url><loc>https://a.com/y</loc></url></urlset>',
  );
  assert.deepEqual(s, [
    { loc: 'https://a.com/x', lastmod: '2026-09-24' },
    { loc: 'https://a.com/y', lastmod: null },
  ]);
  assert.equal(
    parseSitemap('<sitemapindex><sitemap><loc>https://a.com/s1.xml</loc></sitemap></sitemapindex>')[0].index,
    true,
  );
});

test('edition dates are Pacific, so a run at 00:30 UTC belongs to the previous day', () => {
  assert.equal(editionDate(new Date('2026-09-25T00:30:00Z')), '2026-09-24');
  assert.equal(editionDate(new Date('2026-09-25T13:05:00Z')), '2026-09-25');
  assert.equal(isWeekend(new Date('2026-09-27T13:05:00Z')), true); // Sunday
  assert.equal(isWeekend(new Date('2026-09-28T13:05:00Z')), false);
});

test('window is at least 36 h, extends to cover a missed day, and caps at 72 h', () => {
  const now = new Date('2026-09-25T13:05:00Z');
  const hours = (d) => (now - d) / 3600e3;
  assert.equal(hours(windowStart(now, null)), 36);
  assert.equal(hours(windowStart(now, '2026-09-24T13:05:00Z')), 36); // 24 + 2 < 36
  assert.equal(hours(windowStart(now, '2026-09-23T13:05:00Z')), 50); // 48 + 2
  assert.equal(hours(windowStart(now, '2026-09-20T13:05:00Z')), 72); // capped
});

test('text helpers', () => {
  assert.equal(decodeEntities('It&#8217;s &amp; &#x2014; &nbsp;x'), 'It’s & —  x'.replace(' ', ' '));
  assert.equal(stripHtml('<p>Hello <b>world</b><script>x()</script></p>'), 'Hello world');
  // real Techmeme headlines (9/25-9/26); names are case-sensitive
  assert.equal(
    decodeEntities(
      'a 2025 &euro;120M fine; Niklas &Ouml;stberg; &pound;8B-&pound;10B; El Pa&iacute;s; &frac12; &rarr; &eacute;&Eacute;',
    ),
    'a 2025 €120M fine; Niklas Östberg; £8B-£10B; El País; ½ → éÉ',
  );
  assert.equal(decodeEntities('&AMP; &bogus;'), '& &bogus;');
  assert.equal(truncate('one two three four', 9), 'one two…');
  assert.equal(truncate('short', 9), 'short');
});

test('makeItem validates required fields and normalizes values', () => {
  const it = makeItem({
    id: 'hn:1',
    source: 'hn',
    family: 'community',
    title: '  A  &amp;  B ',
    url: 'https://www.example.com/x',
    published_at: 1790000000,
  });
  assert.equal(it.title, 'A & B');
  assert.equal(it.domain, 'example.com');
  assert.equal(it.published_at, new Date(1790000000 * 1000).toISOString());
  assert.deepEqual(it.keys, []);
  assert.throws(
    () => makeItem({ id: 'x', source: 's', family: 'nope', title: 't', url: 'https://a.com' }),
    /unknown family/,
  );
  assert.throws(
    () => makeItem({ id: 'x', source: 's', family: 'official', title: 't', url: 'ftp://a.com' }),
    /not http/,
  );
  assert.throws(() => makeItem({ source: 's', family: 'official', title: 't', url: 'https://a.com' }), /missing id/);
});

test('seen-sets bootstrap on first use and round-trip through saveState', () => {
  const dir = tmp();
  const s1 = loadState(dir);
  const seen = openSeen(s1, 'openrouter');
  assert.equal(seen.bootstrap, true);
  seen.add('b');
  seen.add('a');
  saveState(s1);
  const s2 = loadState(dir);
  const again = openSeen(s2, 'openrouter');
  assert.equal(again.bootstrap, false);
  assert.equal(again.has('a'), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'seen.json'), 'utf8')).openrouter, ['a', 'b']);
});
