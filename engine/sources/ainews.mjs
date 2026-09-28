// Latent Space AINews (docs/DESIGN.md §4 stream 3, social family): a daily recap of what AI
// Twitter, Reddit and Discord treated as big. The feed also carries podcasts and essays; only
// "[AINews]" issues inside the window count, at most conf.maxIssues.
//
// M0b emits each issue as one item. Turning an issue into its separate events needs an LLM
// (the format changes every issue) and lands in M0c; `extra.links` holds every link in the
// issue so that step can keep only links that really appear in it. The issue's links are NOT
// aliases: an issue covers many events and must not merge them into one unit.

import { parseFeed } from '../lib/feed.mjs';
import { decodeEntities, stripHtml, truncate } from '../lib/text.mjs';

const ISSUE = /^\[AINews\]/;

function links(html) {
  const out = new Set();
  for (const m of String(html ?? '').matchAll(/href="([^"]+)"/gi)) {
    const u = decodeEntities(m[1]);
    if (/^https?:\/\//.test(u) && !/latent\.space\/(subscribe|p\/[^/]+\/comments)|substack\.com\/(redirect|app-link)/.test(u)) out.add(u);
  }
  return [...out];
}

export default {
  name: 'ainews',
  async fetch(ctx) {
    const res = await ctx.http.get('https://www.latent.space/feed', { label: 'ainews' });
    if (!res.ok) return { items: [], parsed: 0 };
    const entries = parseFeed(res.body);
    const issues = entries.filter((e) => ISSUE.test(e.title ?? '') && e.link);
    const recent = issues
      .filter((e) => new Date(e.published) >= ctx.since)
      .sort((a, b) => new Date(b.published) - new Date(a.published))
      .slice(0, ctx.conf.maxIssues);
    const items = recent.map((e) => {
      const html = e.content ?? e.summary ?? '';
      const all = links(html);
      const slug = new URL(e.link).pathname.split('/').filter(Boolean).pop();
      return {
        id: `ainews:${slug}`,
        title: e.title,
        url: e.link,
        snippet: truncate(stripHtml(e.summary ?? html), 400),
        published_at: e.published,
        engagement: {},
        extra: { needs_extraction: true, chars: html.length, links: all, x_links: all.filter((u) => /^https?:\/\/(x|twitter)\.com\//.test(u)).length },
      };
    });
    const newest = issues.map((e) => new Date(e.published)).filter((d) => !Number.isNaN(d.getTime())).sort((a, b) => b - a)[0];
    // parsed counts issues only: if "[AINews]" issues vanish from the feed (a move, a renamed
    // title), the stream fails as empty_parse instead of staying ok on podcasts and essays.
    return { items, parsed: issues.length, newest_entry_at: newest?.toISOString() ?? null, notes: [`${issues.length} [AINews] issues in the feed, ${recent.length} in the window`] };
  },
};
