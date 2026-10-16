import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeItem } from '../../engine/lib/item.mjs';
import { matchMemory, memoryIndex, rememberShown } from '../../engine/lib/memory.mjs';
import { assembleStory } from '../../engine/stages/assemble.mjs';
import { normalize } from '../../engine/stages/normalize.mjs';
import { placeStory } from '../../engine/stages/select.mjs';

const rec = (f) => ({
  headline: 'H',
  keys: [],
  member_urls: [],
  shown: [{ date: '2026-09-22', tier: 'big', headline: 'H', facts: 'Facts.' }],
  ...f,
});

test('matchMemory: a url key links; new URLs make a follow-up candidate, none a rehash', () => {
  const memory = {
    s1: rec({
      keys: ['url:https://anthropic.com/claude-fable-5-1'],
      member_urls: ['https://anthropic.com/claude-fable-5-1'],
    }),
  };
  const same = matchMemory(
    { keys: ['url:https://anthropic.com/claude-fable-5-1'], member_urls: ['https://anthropic.com/claude-fable-5-1'] },
    memory,
    '2026-09-23',
  );
  assert.deepEqual([same.status, same.matched_story_id, same.how], ['rehash', 's1', 'key']);
  const more = matchMemory(
    {
      keys: ['url:https://anthropic.com/claude-fable-5-1'],
      member_urls: ['https://anthropic.com/claude-fable-5-1', 'https://theverge.com/review'],
    },
    memory,
    '2026-09-23',
  );
  assert.deepEqual(
    [more.status, more.new_since_shown, more.shown_facts],
    ['followup_candidate', ['https://theverge.com/review'], 'Facts.'],
  );
});

test("matchMemory: one model: or gh: key never links alone; two shared keys do; continues links otherwise; today's own records never match", () => {
  const memory = { s1: rec({ keys: ['model:mimo-v3', 'gh:xiaomi/mimo'], member_urls: ['https://a.com/x'] }) };
  assert.equal(
    matchMemory({ keys: ['model:mimo-v3'], member_urls: ['https://b.com'] }, memory, '2026-09-23').status,
    'new',
  );
  assert.equal(
    matchMemory({ keys: ['model:mimo-v3', 'gh:xiaomi/mimo'], member_urls: ['https://b.com'] }, memory, '2026-09-23')
      .how,
    'shared_keys',
  );
  const c = matchMemory({ keys: [], member_urls: ['https://b.com'], continues: 's1' }, memory, '2026-09-23');
  assert.deepEqual([c.status, c.how], ['followup_candidate', 'continues']);
  assert.equal(
    matchMemory({ keys: ['model:mimo-v3', 'gh:xiaomi/mimo'], member_urls: [] }, memory, '2026-09-22').status,
    'new',
    'a rerun of the same edition does not match itself',
  );
});

test('rememberShown merges keys and URLs, appends a shown entry, and forgets records older than 60 days', () => {
  const mem = rememberShown(
    { old: rec({ shown: [{ date: '2026-06-01' }] }), s1: rec({ keys: ['url:a'], member_urls: ['a'] }) },
    [{ story_id: 's1', headline: 'H2', keys: ['url:b'], member_urls: ['b'], tier: 'worth', facts: 'More.' }],
    '2026-09-23',
  );
  assert.ok(!mem.old);
  assert.deepEqual(mem.s1.keys, ['url:a', 'url:b']);
  assert.deepEqual(
    mem.s1.shown.map((s) => s.date),
    ['2026-09-22', '2026-09-23'],
  );
});

// ---- gate 4, code path: assemble + select with the judge's answers ---------------------------

const item = (f) =>
  makeItem({
    source: 'hn',
    family: 'community',
    first_seen_at: '2026-09-22T13:05:00Z',
    engagement: { points: 300, comments: 100 },
    ...f,
  });
function day(items, groupOverride = {}) {
  const n = normalize(items);
  const g = {
    gid: 'g1',
    unit_ids: n.units.map((u) => u.uid),
    headline: 'Anthropic releases Claude Fable 5.1',
    orgs: ['Anthropic'],
    models: ['Claude Fable 5.1'],
    continues: null,
    ...groupOverride,
  };
  return { n, g };
}
const actx = (n, memory, edition) => ({
  edition,
  memory,
  idx: memoryIndex(memory, edition),
  itemsById: new Map(n.items.map((i) => [i.id, i])),
  unitsById: new Map(n.units.map((u) => [u.uid, u])),
});
const judge = (f) => ({
  importance: 5,
  relevance: 5,
  matched_interest: 'strong: model releases',
  event_type: 'model_release',
  release_class: 'new_version',
  followup_status: 'not_followup',
  followup_kind: 'none',
  source_quality: 'primary',
  importance_reason: 'r',
  ...f,
});

