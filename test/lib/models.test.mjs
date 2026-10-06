import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firstSeen, knownModels, modelsNamed, titleIndex } from '../../engine/lib/models.mjs';

test('modelsNamed finds known ids as whole tokens, the longest match only, and ignores short ids', () => {
  const known = [
    'mimo-v2-6-pro',
    'mimo-v2-6-pro-rl',
    'gemini-3-8-flash',
    'gemini-3-8-flash-lite',
    'o3-pro',
    'claude-opus-5-5',
  ];
  assert.deepEqual(modelsNamed('Xiaomi releases MiMo-V2.6-Pro under MIT', known), ['mimo-v2-6-pro']);
  assert.deepEqual(modelsNamed('Gemini 3.8 Flash-Lite is out', known), ['gemini-3-8-flash-lite']);
  assert.deepEqual(modelsNamed('Claude Opus 5.5 tops SimpleBench', known), ['claude-opus-5-5']);
  assert.deepEqual(modelsNamed('Why o3-pro matters', ['o3']), [], 'ids under 6 characters never match prose');
});

test('firstSeen: the earliest of a listing and a dated lab feed entry; a name nothing lists is not known', () => {
  const known = { 'gemini-3-8-flash': { at: '2026-09-02T15:14:00Z' }, 'old-model-1': { at: null } };
  const titles = titleIndex([
    { text: 'Introducing Gemini 3.8 Live and 3.8 Live Extended Thinking', at: '2026-09-15T00:00:00Z' },
  ]);
  assert.deepEqual(firstSeen('gemini-3-8-live', known, titles), { at: '2026-09-15T00:00:00Z', known: true });
  assert.deepEqual(firstSeen('gemini-3-8-flash', known, titles), { at: '2026-09-02T15:14:00Z', known: true });
  assert.deepEqual(firstSeen('old-model-1', known, titles), { at: null, known: true }, 'listed before this run');
  assert.deepEqual(firstSeen('gpt-7', known, titles), { at: null, known: false });
});

test("knownModels: listing times from today's lists; a model new today counts from today; later listings are left out", () => {
  const state = { seen: { openrouter: new Set(['anthropic/claude-opus-5.5', 'x/old-model-1']) } };
  const lists = [
    {
      'anthropic/claude-opus-5.5': { at: '2026-09-22T16:32:00Z', vendor: 'anthropic' },
      'openai/gpt-7': { at: '2026-10-01T00:00:00Z', vendor: 'openai' },
    },
    { 'Qwen/Qwen3.8-27B': { at: '2026-08-01T00:00:00Z', vendor: 'qwen' } },
  ];
  const items = [
    {
      family: 'official',
      source: 'hf_orgs',
      model_ids: ['Qwen/Qwen3.8-27B'],
      first_seen_at: '2026-09-25T13:05:00.000Z',
    },
  ];
  const k = knownModels(state, lists, items, new Date('2026-09-25T13:05:00Z'));
  assert.deepEqual(k['claude-opus-5-5'], { at: '2026-09-22T16:32:00Z', vendor: 'anthropic' });
  assert.deepEqual(k['old-model-1'], { at: null, vendor: null });
  assert.equal(
    k['qwen3-8-27b'].at,
    '2026-09-25T13:05:00.000Z',
    'a repo created privately in August and public today is new today',
  );
  assert.ok(!k['gpt-7'], "listed after the run time (a backfill replays today's lists)");
});
