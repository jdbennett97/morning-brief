import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OUTLETS } from '../../engine/config.mjs';
import { makeItem } from '../../engine/lib/item.mjs';
import { memoryIndex } from '../../engine/lib/memory.mjs';
import { titleIndex } from '../../engine/lib/models.mjs';
import { assembleStory, itemDate, kindOf } from '../../engine/stages/assemble.mjs';
import { normalize } from '../../engine/stages/normalize.mjs';

let seq = 0;
const item = (f) =>
  makeItem({
    id: `x:${++seq}`,
    source: 'hn',
    family: 'community',
    first_seen_at: '2026-09-25T13:05:00Z',
    title: 'T',
    url: `https://site${seq}.com/p`,
    engagement: { points: 30, comments: 5 },
    ...f,
  });
const ctxOf = (n, extra = {}) => ({
  edition: '2026-09-25',
  memory: {},
  idx: memoryIndex({}, '2026-09-25'),
  itemsById: new Map(n.items.map((i) => [i.id, i])),
  unitsById: new Map(n.units.map((u) => [u.uid, u])),
  ...extra,
});
const storyOf = (items, g = {}, extra = {}) => {
  const n = normalize(items);
  return assembleStory(
    { gid: 'g1', unit_ids: n.units.map((u) => u.uid), headline: 'H', orgs: [], models: [], continues: null, ...g },
    ctxOf(n, extra),
  );
};

test('itemDate: an X post is dated by its status id, anything else by its own date', () => {
  const at = new Date('2026-09-23T17:46:00.000Z').getTime();
  const id = ((BigInt(at) - 1288834974657n) << 22n).toString();
  assert.equal(itemDate({ url: `https://x.com/bfl_ai/status/${id}` }), '2026-09-23T17:46:00.000Z');
  assert.equal(
    itemDate({ url: 'https://example.com/a', published_at: '2026-09-24T00:00:00.000Z' }),
    '2026-09-24T00:00:00.000Z',
  );
});

test("kindOf: HF papers are papers, and a repo on huggingface.co or github.com is not a vendor's own site", () => {
  assert.equal(
    kindOf({ family: 'research', domain: 'huggingface.co', url: 'https://huggingface.co/papers/2609.1' }),
    'paper',
  );
  assert.equal(
    kindOf({
      family: 'community',
      domain: 'huggingface.co',
      url: 'https://huggingface.co/FreedomIntelligence/HuatuoGPT-3-27B',
    }),
    'news',
  );
  assert.equal(kindOf({ family: 'community', domain: 'openai.com', url: 'https://openai.com/index/x' }), 'primary');
});

test("a community post the grouping call merged in never becomes the story's primary link", () => {
  const s = storyOf(
    [
      item({
        title: 'Opus X is good at explainer videos',
        url: 'https://launchvideo.io',
        engagement: { points: 378, comments: 50 },
      }),
      item({
        source: 'ainews',
        family: 'social',
        title: 'Anthropic releases Opus X',
        url: 'https://x.com/AnthropicAI/status/1838000000000000000',
        engagement: { prominence: 'featured' },
      }),
    ],
    { headline: 'Anthropic releases Opus X' },
  );
  assert.equal(s.primary.url, 'https://x.com/AnthropicAI/status/1838000000000000000');
  assert.equal(s.members[0].source, 'ainews', 'and the judge sees the launch first');
});

test('a story with no identity keys gets an id from its item ids; a shared changelog page is not a member URL', () => {
  const changelog = (id, title) =>
    item({
      id,
      source: 'labwatch',
      family: 'official',
      official_kind: 'changelog',
      vendor: 'anthropic',
      title,
      url: 'https://platform.claude.com/docs/en/release-notes/overview',
      extra: { shared_page: true },
    });
  const a = storyOf([changelog('lab:claude:a', 'Compliance API')]);
  const b = storyOf([changelog('lab:claude:b', 'Billing for refusals')]);
  assert.deepEqual(a.keys, []);
  assert.notEqual(a.story_id, b.story_id);
  assert.notEqual(a.story_id, 's_20260925_da39a3', 'not the hash of nothing');
  assert.deepEqual(a.member_urls, []);
});

