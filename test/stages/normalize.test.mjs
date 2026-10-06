import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeItem } from '../../engine/lib/item.mjs';
import { cutPapers, keysFor, normalize } from '../../engine/stages/normalize.mjs';

let seq = 0;
const item = (f) =>
  makeItem({
    id: f.id ?? `x:${++seq}`,
    source: 'hn',
    family: 'community',
    title: 'T',
    first_seen_at: '2026-09-25T13:05:00Z',
    ...f,
  });
const official = (source, vendor, f) => item({ source, family: 'official', vendor, ...f });
const unitOf = (res, id) => res.units.find((u) => u.item_ids.includes(id));
const together = (res, ...ids) => ids.every((id) => unitOf(res, id) === unitOf(res, ids[0]));

test('gate: GPT-6 Sol and Luna (OpenRouter tiers, the changelog entry, the launch post and its HN thread) form one unit', () => {
  const res = normalize([
    official('openrouter', 'openai', {
      id: 'or:openai/gpt-6-sol',
      url: 'https://openrouter.ai/openai/gpt-6-sol',
      official_kind: 'model_catalog',
      model_ids: ['openai/gpt-6-sol', 'openai/gpt-6-sol-20260922'],
    }),
    official('openrouter', 'openai', {
      id: 'or:openai/gpt-6-sol-pro',
      url: 'https://openrouter.ai/openai/gpt-6-sol-pro',
      official_kind: 'model_catalog',
      model_ids: ['openai/gpt-6-sol-pro'],
    }),
    official('openrouter', 'openai', {
      id: 'or:openai/gpt-6-luna',
      url: 'https://openrouter.ai/openai/gpt-6-luna',
      official_kind: 'model_catalog',
      model_ids: ['openai/gpt-6-luna'],
    }),
    official('labwatch', 'openai', {
      id: 'lab:openai_changelog:a',
      url: 'https://developers.openai.com/api/docs/changelog',
      official_kind: 'changelog',
      model_ids: ['gpt-6-sol', 'gpt-6-luna'],
      extra: { shared_page: true },
    }),
    // the real 9/22 RSS item: its slug is too long for the old slug rule
    official('labwatch', 'openai', {
      id: 'lab:openai_news_rss:b',
      url: 'https://openai.com/index/introducing-gpt-6-sol-and-luna',
      official_kind: 'lab_post',
      title: 'Introducing GPT-6 Sol and Luna',
    }),
    item({
      id: 'hn:gpt6',
      url: 'https://openai.com/index/introducing-gpt-6-sol-and-luna/',
      title: 'GPT-6 Sol and Luna',
    }),
    official('labwatch', 'openai', {
      id: 'lab:openai_news_rss:c',
      url: 'https://openai.com/index/better-prompt-caching-for-gpt-6',
      official_kind: 'lab_post',
      title: 'Better prompt caching for GPT-6',
    }),
  ]);
  assert.ok(
    together(
      res,
      'or:openai/gpt-6-sol',
      'or:openai/gpt-6-luna',
      'lab:openai_changelog:a',
      'lab:openai_news_rss:b',
      'hn:gpt6',
    ),
  );
  assert.equal(unitOf(res, 'or:openai/gpt-6-sol').size, 6);
  assert.deepEqual(unitOf(res, 'or:openai/gpt-6-sol').model_families, ['gpt-6']);
  assert.equal(
    unitOf(res, 'lab:openai_news_rss:c').size,
    1,
    'a feature post that mentions GPT-6 in a headline stays apart',
  );
});

test('sizes of one release share a family; a size is not part of the version', () => {
  const repo = (id, vendor = 'qwen') =>
    official('hf_orgs', vendor, {
      id: `hf:${id}`,
      url: `https://huggingface.co/${id}`,
      official_kind: 'weights',
      model_ids: [id],
    });
  const res = normalize([
    repo('Qwen/Qwen3.8-0.6B'),
    repo('Qwen/Qwen3.8-1.7B'),
    repo('Qwen/Qwen3.8-27B'),
    repo('openai/gpt-oss-20b', 'openai'),
    repo('openai/gpt-oss-120b', 'openai'),
  ]);
  assert.ok(together(res, 'hf:Qwen/Qwen3.8-0.6B', 'hf:Qwen/Qwen3.8-1.7B', 'hf:Qwen/Qwen3.8-27B'));
  assert.ok(together(res, 'hf:openai/gpt-oss-20b', 'hf:openai/gpt-oss-120b'));
  assert.equal(res.units.length, 2);
});

test('gate: the three MiMo-V2.6 repos form one unit', () => {
  const res = normalize(
    ['MiMo-V2.6-Pro-RL', 'MiMo-V2.6-Flash-RL', 'MiMo-V2.6-Distill-Qwen-9B'].map((r) =>
      official('hf_orgs', 'xiaomi', {
        id: `hf:XiaomiMiMo/${r}`,
        url: `https://huggingface.co/XiaomiMiMo/${r}`,
        official_kind: 'weights',
        model_ids: [`XiaomiMiMo/${r}`],
      }),
    ),
  );
  assert.equal(res.units.length, 1);
});

