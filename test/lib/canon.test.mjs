import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canon,
  isListingPage,
  modelFamily,
  modelNameIn,
  modelSlugFromUrl,
  normModel,
  urlIdKeys,
} from '../../engine/lib/canon.mjs';

const CASES = [
  // [input, canonical]
  ['http://www.Example.com/a', 'https://example.com/a'],
  ['https://example.com/x/', 'https://example.com/x'],
  ['https://example.com/x?utm_source=tw&b=2&a=1', 'https://example.com/x?a=1&b=2'],
  ['https://example.com/x?fbclid=abc&gclid=def', 'https://example.com/x'],
  ['https://example.com/x#section-2', 'https://example.com/x'],
  ['https://m.youtube.com/watch?v=1', 'https://youtube.com/watch?v=1'],
  ['https://example.com/story/amp', 'https://example.com/story'],
  ['https://example.com/story.amp', 'https://example.com/story'],
  ['https://twitter.com/someone/status/2103000000000000001?s=20', 'https://x.com/i/status/2103000000000000001'],
  ['https://mobile.twitter.com/someone/status/42', 'https://x.com/i/status/42'],
  ['https://x.com/someone/status/42/photo/1', 'https://x.com/i/status/42'],
  ['http://arxiv.org/pdf/2609.28654v2', 'https://arxiv.org/abs/2609.28654'],
  ['https://arxiv.org/html/2609.28654v1', 'https://arxiv.org/abs/2609.28654'],
  ['https://arxiv.org/abs/2609.28654v3', 'https://arxiv.org/abs/2609.28654'],
  ['https://arxiv.org/pdf/2609.28654v2.pdf', 'https://arxiv.org/abs/2609.28654'],
  ['https://youtu.be/abc123', 'https://youtube.com/watch?v=abc123'],
  ['https://example.com//x//y', 'https://example.com/x/y'],
  ['https://example.com/x?a=1&amp;b=2', 'https://example.com/x?a=1&b=2'],
  ['https://news.ycombinator.com/item?id=49845977', 'https://news.ycombinator.com/item?id=49845977'],
  ['https://news.google.com/rss/articles/CBMiABC?oc=5', 'https://news.google.com/rss/articles/CBMiABC'],
  ['https://example.com/x?ref=hn', 'https://example.com/x'],
  ['https://example.com:443/x', 'https://example.com/x'],
  ['https://www.anthropic.com/', 'https://anthropic.com'],
  ['https://threadreaderapp.com/thread/2103000000000000009.html', 'https://x.com/i/status/2103000000000000009'],
  ['https://example.com/x?mc_cid=1&__s=2&id=7', 'https://example.com/x?id=7'],
  ['https://EXAMPLE.com/Path', 'https://example.com/Path'],
  ['https://example.com/search?s=llm', 'https://example.com/search?s=llm'],
  ['https://amp.theguardian.com/tech/2026/sep/25/ai', 'https://theguardian.com/tech/2026/sep/25/ai'],
  // per-share gift and access tokens, as seen in Techmeme links (9/25-9/28)
  [
    'https://www.nytimes.com/2026/09/25/technology/openais-ai-us-government-websites.html?unlocked_article_code=1.D1E.Du-Q.ZNLxjZe9REPr&smid=nytcore-android-share',
    'https://nytimes.com/2026/09/25/technology/openais-ai-us-government-websites.html',
  ],
  [
    'https://www.bloomberg.com/news/articles/2026-09-24/x?accessToken=eyJhbGciOi',
    'https://bloomberg.com/news/articles/2026-09-24/x',
  ],
  [
    'https://www.wsj.com/tech/ai/x-164b9d05?st=6WvYkF&reflink=desktopwebshare_permalink',
    'https://wsj.com/tech/ai/x-164b9d05',
  ],
  ['https://www.theverge.com/ai/1/x?view_token=abc', 'https://theverge.com/ai/1/x'],
  [
    'https://www.washingtonpost.com/technology/2026/09/25/x/?pwapi_token=eyJ0&itid=gfta',
    'https://washingtonpost.com/technology/2026/09/25/x',
  ],
  ['https://www.ft.com/content/979ae3ac?sharetype=gift', 'https://ft.com/content/979ae3ac'],
];

test(`canon: ${CASES.length} URL cases`, () => {
  for (const [input, expected] of CASES) assert.equal(canon(input), expected, input);
});

test('canon: non-http and garbage are null', () => {
  assert.equal(canon('ftp://example.com/x'), null);
  assert.equal(canon('not a url'), null);
  assert.equal(canon(null), null);
});

test('isListingPage: homepages and bare section indexes', () => {
  assert.equal(isListingPage('https://anthropic.com'), true);
  assert.equal(isListingPage('https://openai.com/news'), true);
  assert.equal(isListingPage('https://deepmind.google/blog'), true);
  assert.equal(isListingPage('https://openai.com/news/some-post'), false);
  assert.equal(isListingPage('https://anthropic.com/claude-opus-5-5'), false);
});

