// Stage 2: AINews issues -> separate events (docs/DESIGN.md §3.2 step 1), one bulk call per
// issue. The model names links by their [n] number in the issue text, so every kept link
// really appears in the issue. Each event becomes a `social` item; its links become its URL
// and aliases, so it merges with other items about the same thing.

import { AINEWS, LLM } from '../config.mjs';
import { makeItem } from '../lib/item.mjs';
import { fill, promptSchema, promptText } from '../lib/prompts.mjs';
import { truncate } from '../lib/text.mjs';

/** One issue item -> { items, error }. */
export async function extractIssue(llm, issue) {
  const links = issue.extra.links ?? [];
  const res = await llm.call({
    stage: 'extract', role: 'bulk', thinkingLevel: LLM.thinking.extract,
    system: fill(promptText('ainews'), { max_events: AINEWS.maxEvents }),
    user: `ISSUE: ${issue.title} (${issue.published_at?.slice(0, 10) ?? 'undated'})\n\n${issue.extra.text ?? ''}`,
    schema: promptSchema('ainews'),
  });
  if (!res.ok) return { items: [], error: res.error };
  const slug = issue.id.replace(/^ainews:/, '');
  const items = [];
  let leads = 0;
  for (const [n, ev] of (res.json.events ?? []).slice(0, AINEWS.maxEvents).entries()) {
    const urls = [...new Set((ev.links ?? []).filter((k) => Number.isInteger(k) && k >= 1 && k <= links.length).map((k) => links[k - 1]))];
    const prominence = ev.prominence === 'lead' && leads++ > 0 ? 'featured' : ev.prominence; // at most one lead
    try {
      items.push(makeItem({
        id: `ainews:${slug}:e${n + 1}`, source: 'ainews', family: 'social',
        title: truncate(ev.title, 200), snippet: ev.summary,
        // Without a link of its own, an event points at the issue, which all its events share: not a key.
        url: urls[0] ?? issue.url, aliases: urls.slice(1),
        published_at: issue.published_at, first_seen_at: issue.first_seen_at,
        engagement: { prominence, position: n + 1 },
        extra: { issue: issue.id, issue_url: issue.url, shared_page: !urls.length },
      }));
    } catch { /* an empty title: skip the event */ }
  }
  return { items, error: null };
}

export default {
  name: 'extract',
  llm: true,
  async run(ctx, { fetch }) {
    const issues = fetch.items.filter((i) => i.extra?.needs_extraction);
    const items = fetch.items.filter((i) => !i.extra?.needs_extraction);
    const notices = [];
    const per = [];
    for (const issue of issues) {
      const r = await extractIssue(ctx.llm, issue);
      per.push({ issue: issue.id, events: r.items.length, error: r.error });
      if (r.error) notices.push({ source: 'ainews', level: 'warn', code: 'extract_failed', text: `AINews extraction failed for "${issue.title}" (${r.error}); its events are missing today` });
      items.push(...r.items);
    }
    return { items, issues: per, notices };
  },
};