test('gate 4: a story shown yesterday, with fresh coverage today but no new facts, comes back as a repeat; the same links again are a rehash', () => {
  const d1 = day([
    item({
      id: 'lab:claude:1',
      source: 'labwatch',
      family: 'official',
      official_kind: 'changelog',
      vendor: 'anthropic',
      title: "We've launched Claude Fable 5.1",
      url: 'https://platform.claude.com/docs/en/release-notes/overview',
      model_ids: ['claude-fable-5-1'],
      extra: { shared_page: true },
    }),
    item({
      id: 'hn:100',
      title: 'Claude Fable 5.1',
      url: 'https://www.anthropic.com/claude-fable-5-1',
      discussion_url: 'https://news.ycombinator.com/item?id=100',
    }),
  ]);
  const s1 = assembleStory(d1.g, actx(d1.n, {}, '2026-09-22'));
  assert.equal(placeStory(s1, judge(), []).placement, 'big');
  const memory = rememberShown(
    {},
    [
      {
        story_id: s1.story_id,
        headline: s1.headline,
        vendor: s1.vendor,
        keys: s1.keys,
        member_urls: s1.member_urls,
        tier: 'big',
        facts: 'Anthropic released Claude Fable 5.1.',
      },
    ],
    '2026-09-22',
  );

  // Day 2: a new HN thread about the same launch page, and a Techmeme story with a review.
  const d2 = day([
    item({
      id: 'hn:200',
      title: 'Claude Fable 5.1 first impressions',
      url: 'https://www.anthropic.com/claude-fable-5-1',
      discussion_url: 'https://news.ycombinator.com/item?id=200',
      first_seen_at: '2026-09-23T13:05:00Z',
    }),
    item({
      id: 'tm:260923p5',
      source: 'techmeme',
      family: 'coverage',
      title: 'Hands-on with Claude Fable 5.1',
      url: 'https://www.theverge.com/fable-review',
      aliases: ['https://www.anthropic.com/claude-fable-5-1'],
      engagement: { outlets: 12 },
    }),
  ]);
  const s2 = assembleStory(d2.g, actx(d2.n, memory, '2026-09-23'));
  assert.equal(s2.memory.status, 'followup_candidate');
  assert.equal(s2.story_id, s1.story_id, 'a matched story keeps its memory id');
  assert.ok(
    s2.memory.new_items.some((i) => i.domain === 'theverge.com'),
    'the judge sees what is new since it was shown',
  );
  const p2 = placeStory(s2, judge({ followup_status: 'repeat' }), []);
  assert.deepEqual([p2.placement, p2.below_reason], ['below', 'repeat']);

  // The same links again (e.g. yesterday's HN thread still on the list): suppressed in code.
  const d3 = day([
    item({
      id: 'hn:100',
      title: 'Claude Fable 5.1',
      url: 'https://www.anthropic.com/claude-fable-5-1',
      discussion_url: 'https://news.ycombinator.com/item?id=100',
    }),
  ]);
  assert.equal(assembleStory(d3.g, actx(d3.n, memory, '2026-09-23')).memory.status, 'rehash');
});

test('gate 4: weights released the day after an announcement come back as a substantive update, and can be Big again', () => {
  const memory = {
    s_ann: rec({
      headline: 'Xiaomi announces MiMo-V3, weights to follow',
      keys: ['url:https://mi.com/mimo-v3'],
      member_urls: ['https://mi.com/mimo-v3'],
      shown: [
        {
          date: '2026-09-22',
          tier: 'worth',
          headline: 'Xiaomi announces MiMo-V3',
          facts: 'Weights promised for tomorrow.',
        },
      ],
    }),
  };
  const d2 = day(
    [
      item({
        id: 'hf:XiaomiMiMo/MiMo-V3',
        source: 'hf_orgs',
        family: 'official',
        official_kind: 'weights',
        vendor: 'xiaomi',
        title: 'XiaomiMiMo/MiMo-V3',
        url: 'https://huggingface.co/XiaomiMiMo/MiMo-V3',
        model_ids: ['XiaomiMiMo/MiMo-V3'],
      }),
      item({
        id: 'reddit:abc',
        source: 'reddit',
        title: 'MiMo-V3 weights are out',
        url: 'https://huggingface.co/XiaomiMiMo/MiMo-V3',
        engagement: { rank: 1 },
      }),
    ],
    { headline: 'Xiaomi releases MiMo-V3 open weights', models: ['MiMo-V3'], continues: 's_ann' },
  ); // no key in common: the grouping call links it
  const s = assembleStory(d2.g, actx(d2.n, memory, '2026-09-23'));
  assert.deepEqual([s.memory.status, s.memory.how, s.story_id], ['followup_candidate', 'continues', 's_ann']);
  const p = placeStory(
    s,
    judge({
      release_class: 'major_open_weights',
      followup_status: 'substantive_update',
      followup_kind: 'new_artifact',
      importance: 5,
    }),
    [],
  );
  assert.deepEqual(
    [p.placement, p.followup],
    ['big', 'substantive_update'],
    'new weights of that same model clear the follow-up floor',
  );
});