test('gate: a same-day Gemini API model and a Gemma open-weights drop stay two units', () => {
  const res = normalize([
    official('labwatch', 'google', {
      id: 'lab:gemini_changelog:a',
      url: 'https://ai.google.dev/gemini-api/docs/changelog',
      official_kind: 'changelog',
      model_ids: ['gemini-3.8-flash-tts'],
      extra: { shared_page: true },
    }),
    official('hf_orgs', 'google', {
      id: 'hf:google/gemma-4-27b-it',
      url: 'https://huggingface.co/google/gemma-4-27b-it',
      official_kind: 'weights',
      model_ids: ['google/gemma-4-27b-it'],
    }),
  ]);
  assert.equal(res.units.length, 2);
});

test('changelog entries sharing one page do not merge by URL', () => {
  const res = normalize([
    official('labwatch', 'anthropic', {
      id: 'lab:c:1',
      url: 'https://platform.claude.com/docs/en/release-notes/overview',
      official_kind: 'changelog',
      model_ids: [],
      extra: { shared_page: true },
    }),
    official('labwatch', 'anthropic', {
      id: 'lab:c:2',
      url: 'https://platform.claude.com/docs/en/release-notes/overview',
      official_kind: 'changelog',
      model_ids: [],
      extra: { shared_page: true },
    }),
  ]);
  assert.equal(res.units.length, 2);
});

test('Opus 5.5: the launch page, the changelog bullet and the OpenRouter listing merge through the model id', () => {
  const res = normalize([
    official('labwatch', 'anthropic', {
      id: 'lab:sitemap:opus',
      url: 'https://www.anthropic.com/claude-opus-5-5',
      official_kind: 'lab_post',
      title: 'Introducing Claude Opus 5.5',
    }),
    official('labwatch', 'anthropic', {
      id: 'lab:claude:opus',
      url: 'https://platform.claude.com/docs/en/release-notes/overview',
      official_kind: 'changelog',
      model_ids: ['claude-opus-5-5'],
      extra: { shared_page: true },
    }),
    official('openrouter', 'anthropic', {
      id: 'or:anthropic/claude-opus-5.5',
      url: 'https://openrouter.ai/anthropic/claude-opus-5.5',
      official_kind: 'model_catalog',
      model_ids: ['anthropic/claude-opus-5.5'],
    }),
    item({ id: 'hn:1', url: 'https://www.anthropic.com/claude-opus-5-5', title: 'Claude Opus 5.5' }),
  ]);
  assert.equal(res.units.length, 1, 'the HN post links the launch page, so it joins by URL');
});

test('model names in news headlines are never keys', () => {
  const res = normalize([
    official('labwatch', 'anthropic', {
      id: 'lab:opus',
      url: 'https://www.anthropic.com/claude-opus-5-5',
      official_kind: 'lab_post',
    }),
    item({
      id: 'hn:2',
      url: 'https://someblog.dev/opus-5-5-explainer-videos',
      title: 'Opus 5.5 is good at explainer videos',
      model_ids: ['claude-opus-5-5'],
    }),
  ]);
  assert.equal(res.units.length, 2);
  assert.ok(!res.items.find((i) => i.id === 'hn:2').keys.some((k) => k.startsWith('model:')));
});

test('a Claude Code release and a Claude Code bug report stay apart (gh: keys only for repo roots)', () => {
  const res = normalize([
    item({ id: 'hn:rel', url: 'https://github.com/anthropics/claude-code/releases/tag/v3.0.0' }),
    item({ id: 'hn:bug', url: 'https://github.com/anthropics/claude-code/issues/31337' }),
  ]);
  assert.equal(res.units.length, 2);
});

test('a paper merges across HF Daily Papers, alphaXiv and an HN post of the arXiv PDF', () => {
  const res = normalize([
    item({
      id: 'hfp:2609.28654',
      source: 'hf_papers',
      family: 'research',
      url: 'https://huggingface.co/papers/2609.28654',
      engagement: { upvotes: 153 },
      extra: { arxiv_id: '2609.28654' },
    }),
    item({
      id: 'ax:2609.28654',
      source: 'alphaxiv',
      family: 'research',
      url: 'https://www.alphaxiv.org/abs/2609.28654',
      extra: { arxiv_id: '2609.28654' },
    }),
    item({ id: 'hn:3', url: 'http://arxiv.org/pdf/2609.28654v2' }),
  ]);
  assert.ok(together(res, 'hfp:2609.28654', 'ax:2609.28654', 'hn:3'));
  assert.deepEqual(res.units[0].families, ['community', 'research']);
});

