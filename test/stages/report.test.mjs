import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeItem } from '../../engine/lib/item.mjs';
import { normalize } from '../../engine/stages/normalize.mjs';
import { renderReport } from '../../engine/stages/report.mjs';

test('report (no LLM): status, streams, a failing source, a stale feed notice, the funnel and merged units', () => {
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
  const html = renderReport({}, { fetch, normalize: normalize(items) }, { status: 'degraded', reasons: [{ level: 'degraded', code: 'x', text: 'Only 2 of 3 streams worked today' }] });
  assert.match(html, /2 of 3 streams ok · status <b class="st-degraded">degraded<\/b>/);
  assert.match(html, /<td>alphaxiv<\/td><td><b>NO<\/b><\/td><td>0<\/td><td>0<\/td><td>30<\/td><td><\/td><td>all requests failed \(HTTP 403\)<\/td>/);
  assert.match(html, /<td>zai_release_notes<\/td><td>ok \(stale\)<\/td>/);
  assert.match(html, /\[warn\] labwatch\/zai_release_notes: newest entry is from 2026-06-01/);
  assert.match(html, /3 items fetched → 3 after the paper cut → 2 units/);
  assert.match(html, /<td>openai<\/td><td>openrouter<\/td><td>OpenAI: GPT-6 Sol<\/td><td>gpt-6<\/td>/);
  assert.match(html, /<td>u1<\/td><td>community\+coverage<\/td><td>hn, techmeme<\/td><td>2<\/td>/);
});
