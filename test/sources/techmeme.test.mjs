import { test } from 'node:test';
import assert from 'node:assert/strict';
import techmeme from '../../engine/sources/techmeme.mjs';
import { fixture, runAdapter } from '../helpers.mjs';

const NOW = '2026-09-25T18:34:00Z'; // window from 2026-09-24T06:34Z
const bodies = () => ({
  techmeme_live: fixture('techmeme', 'techmeme_live.html'),
  techmeme_river: fixture('techmeme', 'techmeme_river.html'),
});

test('techmeme: homepage stories from Top News and More News; sponsors and Newest are skipped', async () => {
  const out = await runAdapter(techmeme, { stream: 'techmeme', now: NOW, bodies: bodies() });
  const home = out.items.filter((i) => i.extra.section !== 'River');
  assert.deepEqual(
    home.map((i) => i.id),
    ['tm:260925p10', 'tm:260925p3', 'tm:260924p47', 'tm:260924p50', 'tm:260925p2'],
  );
  assert.ok(!out.items.some((i) => /Subquadratic/.test(i.title)), 'sponsor post skipped');
  assert.deepEqual(
    home.map((i) => i.extra.section),
    ['Top News', 'Top News', 'Top News', 'Top News', 'More News'],
  );
  assert.deepEqual(
    home.map((i) => i.engagement.rank),
    [1, 2, 2, 2, undefined],
    'rank is the cluster position',
  );
});

test('techmeme: outlet count, forum and X links, aliases, cite and dek', async () => {
  const out = await runAdapter(techmeme, { stream: 'techmeme', now: NOW, bodies: bodies() });
  const s = out.items.find((i) => i.id === 'tm:260925p10');
  assert.equal(s.url, 'https://www.cnbc.com/2026/09/25/pentagon-anthropic-ai-risk-appeals-court.html');
  assert.equal(s.engagement.outlets, 4, 'the number of "More:" links');
  assert.equal(s.engagement.forums, 1);
  assert.equal(s.extra.cite, 'Ashley Capoot / CNBC');
  assert.equal(s.snippet, 'The court ruled Friday that the Pentagon may exclude Anthropic.');
  assert.ok(
    s.aliases.includes('https://news.ycombinator.com/item?id=49845977'),
    'forum thread is an alias (it will key the HN item)',
  );
  assert.ok(s.aliases.includes('https://www.wsj.com/us-news/law/appeals-court-anthropic-9d08c3af'));
  assert.equal(s.extra.socials.Bluesky, 1);
  assert.equal(s.published_at, '2026-09-25T13:10:00.000Z', '9:10 AM EDT from the river');
});

test('techmeme: each item in a cluster is its own story with its own links, even when the anchors are out of place', async () => {
  const out = await runAdapter(techmeme, { stream: 'techmeme', now: NOW, bodies: bodies() });
  const [lead, hill, nikkei] = ['tm:260925p3', 'tm:260924p47', 'tm:260924p50'].map((id) =>
    out.items.find((i) => i.id === id),
  );
  assert.equal(lead.url, 'https://www.semafor.com/article/09/25/2026/white-house-ai-safety');
  assert.equal(lead.engagement.outlets, 1);
  assert.equal(lead.engagement.x_posts, 2);
  assert.ok(lead.aliases.includes('https://x.com/someone/status/2103000000000000001'));
  assert.ok(!lead.aliases.some((u) => /thehill|ft\.com/.test(u)), "a related item's links are not the lead's");
  assert.equal(lead.extra.lead, null);
  assert.match(hill.title, /^At a White House summit/);
  assert.equal(hill.engagement.outlets, 3, 'an ourh-classed link inside "More:" is still a More link');
  assert.equal(hill.extra.lead, '260925p3');
  assert.equal(
    nikkei.title,
    'Xi says the US and China should keep AI under human control',
    'not the headline after the misplaced anchor',
  );
  assert.equal(nikkei.published_at, '2026-09-25T03:00:00.000Z', 'its own river time (11 PM EDT)');
  assert.equal(out.items.filter((i) => i.id === 'tm:260924p50').length, 1, 'not repeated as a river item');
});

test('techmeme: river rows off the homepage become items with Eastern times converted to UTC; old rows are dropped', async () => {
  const out = await runAdapter(techmeme, { stream: 'techmeme', now: NOW, bodies: bodies() });
  const river = out.items.filter((i) => i.extra.section === 'River');
  assert.deepEqual(
    river.map((i) => i.id),
    ['tm:260925p13', 'tm:260925p1'],
    'p10 is on the homepage; p40 is outside the window',
  );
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
  assert.equal(out.items.length, 5);
  assert.equal(out.subfeeds.find((s) => s.id === 'river').error, 'HTTP 403');
});