test("a Techmeme story's forum link joins the HN thread; families come from the fetching source only", () => {
  const res = normalize([
    item({
      id: 'tm:260925p10',
      source: 'techmeme',
      family: 'coverage',
      url: 'https://www.cnbc.com/story',
      aliases: ['https://news.ycombinator.com/item?id=49845977', 'https://www.reddit.com/r/x/comments/abc/t/'],
    }),
    item({
      id: 'hn:49845977',
      url: 'https://www.cnbc.com/story?utm_source=hn',
      discussion_url: 'https://news.ycombinator.com/item?id=49845977',
    }),
  ]);
  assert.equal(res.units.length, 1);
  assert.deepEqual(
    res.units[0].families,
    ['community', 'coverage'],
    'the Reddit link inside Techmeme does not add a social/community family',
  );
});

test('homepages and section indexes are never keys', () => {
  const res = normalize([
    item({ id: 'a', url: 'https://openai.com/news/' }),
    item({ id: 'b', url: 'https://openai.com/news' }),
  ]);
  assert.equal(res.units.length, 2);
  assert.equal(res.stats.listing_urls_skipped, 2);
});

test('a key shared by more than 40 items is skipped and logged instead of building a giant unit', () => {
  const many = Array.from({ length: 41 }, (_, i) =>
    item({ id: `r:${i}`, url: `https://site${i}.com/p`, aliases: ['https://www.youtube.com/watch?v=same'] }),
  );
  const res = normalize(many);
  assert.equal(res.units.length, 41);
  assert.deepEqual(res.stats.oversize_keys, [{ key: 'url:https://youtube.com/watch?v=same', size: 41 }]);
});

test('the 40-item guard counts the unit a key would build, so smaller keys cannot chain into a giant unit', () => {
  const a = Array.from({ length: 25 }, (_, i) =>
    item({ id: `a:${i}`, url: `https://a${i}.com/p`, aliases: ['https://youtube.com/watch?v=A'] }),
  );
  const b = Array.from({ length: 25 }, (_, i) =>
    item({ id: `b:${i}`, url: `https://b${i}.com/p`, aliases: ['https://youtube.com/watch?v=B'] }),
  );
  const bridge = item({
    id: 'ab',
    url: 'https://bridge.com/p',
    aliases: ['https://youtube.com/watch?v=A', 'https://youtube.com/watch?v=B'],
  });
  const res = normalize([bridge, ...a, ...b]);
  assert.ok(Math.max(...res.units.map((u) => u.size)) <= 40);
  assert.equal(res.stats.oversize_keys.length, 1);
  assert.equal(res.stats.oversize_keys[0].size, 51);
});

test('a Hugging Face discussion thread does not join the release unit', () => {
  const res = normalize([
    official('hf_orgs', 'meta', {
      id: 'hf:meta-llama/Llama-5-70B',
      url: 'https://huggingface.co/meta-llama/Llama-5-70B',
      official_kind: 'weights',
      model_ids: ['meta-llama/Llama-5-70B'],
    }),
    item({
      id: 'reddit:bug',
      source: 'reddit',
      url: 'https://huggingface.co/meta-llama/Llama-5-70B/discussions/12',
      title: 'Llama 5 70B chat template is broken',
    }),
  ]);
  assert.equal(res.units.length, 2);
});

test('cutPapers: upvotes >= 15 or also on alphaXiv, capped by upvotes', () => {
  const paper = (id, upvotes) =>
    item({
      id: `hfp:${id}`,
      source: 'hf_papers',
      family: 'research',
      url: `https://huggingface.co/papers/${id}`,
      engagement: { upvotes },
      extra: { arxiv_id: id },
    });
  const items = [
    paper('2609.00001', 80),
    paper('2609.00002', 20),
    paper('2609.00003', 3),
    paper('2609.00004', 5),
    item({
      id: 'ax:2609.00004',
      source: 'alphaxiv',
      family: 'research',
      url: 'https://www.alphaxiv.org/abs/2609.00004',
      extra: { arxiv_id: '2609.00004' },
    }),
  ];
  const { kept, dropped } = cutPapers(items, { minUpvotes: 15, max: 2 });
  assert.deepEqual(
    kept.filter((i) => i.source === 'hf_papers').map((i) => i.id),
    ['hfp:2609.00001', 'hfp:2609.00002'],
  );
  assert.deepEqual(dropped, [
    { id: 'hfp:2609.00004', reason: 'hf_papers_cap' },
    { id: 'hfp:2609.00003', reason: 'hf_papers_low_upvotes' },
  ]);
});

test('keysFor: OpenRouter ids, HF repos from aliases, and model keys only on official items', () => {
  const or = official('openrouter', 'qwen', {
    id: 'or:qwen/qwen3.8-27b',
    url: 'https://openrouter.ai/qwen/qwen3.8-27b',
    aliases: ['https://huggingface.co/Qwen/Qwen3.8-27B'],
    model_ids: ['qwen/qwen3.8-27b'],
  });
  assert.deepEqual(keysFor(or).keys, [
    'hf:qwen/qwen3.8-27b',
    'model:qwen3-8-27b',
    'or:qwen/qwen3.8-27b',
    'url:https://huggingface.co/Qwen/Qwen3.8-27B',
    'url:https://openrouter.ai/qwen/qwen3.8-27b',
  ]);
});
