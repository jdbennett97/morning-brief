import { test } from 'node:test';
import assert from 'node:assert/strict';
import ainews from '../../engine/sources/ainews.mjs';
import alphaxiv from '../../engine/sources/alphaxiv.mjs';
import hfPapers from '../../engine/sources/hf_papers.mjs';
import { fixture, runAdapter } from '../helpers.mjs';

const NOW = '2026-09-25T18:34:00Z'; // window from 2026-09-24T06:34Z

test('ainews: only [AINews] issues inside the window, newest first, capped', async () => {
  const out = await runAdapter(ainews, {
    stream: 'ainews',
    now: NOW,
    bodies: { ainews: fixture('ainews', 'ainews.xml') },
  });
  assert.equal(out.parsed, 3, 'issues count toward health, podcasts do not');
  assert.deepEqual(
    out.items.map((i) => i.id),
    ['ainews:ainews-the-future-of-latent-space', 'ainews:ainews-meta-connect-2026-muse-glasses'],
  );
  assert.equal(out.newest_entry_at, '2026-09-25T05:37:00.000Z');
  const issue = out.items[0];
  assert.equal(issue.extra.needs_extraction, true);
  assert.deepEqual(
    issue.extra.links,
    [
      'https://x.com/OpenAI/status/2103000000000000001',
      'https://openai.com/index/thing/',
      'https://twitter.com/karpathy/status/2103000000000000002',
    ],
    'links are de-duplicated and the subscribe link is dropped',
  );
  assert.equal(issue.extra.x_links, 2);
  assert.deepEqual(issue.aliases, [], 'an issue covers many events, so its links must not become aliases');
});

test('ainews: a feed with no [AINews] issues left parses to 0, so a move or renamed title is not silent', async () => {
  const body = fixture('ainews', 'ainews.xml').replaceAll('[AINews]', '[AI News]');
  const out = await runAdapter(ainews, { stream: 'ainews', now: NOW, bodies: { ainews: body } });
  assert.equal(out.parsed, 0);
});

test('ainews: maxIssues caps the issues taken', async () => {
  const out = await runAdapter(ainews, {
    stream: 'ainews',
    now: NOW,
    conf: { family: 'social', maxIssues: 1 },
    bodies: { ainews: fixture('ainews', 'ainews.xml') },
  });
  assert.equal(out.items.length, 1);
});

test('hf_papers: today and yesterday merged, de-duplicated, with upvotes and full abstracts', async () => {
  const out = await runAdapter(hfPapers, {
    stream: 'hf_papers',
    now: NOW,
    bodies: {
      hf_papers_today: fixture('hf_papers', 'hf_papers_today.json'),
      hf_papers_yesterday: fixture('hf_papers', 'hf_papers_yesterday.json'),
    },
  });
  assert.equal(out.parsed, 5, '3 today + 2 yesterday; the repeat counts once');
  const top = out.items.find((i) => i.id === 'hfp:2609.28654');
  assert.equal(top.url, 'https://huggingface.co/papers/2609.28654');
  assert.equal(top.engagement.upvotes, 153);
  assert.equal(top.extra.arxiv_id, '2609.28654');
  assert.ok(top.snippet.length > 400, 'the full abstract is kept');
  assert.deepEqual(
    out.requests.map((r) => r.url.split('date=')[1]),
    ['2026-09-25', '2026-09-24'],
  );
});

test('hf_papers: an empty weekend list is parsed 0 without errors', async () => {
  const out = await runAdapter(hfPapers, {
    stream: 'hf_papers',
    now: '2026-09-27T17:45:00Z',
    weekend: true,
    bodies: { hf_papers_today: '[]', hf_papers_yesterday: '[]' },
  });
  assert.equal(out.parsed, 0);
  assert.equal(out.items.length, 0);
});

test('alphaxiv: arXiv ids vs lab slugs, likes and orgs', async () => {
  const out = await runAdapter(alphaxiv, {
    stream: 'alphaxiv',
    now: NOW,
    bodies: { alphaxiv_hot: fixture('alphaxiv', 'alphaxiv_hot.json') },
  });
  assert.equal(out.parsed, 3);
  const [first, lab] = out.items;
  assert.equal(first.id, 'ax:2609.28399');
  assert.equal(first.extra.arxiv_id, '2609.28399');
  assert.equal(first.engagement.likes, 96);
  assert.equal(first.engagement.rank, 1);
  assert.equal(lab.extra.arxiv_id, null, 'a lab slug is not an arXiv id');
  assert.deepEqual(lab.extra.orgs, ['Anthropic']);
  assert.equal(lab.url, 'https://www.alphaxiv.org/abs/2609.ai-agents-discover-reverse-transcriptases');
  assert.equal(lab.published_at, null);
});

test('alphaxiv: a Cloudflare block yields parsed 0', async () => {
  const out = await runAdapter(alphaxiv, {
    stream: 'alphaxiv',
    now: NOW,
    bodies: { alphaxiv_hot: { status: 403, body: '' } },
  });
  assert.equal(out.parsed, 0);
});
