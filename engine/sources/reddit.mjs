// r/LocalLLaMA top-of-day RSS (docs/DESIGN.md §4 stream 9). The feed has no scores, so
// popularity is the rank in the list. Each post's "[link]" is either an outside article, the
// post itself (text posts), or a Reddit gallery/image.

import { parseFeed } from '../lib/feed.mjs';
import { stripHtml, truncate } from '../lib/text.mjs';

const REDDIT_HOST = /(^|\.)(reddit\.com|redd\.it)$/i;

function linkTarget(html) {
  const m = /<a href="([^"]+)">\[link\]<\/a>/.exec(html ?? '');
  return m ? m[1].replace(/&amp;/g, '&') : null;
}

function bodyText(html) {
  const body = String(html ?? '').split(/submitted by/i)[0]; // drop the "submitted by /u/x [link] [comments]" footer
  return truncate(stripHtml(body), 400);
}

export default {
  name: 'reddit',
  async fetch(ctx) {
    const sub = ctx.conf.subreddit;
    const res = await ctx.http.get(`https://www.reddit.com/r/${sub}/top/.rss?t=day`, {
      label: `reddit_${sub.toLowerCase()}`,
    });
    if (!res.ok) return { items: [], parsed: 0 };
    const entries = parseFeed(res.body);
    const items = entries
      .filter((e) => e.link && e.title)
      .map((e, i) => {
        const postId = String(e.id ?? '').replace(/^t3_/, '');
        const target = linkTarget(e.content);
        const external = target && !REDDIT_HOST.test(new URL(target).hostname) ? target : null;
        return {
          id: `reddit:${postId || e.link}`,
          title: e.title,
          url: external ?? e.link,
          discussion_url: e.link,
          snippet: bodyText(e.content) || null,
          published_at: e.published ?? e.updated,
          engagement: { rank: i + 1 },
          extra: { reddit_id: postId, subreddit: sub, link_post: Boolean(external) },
        };
      });
    const newest =
      entries
        .map((e) => e.published ?? e.updated)
        .filter(Boolean)
        .sort()
        .at(-1) ?? null;
    return { items, parsed: entries.length, newest_entry_at: newest };
  },
};
