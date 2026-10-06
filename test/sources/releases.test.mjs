import { test } from 'node:test';
import assert from 'node:assert/strict';
import hfOrgs, { cleanReadme, orgsOf, repoFacts } from '../../engine/sources/hf_orgs.mjs';
import openrouter from '../../engine/sources/openrouter.mjs';
import { VENDORS } from '../../engine/config.mjs';
import { loadState, openSeen } from '../../engine/lib/state.mjs';
import { fixture, runAdapter } from '../helpers.mjs';

const NOW = '2026-09-23T16:00:00Z'; // bootstrap cut: listed after 2026-09-21T16:00Z
const orBodies = () => ({ openrouter_models: fixture('openrouter', 'openrouter_models.json') });

test('openrouter: first run records everything as seen and emits only recent listings', async () => {
  const state = loadState(null);
  const out = await runAdapter(openrouter, { stream: 'openrouter', now: NOW, state, bodies: orBodies() });
  assert.equal(out.parsed, 6);
  assert.deepEqual(out.items.map((i) => i.id).sort(), [
    'or:cohere/command-a-plus',
    'or:openai/gpt-6-sol',
    'or:stealth/space-bunny-alpha',
  ]);
  assert.match(out.notes[0], /^bootstrap/);
  const seen = openSeen(state, 'openrouter');
  assert.equal(seen.bootstrap, false);
  assert.ok(seen.has('qwen/qwen3.8-27b'), 'old models are recorded even though not emitted');
  assert.ok(
    !seen.has('openai/gpt-6-sol:batch') && !seen.has('~openai/gpt-latest'),
    'variants and aliases are not models',
  );
});

test('openrouter: later runs emit only ids not seen before, whatever their listing date', async () => {
  const state = loadState(null);
  const seen = openSeen(state, 'openrouter');
  for (const id of ['openai/gpt-6-sol', 'cohere/command-a-plus', 'stealth/space-bunny-alpha']) seen.add(id);
  const out = await runAdapter(openrouter, { stream: 'openrouter', now: NOW, state, bodies: orBodies() });
  assert.deepEqual(
    out.items.map((i) => i.id),
    ['or:qwen/qwen3.8-27b'],
    'first seen today even though listed 9/15',
  );
  const q = out.items[0];
  assert.equal(q.vendor, 'qwen');
  assert.equal(q.official_kind, 'model_catalog');
  assert.deepEqual(
    q.aliases,
    ['https://huggingface.co/Qwen/Qwen3.8-27B'],
    'the HF repo becomes an alias, so it can merge with the HF org item',
  );
  assert.deepEqual(q.model_ids, ['qwen/qwen3.8-27b', 'qwen/qwen3.8-27b-20260915']);
  assert.equal(q.extra.listed_at, '2026-09-15T00:00:00.000Z');
  assert.equal(out.newest_entry_at, '2026-09-23T14:50:00.000Z');
});

test('openrouter: vendor mapping uses config prefixes and keeps unknown prefixes', async () => {
  const out = await runAdapter(openrouter, { stream: 'openrouter', now: NOW, bodies: orBodies() });
  const byId = Object.fromEntries(out.items.map((i) => [i.id, i.vendor]));
  assert.equal(byId['or:openai/gpt-6-sol'], 'openai');
  assert.equal(byId['or:stealth/space-bunny-alpha'], 'stealth');
});

test('openrouter: a mass of new ids at once is treated as catalog churn', async () => {
  const many = {
    data: Array.from({ length: 45 }, (_, i) => ({ id: `acme/model-${i}`, name: `Acme ${i}`, created: 1780000000 })),
  };
  const state = loadState(null);
  openSeen(state, 'openrouter').add('something/else');
  const out = await runAdapter(openrouter, {
    stream: 'openrouter',
    now: NOW,
    state,
    bodies: { openrouter_models: JSON.stringify(many) },
  });
  assert.equal(out.items.length, 0, 'none were listed recently');
  assert.equal(out.notices[0].code, 'catalog_churn');
});

test('openrouter: a model listed only as a :free variant is caught under its base id', async () => {
  const catalog = {
    data: [
      { id: 'openai/gpt-6-sol', name: 'OpenAI: GPT-6 Sol', created: 1790000000 },
      { id: 'openai/gpt-6-sol:batch', name: 'OpenAI: GPT-6 Sol (batch)', created: 1790000000 },
      { id: 'cohere/north-mini-code:free', name: 'Cohere: North Mini Code (free)', created: 1790000000 },
    ],
  };
  const state = loadState(null);
  openSeen(state, 'openrouter').add('openai/gpt-6-sol');
  const out = await runAdapter(openrouter, {
    stream: 'openrouter',
    now: NOW,
    state,
    bodies: { openrouter_models: JSON.stringify(catalog) },
  });
  assert.deepEqual(
    out.items.map((i) => i.id),
    ['or:cohere/north-mini-code'],
  );
  assert.ok(openSeen(state, 'openrouter').has('cohere/north-mini-code'));
});

const QWEN_NOW = '2026-09-25T00:00:00Z'; // bootstrap cut: created after 2026-09-23T00:00Z

