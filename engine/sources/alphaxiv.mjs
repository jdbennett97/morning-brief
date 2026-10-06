// alphaXiv "Hot, 3 Days" (docs/DESIGN.md §4 stream 5, research family): what researchers are
// reading, including lab research that isn't on arXiv (those have slug ids, not arXiv ids).
// Undocumented internal API behind Cloudflare, so it fails soft.

const ARXIV_ID = /^\d{4}\.\d{4,5}$/;

export default {
  name: 'alphaxiv',
  async fetch(ctx) {
    const url = `https://api.alphaxiv.org/papers/v3/feed?pageNum=0&pageSize=${ctx.conf.pageSize}&sort=Hot&interval=3%20Days`;
    const res = await ctx.http.get(url, { label: 'alphaxiv_hot', as: 'json' });
    const papers = res.ok ? (res.json.papers ?? []) : [];
    const items = papers
      .filter((p) => p.universal_paper_id && p.title)
      .map((p, i) => ({
        id: `ax:${p.universal_paper_id}`,
        title: p.title,
        url: `https://www.alphaxiv.org/abs/${p.universal_paper_id}`,
        snippet: p.abstract ?? null,
        published_at: null, // a trending list, not a publication feed
        engagement: {
          likes: p.metrics?.public_total_votes ?? 0,
          visits: p.metrics?.visits_count?.all ?? 0,
          rank: i + 1,
        },
        extra: {
          arxiv_id: ARXIV_ID.test(p.universal_paper_id) ? p.universal_paper_id : null,
          orgs: (p.organization_info ?? []).map((o) => o.name).filter(Boolean),
          github_url: p.github_url ?? null,
          github_stars: p.github_stars ?? null,
          publication_date: p.publication_date ?? null,
        },
      }));
    return { items, parsed: papers.length, newest_entry_at: null };
  },
};
