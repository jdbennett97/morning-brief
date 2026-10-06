// Hacker News via Algolia (docs/DESIGN.md §4 stream 1): every story with >= minPoints in the
// window. No keyword filter; screening happens later.

import { stripHtml, truncate } from '../lib/text.mjs';

export default {
  name: 'hn',
  async fetch(ctx) {
    const since = Math.floor(ctx.since.getTime() / 1000);
    const url = `https://hn.algolia.com/api/v1/search_by_date?tags=story&numericFilters=created_at_i>${since},points>=${ctx.conf.minPoints}&hitsPerPage=1000`;
    const res = await ctx.http.get(url, { label: 'hn_algolia', as: 'json' });
    if (!res.ok) return { items: [], parsed: 0 };
    const hits = res.json.hits ?? [];
    const items = hits
      .filter((h) => h.objectID && h.title)
      .map((h) => {
        const discussion = `https://news.ycombinator.com/item?id=${h.objectID}`;
        return {
          id: `hn:${h.objectID}`,
          title: h.title,
          url: h.url || discussion,
          discussion_url: discussion,
          snippet: h.story_text ? truncate(stripHtml(h.story_text), 400) : null,
          published_at: h.created_at,
          engagement: { points: h.points ?? 0, comments: h.num_comments ?? 0 },
          extra: { hn_id: h.objectID, self_post: !h.url },
        };
      });
    const newest =
      hits
        .map((h) => h.created_at)
        .filter(Boolean)
        .sort()
        .at(-1) ?? null;
    return { items, parsed: hits.length, newest_entry_at: newest };
  },
};