test('hf_orgs: in a full 100-repo list, an old repo sliding in at the tail is not a release; a repo made public inside the range is', async () => {
  const repo = (n, day) => ({
    id: `Qwen/r${n}`,
    createdAt: new Date(Date.UTC(2026, 8, 20) - day * 864e5).toISOString(),
    likes: 0,
  });
  const all = Array.from({ length: 101 }, (_, n) => repo(n, n)); // r0 newest ... r100 oldest
  const state = loadState(null);
  const seen = openSeen(state, 'hf_org:Qwen');
  for (const m of all.slice(0, 100)) seen.add(m.id);
  const run = (list) =>
    runAdapter(hfOrgs, { stream: 'hf_orgs', now: QWEN_NOW, state, bodies: { hf_org_Qwen: JSON.stringify(list) } });
  const removed = await run([...all.slice(0, 50), ...all.slice(51, 101)]); // r50 deleted, so r100 slides in
  assert.deepEqual(removed.items, []);
  const flipped = await run([...all.slice(0, 60), { ...repo('flip', 60.5), id: 'Qwen/flip' }, ...all.slice(60, 99)]);
  assert.deepEqual(
    flipped.items.map((i) => i.id),
    ['hf:Qwen/flip'],
  );
});

test('hf_orgs: the org list comes from config vendors', () => {
  const orgs = orgsOf(VENDORS).map((o) => o.org);
  assert.equal(orgs.length, 27);
  assert.ok(orgs.includes('Qwen') && orgs.includes('XiaomiMiMo') && orgs.includes('meta-llama'));
});

test('hf_orgs: bootstrap emits only recent repos, drops repacks, and fetches README snippets', async () => {
  const state = loadState(null);
  const out = await runAdapter(hfOrgs, {
    stream: 'hf_orgs',
    now: QWEN_NOW,
    state,
    bodies: {
      hf_org_Qwen: fixture('hf_orgs', 'hf_org_Qwen.json'),
      'hf_readme_Qwen_Qwen3.8-Flash-Next': fixture('hf_orgs', 'readme_flash_next.md'),
    },
  });
  assert.equal(out.parsed, 4, 'only the Qwen list answers in this fixture');
  assert.deepEqual(
    out.items.map((i) => i.id),
    ['hf:Qwen/Qwen3.8-Flash-Next'],
  );
  const it = out.items[0];
  assert.equal(it.vendor, 'qwen');
  assert.equal(it.official_kind, 'weights');
  assert.equal(it.engagement.likes, 120);
  assert.match(it.snippet, /fastest open-weights model, with a 1M context/);
  assert.match(it.snippet, /MMLU-Pro \| 84\.1/);
  assert.ok(!/license|\[!NOTE\]|shields\.io/.test(it.snippet), 'front matter, admonitions and badges are stripped');
  assert.ok(
    openSeen(state, 'hf_org:Qwen').has('Qwen/Qwen3.8-Flash-Next-GGUF'),
    'repacks are recorded as seen so they never resurface',
  );
});

test('hf_orgs: after bootstrap, a repo created weeks ago but new to the list is emitted (made public today)', async () => {
  const state = loadState(null);
  const seen = openSeen(state, 'hf_org:Qwen');
  for (const id of ['Qwen/Qwen3.8-Flash-Next', 'Qwen/Qwen3.8-Flash-Next-GGUF', 'Qwen/Qwen-Image-2.1']) seen.add(id);
  const out = await runAdapter(hfOrgs, {
    stream: 'hf_orgs',
    now: QWEN_NOW,
    state,
    bodies: { hf_org_Qwen: fixture('hf_orgs', 'hf_org_Qwen.json') },
  });
  assert.deepEqual(
    out.items.map((i) => i.id),
    ['hf:Qwen/Qwen3.8-Max-Open'],
  );
  assert.equal(
    out.items[0].snippet,
    '[text-generation · 1 downloads]',
    'README missing in replay is fine (optional request): the list facts remain',
  );
  assert.ok(out.requests.some((r) => r.label === 'hf_readme_Qwen_Qwen3.8-Max-Open' && r.optional));
});

test("hf_orgs repoFacts: weights from a task, library or weight-file tag; another org's base model makes a derivative", () => {
  assert.deepEqual(
    repoFacts({ id: 'inclusionAI/AI-Transparency', tags: ['documentation', 'transparency', 'en', 'zh', 'region:us'] }),
    { has_weights: false, derived_from: null },
  );
  assert.deepEqual(
    repoFacts({
      id: 'inclusionAI/Qwen3.8-27B-singprobe',
      tags: ['safetensors', 'base_model:Qwen/Qwen3.8-27B', 'base_model:finetune:Qwen/Qwen3.8-27B'],
    }),
    { has_weights: true, derived_from: 'finetune of Qwen/Qwen3.8-27B' },
  );
  assert.equal(
    repoFacts({
      id: 'Qwen/Qwen3.8-27B',
      pipeline_tag: 'text-generation',
      tags: ['base_model:finetune:Qwen/Qwen3.8-27B-Base'],
    }).derived_from,
    null,
    "a lab's own base model is not a derivative",
  );
});

test('cleanReadme keeps intro and first table, and copes with empty input', () => {
  assert.equal(cleanReadme(''), null);
  const s = cleanReadme('---\nlicense: mit\n---\n# Title\n\nHello **world**.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n');
  assert.equal(s, 'Title Hello world. Table: | a | b | / | 1 | 2 |');
});
