import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeItem } from '../../engine/lib/item.mjs';
import { normalize } from '../../engine/stages/normalize.mjs';
import { renderReport } from '../../engine/stages/report.mjs';

test('report: streams, a failing source, a stale feed notice, the funnel and merged units', () => {
  const items = [
    makeItem({ id: 'hn:1', source: 'hn', family: 'community', title: 'Court upholds blacklisting', url: 'https://www.cnbc.com/story', discussion_url: 'https://news.ycombinator.com/item?id=1', engagement: { points: 250, comments: 190 } }),
    makeItem({ id: 'tm:260925p10', source: 'techmeme', family: 'coverage', title: 'A federal appeals court upholds DOD\'s Anthropic blacklisting', url: 'https://www.cnbc.com/story', engagement: { outlets: 19 } }),
    makeItem({ id: 'or:openai/gpt-6-sol', source: 'openrouter', family: 'official', vendor: 'openai', official_kind: 'model_catalog', title: 'OpenAI: GPT-6 Sol', url: 'https://openrouter.ai/openai/gpt-6-sol', model_ids: ['openai/gpt-6-sol'] }),
  ];
  const fetch = {
    edition: '2026-09-25', now: '2026-09-25T18:34:00.000Z', since: '2026-09-24T06:34:00.000Z', replay: true, items,
    health: [
      { source: 'hn', ok: true, parsed: 89, emitted: 1, ms: 40, newest_entry_at: '2026-09-25T16:04:04Z', notes: [], error: null },
      { source: 'alphaxiv', ok: false, parsed: 0, emitted: 0, ms: 30, newest_entry_at: null, notes: [], error: 'all requests failed (HTTP 403)' },
      { source: 'labwatch', ok: true, parsed: 10, emitted: 0, ms: 90, notes: [], error: null, subfeeds: [{ id: 'zai_release_notes', ok: true, stale: true, parsed: 17, emitted: 0, newest_entry_at: '2026-06-01T00:00:00Z', error: null }] },
    ],
    notices: [{ level: 'warn', code: 'stale', text: 'labwatch/zai_release_notes: newest entry is from 2026-06-01, older than 60 days' }],
  };
  const md = renderReport({}, { fetch, normalize: normalize(items) });
  assert.match(md, /2 of 3 streams ok/);
  assert.match(md, /\| alphaxiv \| \*\*NO\*\* \| 0 \| 0 \| 30 \|  \| all requests failed \(HTTP 403\) \|/);
  assert.match(md, /\| zai_release_notes \| ok \(stale\) \|/);
  assert.match(md, /\[warn\] labwatch\/zai_release_notes: newest entry is from 2026-06-01/);
  assert.match(md, /3 items → 3 after the paper cut \(0 dropped\) → \*\*2 units\*\*/);
  assert.match(md, /\| openai \| openrouter \| OpenAI: GPT-6 Sol \| gpt-6 \|/);
  assert.match(md, /\| u1 \| community\+coverage \| hn, techmeme \| 2 \| HN 250 · TM 19 outlets \|/);
});
