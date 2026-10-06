import { test } from 'node:test';
import assert from 'node:assert/strict';
import labwatch, {
  headingDate,
  mdText,
  modelIdsIn,
  parseDeepseekDates,
  parseMdDateBullets,
  parseMdEntries,
  parseZaiUpdates,
} from '../../engine/sources/labwatch.mjs';
import { LAB_WATCH, STREAMS } from '../../engine/config.mjs';
import { loadState, openSeen } from '../../engine/lib/state.mjs';
import { fixture, runAdapter } from '../helpers.mjs';

const f = (name) => fixture('labwatch', name);

test('md-entries: OpenAI changelog entries take their year from the month heading; tag lines are not titles', () => {
  const es = parseMdEntries(f('openai_changelog.md'), 3);
  assert.equal(es.length, 4);
  assert.equal(es[0].date, '2026-09-22T00:00:00.000Z');
  assert.equal(es[0].title, 'Released GPT-6 Sol (gpt-6-sol) and GPT-6 Luna (gpt-6-luna).');
  assert.deepEqual(es[0].modelIds, ['gpt-6-sol', 'gpt-6-luna']);
  assert.equal(es[1].title, 'You can now set expiration dates when creating project API keys.');
  assert.notEqual(es[1].key, es[2].key, 'two entries on the same date are distinct');
  assert.equal(es[3].date, '2026-08-28T00:00:00.000Z');
  assert.deepEqual(es[3].modelIds, ['gpt-5.6-terra-2026-08-28', 'gpt-5.6-terra'], 'dated snapshots are still models');
});

test('md-entries: xAI entries under month-only headings get no date, but their month', () => {
  const es = parseMdEntries(f('xai_release_notes.md'), 3, new Date('2026-09-25T00:00:00Z'));
  assert.deepEqual(
    es.map((e) => e.title.split(':')[0]),
    ['Grok 4.7', 'Grok Voice Transcribe 2.0', 'Grok 4.6'],
  );
  assert.equal(es[0].date, null);
  assert.equal(es[0].month, '2026-09-01T00:00:00.000Z');
  assert.equal(es[2].month, '2026-08-01T00:00:00.000Z');
  assert.deepEqual(es[0].modelIds, ['grok-4.7']);
});

test('md-date-bullets: one entry per top-level bullet; continuation lines stay with their bullet', () => {
  const claude = parseMdDateBullets(f('claude_release_notes.md'), 3);
  assert.equal(claude.length, 4);
  const opus = claude.find((e) => e.modelIds.includes('claude-opus-5-5'));
  assert.equal(opus.date, '2026-09-22T00:00:00.000Z');
  assert.match(opus.text, /available on all platforms/);
  assert.match(claude[0].title, /stop_details\.category/, 'underscores inside words survive');
  assert.deepEqual(
    claude.find((e) => /Cache diagnostics/.test(e.title)).modelIds,
    [],
    'a dated beta header is not a model',
  );
  const gemini = parseMdDateBullets(f('gemini_changelog.md'), 2);
  assert.equal(gemini.length, 2, 'nested bullets belong to their parent');
  assert.ok(gemini[0].modelIds.includes('gemini-3.8-flash-tts'));
  assert.deepEqual(gemini[1].modelIds, [], 'antigravity-preview-09-2026 is a dated preview flag');
});

test('zai-updates and deepseek-dates', () => {
  const z = parseZaiUpdates(f('zai_release_notes.md'));
  assert.deepEqual(
    z.map((e) => e.modelIds[0]),
    ['glm-5.3-flash', 'glm-5.3'],
  );
  assert.equal(z[0].date, '2026-08-26T00:00:00.000Z');
  assert.match(z[0].title, /^GLM-5.3-Flash: Native visual/);
  const d = parseDeepseekDates(f('deepseek_updates.html'), 'https://api-docs.deepseek.com/updates');
  assert.equal(d.length, 2);
  assert.equal(d[0].title, 'DeepSeek-V4.1-Flash Release');
  assert.equal(d[0].date, '2026-09-10T00:00:00.000Z');
  assert.equal(d[0].url, 'https://api-docs.deepseek.com/updates#deepseek-v41-flash-release');
  assert.ok(d[0].modelIds.includes('deepseek-v4.1-flash'));
});