test('remember: headline-list stories go into story memory like cards, and are listed for 3 days (strong keys only); listings past their day expire', async () => {
  const { default: rememberStage } = await import('../../engine/stages/remember.mjs');
  const s = (id, keys) => ({
    story_id: id,
    headline: `H ${id}`,
    vendor: null,
    keys,
    member_urls: [],
    official: { artifacts: [] },
  });
  const ctx = {
    edition: '2026-09-25',
    state: {
      stories: {},
      listed: { gone: { headline: 'x', keys: ['url:g'], listed_on: '2026-09-20', until: '2026-09-23' } },
    },
  };
  const out = await rememberStage.run(ctx, {
    assemble: { stories: [s('o', ['url:o', 'model:m']), s('b', ['arxiv:2609.1'])] },
    cards: {
      cards: [],
      list: [
        { story_id: 'o', headline: 'H o', summary: 'What happened.' },
        { story_id: 'b', headline: 'H b', summary: 'S.' },
      ],
    },
  });
  assert.deepEqual(Object.keys(ctx.state.listed).sort(), ['b', 'o']);
  assert.deepEqual(ctx.state.listed.o, {
    headline: 'H o',
    keys: ['url:o'],
    listed_on: '2026-09-25',
    until: '2026-09-28',
  });
  assert.equal(out.listed, 2);
  assert.deepEqual(
    ctx.state.stories.o.shown,
    [{ date: '2026-09-25', tier: 'list', headline: 'H o', facts: 'What happened.' }],
    'a list story is remembered, so tomorrow it is a rehash or a follow-up, not new',
  );
  assert.deepEqual(out.remembered, ['o', 'b']);
});

test('matchMemory: the same Hacker News thread links a story, even under new articles (10/07)', () => {
  const memory = { s1: rec({ keys: ['hnitem:49985861', 'url:https://ft.com/a'], member_urls: ['https://ft.com/a'] }) };
  const m = matchMemory(
    { keys: ['hnitem:49985861', 'url:https://nytimes.com/b'], member_urls: ['https://nytimes.com/b'] },
    memory,
    '2026-09-23',
  );
  assert.deepEqual([m.status, m.how, m.matched_story_id], ['followup_candidate', 'key', 's1']);
});

test('remember: "didn\'t make the cut" headlines go into story memory too, with the headline as the facts (10/07)', async () => {
  const { default: rememberStage } = await import('../../engine/stages/remember.mjs');
  const s = (id) => ({
    story_id: id,
    headline: `H ${id}`,
    vendor: null,
    keys: [`url:${id}`],
    member_urls: [`https://a.com/${id}`],
    official: { artifacts: [] },
  });
  const judged = (I, R) => ({ importance: I, relevance: R, event_type: 'research', matched_interest: 'strong: x' });
  const ctx = { edition: '2026-10-06', state: { stories: {}, listed: {} } };
  const out = await rememberStage.run(ctx, {
    assemble: { stories: [s('card'), s('cut'), s('low')] },
    judge: { judged: { card: judged(4, 5), cut: judged(2, 4), low: judged(1, 1) } },
    select: {
      tiers: { list: [] },
      placements: {
        card: { placement: 'worth', I: 4, R: 5 },
        cut: { placement: 'below', below_reason: 'bar', I: 2, R: 4 },
        low: { placement: 'below', below_reason: 'quality', I: 1, R: 1 },
      },
    },
    cards: { cards: [{ story_id: 'card', tier: 'worth', headline: 'H card', summary: 'S.' }], list: [] },
  });
  assert.deepEqual(out.remembered, ['card', 'cut']);
  assert.deepEqual(ctx.state.stories.cut.shown, [
    { date: '2026-10-06', tier: 'below_cut', headline: 'H cut', facts: 'H cut' },
  ]);
});
