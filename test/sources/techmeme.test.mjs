import { test } from 'node:test';
import assert from 'node:assert/strict';
import techmeme from '../../engine/sources/techmeme.mjs';
import { fixture, runAdapter } from '../helpers.mjs';

const NOW = '2026-09-25T18:34:00Z'; // window from 2026-09-24T06:34Z
const bodies = () => ({ techmeme_live: fixture('techmeme', 'techmeme_live.html'), techmeme_river: fixture('techmeme', 'techmeme_river.html') });

test('techmeme: homepage stories from Top News and More News; sponsors and Newest are skipped', async () => {
  const out = await runAdapter(techmeme, { stream: 'techmeme', now: NOW, bodies: bodies() });
  const home = out.items.filter((i) => i.extra.section !== 'River');
  assert.deepEqual(home.map((i) => i.id), ['tm:260925p10', 'tm:260925p3', 'tm:260925p2']);
  assert.ok(!out.items.some((i) => /Subquadratic/.test(i.title)), 'sponsor post skipped');
  assert.deepEqual(home.map((i) => i.extra.section), ['Top News', 'Top News', 'More News']);
  assert.deepEqual(home.map((i) => i.engagement.rank), [1, 2, undefined]);
});

test('techmeme: outlet count, forum and X links, aliases, cite and dek', async () => {
  const out = await runAdapter(techmeme, { stream: 'techmeme', now: NOW, bodies: bodies() });
  const s = out.items.find((i) => i.id === 'tm:260925p10');
  assert.equal(s.url, 'https://www.cnbc.com/2026/09/25/pentagon-anthropic-ai-risk-appeals-court.html');
  assert.equal(s.engagement.outlets, 4, 'cnbc + reuters + wsj + nytimes (two Reuters links count once)');
  assert.equal(s.engagement.forums, 1);
  assert.equal(s.extra.cite, 'Ashley Capoot / CNBC');
  assert.equal(s.snippet, 'The court ruled Friday that the Pentagon may exclude Anthropic.');
  assert.ok(s.aliases.includes('https://news.ycombinator.com/item?id=49845977'), 'forum thread is an alias (it will key the HN item)');
  assert.ok(s.aliases.includes('https://www.wsj.com/us-news/law/appeals-court-anthropic-9d08c3af'));
  assert.equal(s.extra.socials.Bluesky, 1);
  assert.equal(s.published_at, '2026-09-25T13:10:00.000Z', '9:10 AM EDT from the river');
});

test('techmeme: a story opening with two anchors keeps both ids, and related headlines become aliases', async () => {
  const out = await runAdapter(techmeme, { stream: 'techmeme', now: NOW, bodies: bodies() });
  const s = out.items.find((i) => i.id === 'tm:260925p3');
  assert.deepEqual(s.extra.pmls, ['260925p3', '260924p47']);
  assert.equal(s.engagement.x_posts, 2);
  assert.ok(s.aliases.includes('https://thehill.com/homenews/administration/6109283-xi-china-us-ai/'));
  assert.ok(s.aliases.includes('https://x.com/someone/status/2103000000000000001'));
  assert.equal(s.engagement.outlets, 4, 'semafor + politico + thehill + ft');
});

test('techmeme: river rows off the homepage become items with Eastern times converted to UTC; old rows are dropped', async () => {
  const out = await runAdapter(techmeme, { stream: 'techmeme', now: NOW, bodies: bodies() });
  const river = out.items.filter((i) => i.extra.section === 'River');
  assert.deepEqual(river.map((i) => i.id), ['tm:260925p13', 'tm:260925p1'], 'p10 is on the homepage; p40 is outside the window');
  assert.equal(river[0].published_at, '2026-09-25T18:05:00.000Z');
  assert.equal(river[1].published_at, '2026-09-25T04:30:00.000Z', '12:30 AM is just after midnight');
  assert.equal(out.newest_entry_at, '2026-09-25T18:05:00.000Z');
});

test('techmeme: a changed homepage layout parses to 0 (flagged as empty_parse) even if the river works', async () => {
  const b = bodies();
  b.techmeme_live = b.techmeme_live.replace(/CLASS="[^"]*ourh[^"]*"/g, 'CLASS="headline"');
  const out = await runAdapter(techmeme, { stream: 'techmeme', now: NOW, bodies: b });
  assert.equal(out.parsed, 0);
  assert.equal(out.subfeeds.find((s) => s.id === 'homepage').error, 'empty_parse');
});

test('techmeme: the river failing leaves homepage stories and a failed subfeed', async () => {
  const b = bodies();
  b.techmeme_river = { status: 403, body: '' };
  const out = await runAdapter(techmeme, { stream: 'techmeme', now: NOW, bodies: b });
  assert.equal(out.items.length, 3);
  assert.equal(out.subfeeds.find((s) => s.id === 'river').error, 'HTTP 403');
});
