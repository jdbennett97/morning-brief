import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadLabels, nearest, similarRatings, storyText, textOfStory } from '../../engine/lib/taste.mjs';
import { fakeLlm } from '../helpers.mjs';

// Toy vectors by topic: model launches, chips, physics.
const vectorOf = (t) => (/opus|gpt|gemini/i.test(t) ? [1, 0.1, 0] : /chip|nvidia/i.test(t) ? [0, 1, 0.1] : [0.1, 0, 1]);
const label = (day, rating, title) => ({ day, sid: `${day}:${title}`, label: rating, title, text: storyText(title, '') });

test('nearest: the most similar labels above the threshold, best first, at most k', () => {
  const labels = [label('2026-09-22', 'want', 'a'), label('2026-09-22', 'meh', 'b'), label('2026-09-22', 'no', 'c')];
  const [n] = nearest([[1, 0]], [[0.9, 0.1], [1, 0], [0, 1]], labels, { k: 2, minSim: 0.5 });
  assert.deepEqual(n.map((x) => x.label), ['meh', 'want']);
  assert.deepEqual(nearest([[1, 0]], [[0, 1]], labels.slice(2), { k: 3, minSim: 0.5 }), [[]]);
});

test('similarRatings uses only labels from earlier days, and cached texts are not embedded again', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'taste-'));
  const labels = [label('2026-09-22', 'want', 'Anthropic releases Opus 5.5'), label('2026-09-24', 'meh', 'NVIDIA chip roadmap'), label('2026-09-25', 'must', 'OpenAI launches GPT-6')];
  const llm = fakeLlm(() => ({}), vectorOf);
  const texts = ['Google launches Gemini 4', 'A new chip from NVIDIA', 'Gravity seems holographic'];
  const r = await similarRatings(llm, texts, labels, '2026-09-25', { cacheDir, minSim: 0.9 });
  assert.equal(r.pool, 2, "9/25's own label is not used on 9/25");
  assert.equal(r.lines.get(0), 'want "Anthropic releases Opus 5.5" (09-22)');
  assert.equal(r.lines.get(1), 'meh "NVIDIA chip roadmap" (09-24)');
  assert.equal(r.lines.has(2), false, 'nothing similar enough');
  assert.equal(llm.embeds[0].length, 5);
  await similarRatings(llm, texts, labels, '2026-09-25', { cacheDir, minSim: 0.9 });
  assert.equal(llm.embeds.length, 1, 'the second run reads the cache');
  const none = await similarRatings(llm, texts, labels, '2026-09-22', { cacheDir });
  assert.equal(none.lines.size, 0);
  assert.equal(llm.embeds.length, 1, 'no earlier labels: nothing is embedded');
});

test("loadLabels joins each label with the snippet you saw and leaves out links you couldn't open", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'labels-'));
  fs.mkdirSync(path.join(dir, 'batches'));
  fs.writeFileSync(path.join(dir, 'batches', '2026-09-25.json'), JSON.stringify({ stories: [{ sid: 's1', snippet: 'What happened.' }, { sid: 's2', snippet: '' }] }));
  fs.writeFileSync(path.join(dir, 'labels.jsonl'), [
    { day: '2026-09-25', sid: 's1', label: 'want', title: 'Story one', blocked: false },
    { day: '2026-09-25', sid: 's2', label: 'no', title: 'Paywalled', blocked: true },
  ].map((l) => JSON.stringify(l)).join('\n'));
  assert.deepEqual(loadLabels(dir), [{ day: '2026-09-25', sid: 's1', label: 'want', title: 'Story one', text: 'Story one\nWhat happened.' }]);
  assert.deepEqual(loadLabels(path.join(dir, 'missing')), []);
  assert.equal(textOfStory({ headline: 'H', primary: { title: 'Story one' }, members: [{ snippet: 'What   happened.' }] }), 'Story one\nWhat happened.');
});
