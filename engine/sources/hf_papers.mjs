// Hugging Face Daily Papers (docs/DESIGN.md §4 stream 4, research family). Fetches today's and
// yesterday's lists (UTC dates, the probe's labels) and emits every paper with its upvotes and
// full abstract. The "upvotes >= 15 or also on alphaXiv, max 15" cut needs alphaXiv's list,
// so normalization applies it. Weekends have no papers, which the fetch stage expects.

import { utcDate } from '../lib/time.mjs';

export default {
  name: 'hf_papers',
  async fetch(ctx) {
    const days = [
      ['hf_papers_today', utcDate(ctx.now, 0)],
      ['hf_papers_yesterday', utcDate(ctx.now, 1)],
    ];
    const responses = await Promise.all(
      days.map(([label, date]) =>
        ctx.http.get(`https://huggingface.co/api/daily_papers?date=${date}`, { label, as: 'json' }),
      ),
    );
    const byId = new Map();
    for (const res of responses) {
      if (!res.ok || !Array.isArray(res.json)) continue;
      for (const e of res.json) {
        const p = e.paper ?? {};
        if (!p.id || byId.has(p.id)) continue;
        byId.set(p.id, {
          id: `hfp:${p.id}`,
          title: e.title ?? p.title,
          url: `https://huggingface.co/papers/${p.id}`,
          snippet: p.summary ?? e.summary ?? null,
          published_at: p.submittedOnDailyAt ?? null, // when it was surfaced on HF (date precision)
          engagement: { upvotes: p.upvotes ?? 0, comments: e.numComments ?? 0 },
          extra: {
            arxiv_id: p.id,
            github_repo: p.githubRepo ?? null,
            github_stars: p.githubStars ?? null,
            paper_published_at: p.publishedAt ?? null,
          },
        });
      }
    }
    const items = [...byId.values()];
    const newest =
      items
        .map((i) => i.published_at)
        .filter(Boolean)
        .sort()
        .at(-1) ?? null;
    return { items, parsed: items.length, newest_entry_at: newest };
  },
};
