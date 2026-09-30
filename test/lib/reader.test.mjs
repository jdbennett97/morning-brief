import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readerPass, tasteText } from '../../engine/lib/reader.mjs';
import { fakeLlm } from '../helpers.mjs';

const story = (id, title) => ({ story_id: id, headline: title, primary: { title, domain: 'example.com' }, members: [{ snippet: `About ${title}.` }], earliest_published_at: '2026-09-24T10:00:00Z' });
const stories = [story('a', 'Agents find a new enzyme'), story('b', 'Chip deal'), story('c', 'Model X release')];

test('the reader sees each story as the labeling page shows it, with the taste file minus comments', async () => {
  const llm = fakeLlm(() => ({ stories: [], top: [] }));
  await readerPass(llm, stories, { edition: '2026-09-25', taste: '# comment line\nWant: agents.' });
  const req = llm.requests[0];
  assert.equal(req.stage, 'reader');
  assert.equal(req.role, 'judge');
  assert.match(req.system, /READER'S TASTE\n<<<\nWant: agents\.\n>>>/);
  assert.doesNotMatch(req.system, /comment line/);
  assert.match(req.user, /^\[S001\] Agents find a new enzyme — example\.com 09-24 — About Agents find a new enzyme\.$/m);
  assert.equal(tasteText('# a\nb\n# c\nd'), 'b\nd');
});

test('ratings map back to story ids; unknown ids, bad labels and repeats are dropped; top keeps only must/want', async () => {
  const llm = fakeLlm(() => ({
    stories: [
      { story_id: 'S001', label: 'want', reason: 'clever agent research' },
      { story_id: 'S002', label: 'meh', reason: 'chip deal' },
      { story_id: 'S002', label: 'want', reason: 'repeat' },
      { story_id: 'S009', label: 'want', reason: 'unknown id' },
      { story_id: 'S003', label: 'maybe', reason: 'bad label' },
    ],
    top: ['S002', 'S001', 'S009'],
  }));
  const r = await readerPass(llm, stories, { edition: '2026-09-25', taste: 'x' });
  assert.deepEqual(r.labels, { a: { label: 'want', reason: 'clever agent research' }, b: { label: 'meh', reason: 'chip deal' } });
  assert.deepEqual(r.top, ['a']);
  assert.deepEqual([r.rated, r.of, r.bad, r.error], [2, 3, 3, null]);
  assert.match(r.version, /^[0-9a-f]{8}$/);
  const failed = await readerPass(fakeLlm(() => ({ error: 'HTTP 500' })), stories, { edition: '2026-09-25', taste: 'x' });
  assert.deepEqual([failed.error, failed.rated], ['HTTP 500', 0]);
});