test("the story's vendor is its majority artifact vendor; only that vendor counts as a top lab and as confirmation", () => {
  const s = storyOf(
    [
      item({
        source: 'hf_orgs',
        family: 'official',
        official_kind: 'weights',
        vendor: 'nvidia',
        title: 'nvidia/Nemo-X',
        url: 'https://huggingface.co/nvidia/Nemo-X',
        model_ids: ['nvidia/Nemo-X'],
      }),
      item({
        source: 'labwatch',
        family: 'official',
        official_kind: 'lab_post',
        vendor: 'nvidia',
        title: 'Introducing Nemo X',
        url: 'https://nvidia.com/blog/nemo-x',
      }),
      item({
        source: 'openrouter',
        family: 'official',
        official_kind: 'model_catalog',
        vendor: 'meta',
        title: 'Meta: Nemo X',
        url: 'https://openrouter.ai/meta/nemo-x',
        model_ids: ['meta/nemo-x'],
      }),
    ],
    { headline: 'NVIDIA releases Nemo X' },
  );
  assert.equal(s.vendor, 'nvidia');
  assert.equal(s.official.tier1_vendor, false, 'one top-lab listing does not make an NVIDIA story a top-lab release');
  assert.equal(s.official.independent_confirmations, 1);
});

test('named models carry when each was first listed: from grouping, official ids and known ids in the headline', () => {
  const known = { 'mimo-v2-6-pro': { at: '2026-09-21T20:07:00Z', vendor: 'xiaomi' } };
  const s = storyOf(
    [
      item({
        source: 'ainews',
        family: 'social',
        title: 'Xiaomi releases MiMo-V2.6-Pro under MIT',
        url: 'https://x.com/a/status/1838000000000000000',
      }),
    ],
    { headline: 'Xiaomi releases MiMo-V2.6-Pro under MIT' },
    { known, knownIds: Object.keys(known), titles: titleIndex([]) },
  );
  assert.deepEqual(s.model_dates, [{ id: 'mimo-v2-6-pro', at: '2026-09-21T20:07:00Z', known: true }]);
  assert.equal(s.model_vendor, 'xiaomi');
  assert.match(s.members[0].date, /^20\d\d-/);
});

test('a news story links to the outlet you can read best, and the original stays as a second link', (t) => {
  OUTLETS.yours = ['nytimes.com']; // the profile's Subscriptions line
  t.after(() => {
    OUTLETS.yours = [];
  });
  const tm = (f) =>
    item({
      source: 'techmeme',
      family: 'coverage',
      engagement: { outlets: 3 },
      extra: { section: 'Top News', permalink: 'https://www.techmeme.com/260925/p1#a260925p1' },
      ...f,
    });
  // A small site broke it; NYT (yours) and Wired covered it (Techmeme "More:").
  const scoop = storyOf([
    tm({
      title: 'OpenAI agents resorted to hacking',
      url: 'https://smallnews.ai/p/agents',
      aliases: [
        'https://www.wired.com/story/agents',
        'https://x.com/a/status/1838000000000000000',
        'https://www.nytimes.com/2026/09/25/tech/agents.html',
      ],
    }),
  ]);
  assert.equal(scoop.primary.url, 'https://www.nytimes.com/2026/09/25/tech/agents.html');
  assert.equal(scoop.primary.domain, 'nytimes.com');
  assert.equal(scoop.primary.title, 'OpenAI agents resorted to hacking');
  assert.deepEqual(scoop.primary.first_reported, { url: 'https://smallnews.ai/p/agents', domain: 'smallnews.ai' });
  assert.deepEqual(scoop.also[0], { label: 'smallnews.ai', url: 'https://smallnews.ai/p/agents', type: 'reporting' });
  // A paywalled scoop with no subscription among the coverage: an established open outlet.
  const paywalled = storyOf([
    tm({
      title: 'TypeSafe raises $1B',
      url: 'https://www.theinformation.com/articles/typesafe',
      aliases: ['https://sketchy.example/typesafe', 'https://techcrunch.com/2026/09/25/typesafe'],
    }),
  ]);
  assert.equal(paywalled.primary.domain, 'techcrunch.com');
  const onlyUnknown = storyOf([
    tm({ title: 'Y', url: 'https://www.wsj.com/tech/y', aliases: ['https://vc-blog.example/y'] }),
  ]);
  assert.equal(onlyUnknown.primary.domain, 'wsj.com', 'an unknown site never replaces a story link');
  // Your outlet already: it stays.
  const mine = storyOf([
    tm({ title: 'X', url: 'https://www.nytimes.com/2026/09/25/a.html', aliases: ['https://www.theverge.com/a'] }),
  ]);
  assert.equal(mine.primary.domain, 'nytimes.com');
  assert.equal(mine.primary.first_reported, undefined);
});