test('deepseek-dates: a changed page layout parses to nothing, so the feed reports empty_parse', async () => {
  const changed = f('deepseek_updates.html').replace(/<(\/?)h3/g, '<$1div');
  assert.deepEqual(parseDeepseekDates(changed, 'https://api-docs.deepseek.com/updates'), []);
  const conf = { ...STREAMS.labwatch, feeds: LAB_WATCH.filter((x) => x.id === 'deepseek_updates') };
  const out = await runAdapter(labwatch, {
    stream: 'labwatch',
    now: NOW,
    conf,
    bodies: { lab_deepseek_updates: changed },
  });
  assert.equal(out.subfeeds[0].error, 'empty_parse');
  assert.equal(out.parsed, 0);
});

test('helpers', () => {
  assert.equal(headingDate('September 24, 2026'), '2026-09-24T00:00:00.000Z');
  assert.equal(headingDate('Sep 2', '2026'), '2026-09-02T00:00:00.000Z');
  assert.equal(headingDate('Grok 4.7'), null);
  assert.equal(mdText('**Bold** [link](https://x.y) `code_id` snake_case'), 'Bold link code_id snake_case');
  assert.equal(
    mdText('### safety\\_identifier request field, a \\*literal\\* star'),
    '### safety_identifier request field, a *literal* star',
    'escaped marks are kept, without the backslash',
  );
  assert.deepEqual(modelIdsIn('use `claude-opus-5-5` and `mcp-client-2026-09-15`; Model: gpt-6-sol'), [
    'claude-opus-5-5',
    'gpt-6-sol',
  ]);
});

const NOW = '2026-09-25T18:34:00Z'; // bootstrap cut 2026-09-23T18:34Z
const bodies = () => ({
  lab_openai_changelog: f('openai_changelog.md'),
  lab_claude_release_notes: f('claude_release_notes.md'),
  lab_gemini_changelog: f('gemini_changelog.md'),
  lab_xai_release_notes: f('xai_release_notes.md'),
  lab_zai_release_notes: f('zai_release_notes.md'),
  lab_deepseek_updates: f('deepseek_updates.html'),
  lab_deepmind_rss: f('deepmind_rss.xml'),
  lab_anthropic_sitemap: f('anthropic_sitemap.xml'),
  // lab_openai_news_rss and lab_google_research_rss are missing: those subfeeds fail
});

test('adapter, bootstrap: only recently dated entries are emitted; missing feeds fail per subfeed', async () => {
  const state = loadState(null);
  const out = await runAdapter(labwatch, { stream: 'labwatch', now: NOW, state, bodies: bodies() });
  const ids = out.items.map((i) => `${i.extra.feed}: ${i.title.split(' ').slice(0, 3).join(' ')}`);
  assert.deepEqual(ids.sort(), [
    // no sitemap pages: a recent lastmod can be an edit of an old page
    'claude_release_notes: The Compliance API',
    "claude_release_notes: We're resuming billing",
    'deepmind_rss: Introducing Gemini 3.8',
  ]);
  const sf = Object.fromEntries(out.subfeeds.map((s) => [s.id, s]));
  assert.equal(sf.openai_news_rss.ok, false);
  assert.equal(sf.openai_news_rss.error, 'replay_miss');
  assert.equal(sf.claude_release_notes.newest_entry_at, '2026-09-24T00:00:00.000Z');
  assert.equal(sf.xai_release_notes.newest_entry_at, '2026-09-01T00:00:00.000Z');
  assert.ok(!out.items.some((i) => /careers/.test(i.url)), 'skipped sitemap paths');
  assert.ok(
    openSeen(state, 'lab:anthropic_sitemap').has('https://www.anthropic.com/claude-opus-5-5'),
    'undated pages are recorded on bootstrap',
  );
});

