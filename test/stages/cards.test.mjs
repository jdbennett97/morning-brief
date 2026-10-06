import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { articleText, readPlan } from '../../engine/lib/extract.mjs';
import { createHttp } from '../../engine/lib/http.mjs';
import { parseProfile } from '../../engine/lib/profile.mjs';
import { runStatus } from '../../engine/lib/status.mjs';
import cardsStage from '../../engine/stages/cards.mjs';
import { fakeHttp, fakeLlm } from '../helpers.mjs';

const PROFILE = parseProfile('Strong interest in: model releases.\nTone: prefer primary sources.');
const LONG = 'The lab released the model today with a 1M-token context window. '.repeat(12);

test('articleText takes the longest <article>/<main> block; readPlan uses raw sources', () => {
  const html = `<html><body><nav>menu</nav><article><p>Short teaser.</p></article><main><h1>Title</h1><p>${LONG}</p></main><footer>f</footer></body></html>`;
  assert.match(articleText(html), /^## Title\n/);
  assert.equal(
    readPlan('https://huggingface.co/Qwen/Qwen3.8-27B').url,
    'https://huggingface.co/Qwen/Qwen3.8-27B/raw/main/README.md',
  );
  assert.equal(
    readPlan('https://github.com/anthropics/claude-code').url,
    'https://api.github.com/repos/anthropics/claude-code/readme',
  );
  assert.equal(readPlan('https://arxiv.org/pdf/2609.28654v2').url, 'https://arxiv.org/abs/2609.28654');
  assert.equal(readPlan('https://huggingface.co/papers/2609.28654').url, 'https://arxiv.org/abs/2609.28654');
});

const story = (id, f = {}) => ({
  story_id: id,
  headline: `Headline ${id}`,
  vendor: f.vendor ?? null,
  item_ids: [`i-${id}`],
  members: [
    {
      id: `i-${id}`,
      kind: 'news',
      domain: 'news.com',
      title: `Title ${id}`,
      url: `https://news.com/${id}`,
      snippet: `Snippet ${id}.`,
    },
  ],
  primary: { url: `https://news.com/${id}`, class: 'reporting', domain: 'news.com', title: `Title ${id}` },
  also: [],
  evidence: { label: '1 signal · HN 200' },
  memory: { status: 'new' },
  official: { artifacts: f.artifacts ?? [] },
});
const judged = (id) => ({
  story_id: id,
  event_type: 'product_launch',
  importance: 4,
  importance_reason: `why ${id} matters`,
  followup_status: 'not_followup',
});
const items = (ids) =>
  ids.map((id) => ({ id: `i-${id}`, url: `https://news.com/${id}`, snippet: `Snippet ${id}.`, official_kind: null }));

test("cards: a vendor-confirmed Big card ignores drop; a dropped Worth card is replaced by the next Worth story; a failed call falls back to the judge's reason", async () => {
  const ids = ['big', 'w1', 'w2', 'w3'];
  const assemble = {
    stories: [
      story('big', { vendor: 'openai', artifacts: [{ kind: 'changelog', vendor: 'openai' }] }),
      story('w1'),
      story('w2'),
      story('w3'),
    ],
  };
  const select = {
    tiers: { big: ['big'], worth: ['w1', 'w3'], lane: [], overflow: ['w2'] },
    cards: ['big', 'w1', 'w3'],
    placements: { big: { I: 5, R: 5 }, w1: { I: 4, R: 4 }, w3: { I: 4, R: 3 }, w2: { I: 4, R: 3, overflowed: true } },
  };
  const bodies = Object.fromEntries(
    ids.map((id) => [id, `<html><body><article>${LONG} ${id}</article></body></html>`]),
  );
  const http = {
    get: async (url, { label }) => fakeHttp({ [label]: bodies[url.split('/').pop()] }).get(url, { label }),
  };
  const llm = fakeLlm((req) => {
    const id = /STORY: Headline (\w+)/.exec(req.user)[1];
    if (id === 'w3') return { error: 'HTTP 503: overloaded' };
    return {
      summary: `Summary ${id}.`,
      why_it_matters: `Matters ${id}.`,
      display_headline: `Plain ${id}`,
      supports_headline: id !== 'big',
      drop: id === 'big' || id === 'w1',
    };
  });
  const out = await cardsStage.run(
    { llm, http, profile: PROFILE },
    {
      normalize: { items: items(ids) },
      assemble,
      judge: { judged: Object.fromEntries(ids.map((id) => [id, judged(id)])) },
      select,
    },
  );
  assert.deepEqual(
    out.cards.map((c) => c.story_id),
    ['big', 'w3', 'w2'],
    'the replacement ranks after the Worth cards already there',
  );
  assert.deepEqual(
    out.dropped.map((d) => d.story_id),
    ['w1'],
  );
  assert.equal(out.cards[0].summary, 'Summary big.');
  assert.equal(out.cards[0].text_read, true);
  const w3 = out.cards.find((c) => c.story_id === 'w3');
  assert.deepEqual([w3.why_it_matters, w3.error], ['why w3 matters', 'HTTP 503: overloaded']);
  assert.match(llm.requests[0].user, /SOURCE TEXT \(https:\/\/news\.com\/big\):/);
});

test('cards: when no article can be read the card is written from the snippets (text_read false)', async () => {
  const assemble = { stories: [story('a')] };
  const select = {
    tiers: { big: [], worth: ['a'], lane: [], overflow: [] },
    cards: ['a'],
    placements: { a: { I: 4, R: 4 } },
  };
  const llm = fakeLlm(() => ({
    summary: 'S.',
    why_it_matters: 'W.',
    display_headline: 'D',
    supports_headline: false,
    drop: false,
  }));
  const out = await cardsStage.run(
    { llm, http: fakeHttp({}), profile: PROFILE },
    { normalize: { items: items(['a']) }, assemble, judge: { judged: { a: judged('a') } }, select },
  );
  assert.equal(out.cards[0].text_read, false);
  assert.match(llm.requests[0].user, /SOURCE TEXT: none could be fetched/);
});

test('cards: each headline-list story gets a summary from its article; a dropped one is left out, a replacement card is not listed twice, a failed call keeps a snippet', async () => {
  const ids = ['w1', 'w2', 'b1', 'b2', 'b3'];
  const assemble = { stories: ids.map((id) => story(id)) };
  const select = {
    tiers: { big: [], worth: ['w1'], lane: [], overflow: ['w2'], list: ['w2', 'b1', 'b2', 'b3'] },
    cards: ['w1'],
    placements: {
      w1: { placement: 'worth', I: 4, R: 4 },
      w2: { placement: 'worth', I: 4, R: 3, overflowed: true },
      b1: { placement: 'below', I: 2, R: 5, followup: 'substantive_update' },
      b2: { placement: 'below', I: 2, R: 4 },
      b3: { placement: 'below', I: 3, R: 3 },
    },
  };
  const bodies = Object.fromEntries(
    ids.map((id) => [id, `<html><body><article>${LONG} ${id}</article></body></html>`]),
  );
  const http = {
    get: async (url, { label }) => fakeHttp({ [label]: bodies[url.split('/').pop()] }).get(url, { label }),
  };
  const llm = fakeLlm((req) => {
    const id = /STORY: Headline (\w+)/.exec(req.user)[1];
    if (id === 'b3') return { error: 'HTTP 503: overloaded' };
    return {
      summary: `Summary ${id}.`,
      why_it_matters: `Matters ${id}.`,
      display_headline: `Plain ${id}`,
      supports_headline: true,
      drop: id === 'w1' || id === 'b2',
    };
  });
  const out = await cardsStage.run(
    { llm, http, profile: PROFILE },
    {
      normalize: { items: items(ids) },
      assemble,
      judge: { judged: Object.fromEntries(ids.map((id) => [id, judged(id)])) },
      select,
    },
  );
  assert.deepEqual(
    out.cards.map((c) => c.story_id),
    ['w2'],
    'w2 replaced the dropped card',
  );
  assert.deepEqual(
    out.list.map((x) => x.story_id),
    ['b1', 'b3'],
  );
  assert.deepEqual(
    out.dropped.map((d) => [d.story_id, d.tier]),
    [
      ['w1', 'worth'],
      ['b2', 'list'],
    ],
  );
  assert.deepEqual(
    [out.list[0].summary, out.list[0].cleared, out.list[0].text_read, out.list[0].primary.label],
    ['Summary b1.', false, true, 'news.com'],
  );
  assert.deepEqual([out.list[1].summary, out.list[1].error], ['Snippet b3.', 'HTTP 503: overloaded']);
  assert.deepEqual(
    [Boolean(out.list[0].followup), out.list[1].followup],
    [true, null],
    'a follow-up in the list is marked like a card',
  );
  assert.ok(out.notices.some((n) => n.code === 'list_summary_failed'));
  assert.deepEqual(
    llm.requests.map((r) => r.stage),
    ['cards', 'cards', 'list', 'list', 'list'],
  );
});

test('cards: a replacement Worth story that is dropped too is not written again for the list', async () => {
  const ids = ['w1', 'w2'];
  const select = {
    tiers: { big: [], worth: ['w1'], lane: [], overflow: ['w2'], list: ['w2'] },
    cards: ['w1'],
    placements: { w1: { placement: 'worth', I: 4, R: 4 }, w2: { placement: 'worth', I: 4, R: 3, overflowed: true } },
  };
  const llm = fakeLlm(() => ({
    summary: 'S.',
    why_it_matters: 'W.',
    display_headline: 'D',
    supports_headline: false,
    drop: true,
  }));
  const out = await cardsStage.run(
    { llm, http: fakeHttp({}), profile: PROFILE },
    {
      normalize: { items: items(ids) },
      assemble: { stories: ids.map((id) => story(id)) },
      judge: { judged: Object.fromEntries(ids.map((id) => [id, judged(id)])) },
      select,
    },
  );
  assert.deepEqual(
    [out.cards, out.list, out.dropped.map((d) => d.story_id), llm.requests.length],
    [[], [], ['w1', 'w2'], 2],
  );
});

test("cards: when the article can't be read, a changelog member's own entry is the text, not its whole page", async () => {
  const s = story('c');
  const entry =
    'Released GPT-6 Sol (gpt-6-sol) and GPT-6 Luna (gpt-6-luna), with a 1M-token context window and new reasoning settings.';
  s.members.push({
    id: 'i-cl',
    kind: 'primary',
    domain: 'developers.openai.com',
    title: 'Released GPT-6 Sol',
    url: 'https://developers.openai.com/api/docs/changelog',
    snippet: entry,
  });
  s.item_ids = ['i-c', 'i-cl'];
  const its = [
    ...items(['c']),
    { id: 'i-cl', url: 'https://developers.openai.com/api/docs/changelog', snippet: entry, official_kind: 'changelog' },
  ];
  const http = fakeHttp({}); // the article isn't readable
  const select = {
    tiers: { big: [], worth: ['c'], lane: [], overflow: [], list: [] },
    cards: ['c'],
    placements: { c: { I: 4, R: 4 } },
  };
  const llm = fakeLlm(() => ({
    summary: 'S.',
    why_it_matters: 'W.',
    display_headline: 'D',
    supports_headline: true,
    drop: false,
  }));
  const out = await cardsStage.run(
    { llm, http, profile: PROFILE },
    { normalize: { items: its }, assemble: { stories: [s] }, judge: { judged: { c: judged('c') } }, select },
  );
  assert.equal(out.cards[0].source_url, 'https://developers.openai.com/api/docs/changelog');
  assert.ok(llm.requests[0].user.includes(entry));
  assert.deepEqual(
    http.log.map((r) => r.url),
    ['https://news.com/c'],
    'the changelog page is not fetched',
  );
});

test('cards: two links to one paper (HF papers and arXiv) are read once, not requested twice', async () => {
  const s = story('p');
  s.members = [
    {
      id: 'i-p',
      kind: 'paper',
      domain: 'huggingface.co',
      title: 'Paper',
      url: 'https://huggingface.co/papers/2609.12345',
      snippet: 'Abstract.',
    },
    {
      id: 'i-q',
      kind: 'paper',
      domain: 'arxiv.org',
      title: 'Paper',
      url: 'https://arxiv.org/abs/2609.12345',
      snippet: 'Abstract.',
    },
  ];
  s.primary = { url: 'https://huggingface.co/papers/2609.12345', class: 'paper', domain: 'huggingface.co' };
  s.item_ids = s.members.map((m) => m.id);
  const http = createHttp({ mode: 'replay', dir: path.join(os.tmpdir(), 'mb-cards-no-recording') }); // the real client: a repeated label throws
  const select = {
    tiers: { big: [], worth: ['p'], lane: [], overflow: [], list: [] },
    cards: ['p'],
    placements: { p: { I: 4, R: 4 } },
  };
  const llm = fakeLlm(() => ({
    summary: 'S.',
    why_it_matters: 'W.',
    display_headline: 'D',
    supports_headline: false,
    drop: false,
  }));
  const out = await cardsStage.run(
    { llm, http, profile: PROFILE },
    {
      normalize: { items: s.members.map((m) => ({ id: m.id, url: m.url, snippet: m.snippet, official_kind: null })) },
      assemble: { stories: [s] },
      judge: { judged: { p: judged('p') } },
      select,
    },
  );
  assert.equal(out.cards[0].text_read, false);
  assert.equal(http.log.length, 1);
});

// ---- run status (§7.5, gate 6) ---------------------------------------------------------------

const fetch = (f = {}) => ({
  items: [{}],
  health: [
    { source: 'hn', ok: true },
    { source: 'openrouter', ok: true },
    {
      source: 'labwatch',
      ok: true,
      subfeeds: [
        { id: 'openai_changelog', ok: true },
        { id: 'claude_release_notes', ok: true },
        { id: 'openai_news_rss', ok: false },
      ],
    },
  ],
  ...f,
});

test('status: ok; 0 items or a failed judge is failed; fallbacks, caps and impaired release detection are degraded', () => {
  assert.equal(runStatus({ fetch: fetch() }).status, 'ok', 'a failed RSS feed is not a failed changelog');
  assert.equal(runStatus({ fetch: fetch({ items: [] }) }).status, 'failed');
  assert.equal(
    runStatus({ fetch: fetch(), judge: { flags: [{ level: 'failed', code: 'judge_failed', text: 'x' }] } }).status,
    'failed',
  );
  assert.equal(
    runStatus({ fetch: fetch(), group: { flags: [{ level: 'degraded', code: 'group_fallback', text: 'x' }] } }).status,
    'degraded',
  );
  assert.equal(runStatus({ fetch: fetch() }, [{ error: 'cap_calls (30 per run)' }]).status, 'degraded');
  const noOr = fetch();
  noOr.health[1].ok = false;
  assert.deepEqual(
    runStatus({ fetch: noOr }).reasons.map((r) => r.code),
    ['release_detection'],
  );
});