test('urlIdKeys: arXiv, HF papers and repos, GitHub repo roots, HN, Reddit, X', () => {
  assert.deepEqual(urlIdKeys('https://arxiv.org/abs/2609.28654'), ['arxiv:2609.28654']);
  assert.deepEqual(urlIdKeys('https://huggingface.co/papers/2609.28654'), ['arxiv:2609.28654']);
  assert.deepEqual(urlIdKeys('https://alphaxiv.org/abs/2609.28654v2'), ['arxiv:2609.28654']);
  assert.deepEqual(urlIdKeys('https://alphaxiv.org/abs/2609.ai-agents-discover-reverse-transcriptases'), []);
  assert.deepEqual(urlIdKeys('https://huggingface.co/XiaomiMiMo/MiMo-V2.6-Pro-RL'), ['hf:xiaomimimo/mimo-v2.6-pro-rl']);
  assert.deepEqual(urlIdKeys('https://huggingface.co/XiaomiMiMo/MiMo-V2.6-Pro-RL/blob/main/config.json'), [
    'hf:xiaomimimo/mimo-v2.6-pro-rl',
  ]);
  assert.deepEqual(
    urlIdKeys('https://huggingface.co/meta-llama/Llama-5-70B/discussions/12'),
    [],
    'a discussion thread (often a bug report) is not the release',
  );
  assert.deepEqual(urlIdKeys('https://huggingface.co/datasets/org/data'), [], 'datasets are not model repos');
  assert.deepEqual(urlIdKeys('https://github.com/anthropics/claude-code'), ['gh:anthropics/claude-code']);
  assert.deepEqual(
    urlIdKeys('https://github.com/anthropics/claude-code/issues/123'),
    [],
    'only repo roots get gh: keys',
  );
  assert.deepEqual(urlIdKeys('https://news.ycombinator.com/item?id=1'), ['hnitem:1']);
  assert.deepEqual(urlIdKeys('https://reddit.com/r/LocalLLaMA/comments/1wpdho8/qwen_38_27b_be_like'), [
    'reddit:1wpdho8',
  ]);
  assert.deepEqual(urlIdKeys('https://redd.it/1wpdho8'), ['reddit:1wpdho8']);
  assert.deepEqual(urlIdKeys('https://x.com/i/status/42'), ['x:42']);
});

test('normModel: vendor prefixes, date suffixes and separators', () => {
  assert.equal(normModel('anthropic/claude-opus-5.5'), 'claude-opus-5-5');
  assert.equal(normModel('claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(normModel('openai/gpt-6-sol-20260922'), 'gpt-6-sol');
  assert.equal(normModel('gpt-4o-2024-08-06'), 'gpt-4o');
  assert.equal(normModel('Qwen/Qwen3.8-Flash-Next'), 'qwen3-8-flash-next');
  assert.equal(normModel('cohere/command-a-plus-05-2026'), 'command-a-plus');
});

test('modelFamily: tiers and sizes of one release share a family; different lines do not', () => {
  assert.equal(modelFamily('openai/gpt-6-sol'), 'gpt-6');
  assert.equal(modelFamily('gpt-6-luna-pro'), 'gpt-6');
  assert.equal(modelFamily('XiaomiMiMo/MiMo-V2.6-Pro-RL'), 'mimo-v2-6');
  assert.equal(modelFamily('XiaomiMiMo/MiMo-V2.6-Distill-Qwen-9B'), 'mimo-v2-6');
  assert.equal(modelFamily('claude-opus-5-5'), 'claude-opus-5-5', 'a version written with hyphens');
  assert.equal(modelFamily('anthropic/claude-opus-5.5'), 'claude-opus-5-5');
  assert.equal(modelFamily('gemini-3.8-flash-tts'), 'gemini-3-8');
  assert.equal(modelFamily('google/gemma-4-27b-it'), 'gemma-4');
  assert.equal(modelFamily('qwen3-8-max-prime'), 'qwen3-8');
  assert.equal(modelFamily('qwen-image-2.1'), 'qwen-image-2-1');
  assert.equal(modelFamily('ai-transparency'), null);
  // sizes are not versions (9/28 HF lists: Qwen3.5-0.8B and Qwen3.5-2B, one release)
  for (const id of ['Qwen/Qwen3.8-0.6B', 'Qwen/Qwen3.8-1.7B', 'Qwen/Qwen3.8-27B', 'Qwen/Qwen3.8-235B-A22B'])
    assert.equal(modelFamily(id), 'qwen3-8', id);
  assert.equal(modelFamily('openai/gpt-oss-20b'), 'gpt-oss');
  assert.equal(modelFamily('openai/gpt-oss-120b'), 'gpt-oss');
  assert.equal(modelFamily('meta-llama/Llama-3.1-8B-Instruct'), 'llama-3-1');
  assert.equal(modelFamily('moonshotai/Kimi-K2-Instruct-0905'), 'kimi-k2');
  assert.equal(modelFamily('claude-opus-5-5-20261001'), 'claude-opus-5-5', 'a date suffix is not a version part');
});

test('modelSlugFromUrl and modelNameIn: short model-like slugs and titles only', () => {
  assert.equal(modelSlugFromUrl('https://anthropic.com/claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(modelSlugFromUrl('https://openai.com/index/introducing-gpt-6-sol-and-luna'), 'gpt-6-sol-and-luna');
  assert.equal(modelSlugFromUrl('https://openai.com/index/introducing-gpt-5'), 'gpt-5');
  assert.equal(modelSlugFromUrl('https://anthropic.com/news/claude-discovers-novel-enzyme-system'), null);
  assert.equal(modelSlugFromUrl('https://deepmind.google/blog/introducing-gemini-38-live-with-live-avatar'), null);
  assert.equal(modelNameIn('Introducing GPT-6 Sol and Luna'), 'gpt-6-sol-and-luna');
  assert.equal(modelNameIn('Claude Sonnet 5.5'), 'claude-sonnet-5.5');
  assert.equal(modelNameIn('Introducing GPT-6: our smartest model yet'), 'gpt-6');
  assert.equal(modelNameIn('Better prompt caching for GPT-6'), null, 'a headline that mentions a model');
  assert.equal(modelNameIn('Airbnb widens access to GPT-6 Astra'), null);
});