test('adapter, later run: a new undated sitemap page and a new changelog bullet are emitted; changelog entries share their page', async () => {
  const state = loadState(null);
  await runAdapter(labwatch, { stream: 'labwatch', now: NOW, state, bodies: bodies() }); // bootstrap
  const b = bodies();
  b.lab_anthropic_sitemap = b.lab_anthropic_sitemap.replace(
    '</urlset>',
    '<url><loc>https://www.anthropic.com/claude-fable-5-1</loc></url></urlset>',
  );
  b.lab_claude_release_notes = b.lab_claude_release_notes.replace(
    '### September 24, 2026\n',
    "### September 25, 2026\n\n* We've launched Claude Fable 5.1 (`claude-fable-5-1`).\n\n### September 24, 2026\n",
  );
  const out = await runAdapter(labwatch, { stream: 'labwatch', now: '2026-09-26T13:05:00Z', state, bodies: b });
  assert.deepEqual(out.items.map((i) => i.id.split(':')[1]).sort(), ['anthropic_sitemap', 'claude_release_notes']);
  const cl = out.items.find((i) => i.extra.feed === 'claude_release_notes');
  assert.deepEqual(cl.model_ids, ['claude-fable-5-1']);
  assert.equal(cl.official_kind, 'changelog');
  assert.equal(cl.extra.shared_page, true);
  assert.equal(cl.url, 'https://platform.claude.com/docs/en/release-notes/overview');
  const page = out.items.find((i) => i.extra.feed === 'anthropic_sitemap');
  assert.equal(page.url, 'https://www.anthropic.com/claude-fable-5-1');
  assert.equal(page.official_kind, 'lab_post');
  assert.equal(page.extra.shared_page, false);
});

test('adapter: more new entries than the per-feed cap are held for the next run, not lost', async () => {
  const conf = { ...STREAMS.labwatch, feeds: LAB_WATCH.filter((x) => x.id === 'deepmind_rss'), maxNewPerFeed: 1 };
  const state = loadState(null);
  openSeen(state, 'lab:deepmind_rss').add('placeholder'); // not a bootstrap
  const first = await runAdapter(labwatch, {
    stream: 'labwatch',
    now: NOW,
    state,
    conf,
    bodies: { lab_deepmind_rss: f('deepmind_rss.xml') },
  });
  assert.equal(first.items.length, 1);
  assert.equal(first.items[0].title, 'Introducing Gemini 3.8 Live with Live Avatar', 'newest first');
  assert.match(first.notes.join(' '), /1 held for the next run/);
  assert.match(first.notes.join(' '), /1 old entries changed text/, 'the 9/01 post is too old to be new');
  const second = await runAdapter(labwatch, {
    stream: 'labwatch',
    now: NOW,
    state,
    conf,
    bodies: { lab_deepmind_rss: f('deepmind_rss.xml') },
  });
  assert.deepEqual(
    second.items.map((i) => i.title),
    ['Gemini 3.8 text-to-speech says hello'],
  );
});

test('adapter: a lab rewording old entries does not bring them back as new (xAI, 9/28)', async () => {
  const conf = { ...STREAMS.labwatch, feeds: LAB_WATCH.filter((x) => x.id === 'xai_release_notes') };
  const state = loadState(null);
  const md = f('xai_release_notes.md');
  await runAdapter(labwatch, { stream: 'labwatch', now: NOW, state, conf, bodies: { lab_xai_release_notes: md } }); // bootstrap
  const edited = md
    .replace('`grok-4.6` is available.', '`grok-4.6` is available on the SpaceXAI API.')
    .replace(
      '## September\n',
      '## September\n\n### safety\\_identifier request field\n\nYou can now send `safety_identifier`.\n',
    );
  const out = await runAdapter(labwatch, {
    stream: 'labwatch',
    now: '2026-09-28T13:05:00Z',
    state,
    conf,
    bodies: { lab_xai_release_notes: edited },
  });
  assert.deepEqual(
    out.items.map((i) => i.title.split(':')[0]),
    ['safety_identifier request field'],
    'the August entry is only an edit',
  );
  assert.match(out.notes.join(' '), /xai_release_notes: 1 old entries changed text/);
  assert.equal(out.items[0].extra.month, '2026-09-01T00:00:00.000Z');
});