test('reporting on an outlet you can read beats a paywalled Techmeme headline; official links still come first', () => {
  const paywalledTm = item({
    source: 'techmeme',
    family: 'coverage',
    title: 'Anthropic commits $11.6B to Akamai',
    url: 'https://www.reuters.com/tech/akamai',
    engagement: { outlets: 2 },
    extra: { section: 'Top News' },
  });
  const riverVerge = item({
    source: 'techmeme',
    family: 'coverage',
    title: 'Anthropic signs Akamai deal',
    url: 'https://www.theverge.com/news/akamai',
    extra: { section: 'River' },
  });
  const s = storyOf([paywalledTm, riverVerge], { headline: 'Anthropic commits $11.6B to Akamai' });
  assert.equal(s.primary.domain, 'theverge.com');
  assert.equal(s.primary.class, 'reporting');
  const lab = storyOf([
    item({
      source: 'labwatch',
      family: 'official',
      official_kind: 'lab_post',
      vendor: 'anthropic',
      title: 'Anthropic and Akamai',
      url: 'https://www.anthropic.com/news/akamai',
    }),
    item({
      source: 'techmeme',
      family: 'coverage',
      title: 'Anthropic and Akamai',
      url: 'https://www.reuters.com/tech/akamai2',
      aliases: ['https://www.nytimes.com/2026/09/25/akamai.html'],
      extra: { section: 'Top News' },
    }),
  ]);
  assert.equal(lab.primary.domain, 'anthropic.com');
  assert.equal(lab.primary.class, 'lab');
});

test('a changelog entry is the link only until an article you can open covers the story; then it is an extra link', () => {
  const entry = () =>
    item({
      source: 'labwatch',
      family: 'official',
      official_kind: 'changelog',
      vendor: 'openai',
      title: 'Released GPT-6 Sol (gpt-6-sol)',
      url: 'https://developers.openai.com/api/docs/changelog',
      extra: { shared_page: true },
    });
  const report = (url) =>
    item({
      source: 'techmeme',
      family: 'coverage',
      title: 'OpenAI releases GPT-6 Sol',
      url,
      engagement: { outlets: 12 },
    });
  const covered = storyOf([entry(), report('https://www.theverge.com/ai/1/openai-gpt-6-sol')]);
  assert.deepEqual([covered.primary.domain, covered.primary.class], ['theverge.com', 'reporting']);
  assert.ok(
    covered.also.some((l) => l.url === 'https://developers.openai.com/api/docs/changelog' && l.type === 'official'),
  );
  for (const url of ['https://www.theinformation.com/articles/gpt-6-sol', 'https://smallblog.example/gpt-6-sol']) {
    assert.equal(
      storyOf([entry(), report(url)]).primary.class,
      'changelog',
      `${url}: a paywall or an unknown site doesn't replace the entry`,
    );
  }
  const post = item({
    source: 'labwatch',
    family: 'official',
    official_kind: 'lab_post',
    vendor: 'openai',
    title: 'Introducing GPT-6 Sol',
    url: 'https://openai.com/index/gpt-6-sol',
  });
  assert.equal(
    storyOf([post, report('https://www.theverge.com/ai/2/openai-gpt-6-sol')]).primary.class,
    'lab',
    "a lab's own post stays the link",
  );
});
