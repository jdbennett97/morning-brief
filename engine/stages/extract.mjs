// Stage 2: AINews issues -> separate events (docs/DESIGN.md §3.2 step 1). Each issue is cut into
// parts at its "## " section headings (at most AINEWS.partChars each), one bulk call per part:
// asked for a whole 30K-character issue at once, the model covered about 30% of its links and
// skipped whole sections (9/25). The model names links by their [n] number in the issue text, so
// every kept link really appears in the issue. An event two parts both report (they cite a link
// in common) becomes one. Each event becomes a `social` item; its links become its URL and
// aliases, so it merges with other items about the same thing. Image and CDN links are dropped.

import { AINEWS, LLM } from '../config.mjs';
import { makeItem } from '../lib/item.mjs';
import { fill, promptSchema, promptText } from '../lib/prompts.mjs';
import { truncate } from '../lib/text.mjs';

const CDN =
  /(^|\.)(i\.redd\.it|v\.redd\.it|preview\.redd\.it|pbs\.twimg\.com|video\.twimg\.com|substackcdn\.com|i\.imgur\.com|imgur\.com)$/;
const PROMINENCE = { mentioned: 0, featured: 1, lead: 2 };
const hostOf = (u) => {
  try {
    return new URL(u).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
};

/** The issue text in parts of at most `max` characters, cut at "## " headings (a longer section stays whole; a short tail joins the part before). */
export function issueParts(text, max = AINEWS.partChars) {
  const starts = [0, ...[...String(text ?? '').matchAll(/^## /gm)].map((m) => m.index).filter((i) => i > 0)];
  const parts = [];
  for (const [i, s] of starts.entries()) {
    const sec = text.slice(s, starts[i + 1] ?? text.length);
    if (parts.length && parts.at(-1).length + sec.length <= max) parts[parts.length - 1] += sec;
    else parts.push(sec);
  }
  if (parts.length > 1 && parts.at(-1).length < max / 4) parts[parts.length - 2] += parts.pop();
  return parts.filter((p) => p.trim());
}

/**
 * Events from several parts -> one list: an event citing a link another part's event cited is
 * the same event (its links join the first one's). Within a part the model decides. Matching
 * uses each event's own links only, so two events of one part never merge through a third.
 */
export function mergeParts(eventsByPart) {
  const out = [];
  for (const [part, events] of eventsByPart.entries()) {
    for (const ev of events) {
      const links = [...new Set(ev.links ?? [])];
      const same = out.find((m) => m.part !== part && links.some((l) => m.own.includes(l)));
      if (!same) {
        out.push({ ...ev, links, own: links, part });
        continue;
      }
      same.links = [...new Set([...same.links, ...links])].slice(0, 6);
      if (PROMINENCE[ev.prominence] > PROMINENCE[same.prominence]) same.prominence = ev.prominence;
    }
  }
  return out;
}

/** One issue item -> { items, error, answers }. */
export async function extractIssue(llm, issue) {
  const links = issue.extra.links ?? [];
  const parts = issueParts(issue.extra.text ?? '');
  const system = fill(promptText('ainews'), { max_events: AINEWS.maxEvents });
  const answers = [];
  const eventsByPart = [];
  let error = null;
  for (const [k, part] of parts.entries()) {
    const res = await llm.call({
      stage: 'extract',
      role: 'bulk',
      thinkingLevel: LLM.thinking.extract,
      system,
      schema: promptSchema('ainews'),
      user: `ISSUE: ${issue.title} (${issue.published_at?.slice(0, 10) ?? 'undated'})${parts.length > 1 ? `, part ${k + 1} of ${parts.length}` : ''}\n\n${part}`,
      maxOutputTokens: 65_536,
      expectOutputTokens: 8000,
    });
    answers.push(res.ok ? res.json : { error: res.error });
    if (!res.ok) {
      error ??= res.error;
      eventsByPart.push([]);
      continue;
    }
    eventsByPart.push(
      (res.json.events ?? []).slice(0, AINEWS.maxEvents).map((ev) => ({
        ...ev,
        links: (ev.links ?? []).filter(
          (n) => Number.isInteger(n) && n >= 1 && n <= links.length && !CDN.test(hostOf(links[n - 1])),
        ),
      })),
    );
  }
  const slug = issue.id.replace(/^ainews:/, '');
  const items = [];
  let leads = 0;
  for (const [n, ev] of mergeParts(eventsByPart).entries()) {
    const urls = [...new Set(ev.links.map((k) => links[k - 1]))];
    const prominence = ev.prominence === 'lead' && leads++ > 0 ? 'featured' : ev.prominence; // at most one lead
    try {
      items.push(
        makeItem({
          id: `ainews:${slug}:e${n + 1}`,
          source: 'ainews',
          family: 'social',
          title: truncate(ev.title, 200),
          snippet: ev.summary,
          // Without a link of its own, an event points at the issue, which all its events share: not a key.
          url: urls[0] ?? issue.url,
          aliases: urls.slice(1),
          published_at: issue.published_at,
          first_seen_at: issue.first_seen_at,
          engagement: { prominence, position: n + 1 },
          extra: { issue: issue.id, issue_url: issue.url, part: ev.part + 1, shared_page: !urls.length },
        }),
      );
    } catch {
      /* an empty title: skip the event */
    }
  }
  // Nothing extracted at all is a failure; a failed part only loses that part's events.
  return {
    items,
    error: items.length ? null : error,
    partial_error: items.length ? error : null,
    parts: parts.length,
    answers,
  };
}

export default {
  name: 'extract',
  llm: true,
  async run(ctx, { fetch }) {
    const issues = fetch.items.filter((i) => i.extra?.needs_extraction);
    const items = fetch.items.filter((i) => !i.extra?.needs_extraction);
    const notices = [];
    const per = [];
    const raw = {};
    for (const issue of issues) {
      const r = await extractIssue(ctx.llm, issue);
      per.push({ issue: issue.id, parts: r.parts, events: r.items.length, error: r.error ?? r.partial_error });
      raw[issue.id] = r.answers;
      if (r.error)
        notices.push({
          source: 'ainews',
          level: 'warn',
          code: 'extract_failed',
          text: `AINews extraction failed for "${issue.title}" (${r.error}); its events are missing today`,
        });
      else if (r.partial_error)
        notices.push({
          source: 'ainews',
          level: 'warn',
          code: 'extract_partial',
          text: `AINews extraction lost part of "${issue.title}" (${r.partial_error})`,
        });
      items.push(...r.items);
    }
    return { items, issues: per, notices, raw_answers: raw };
  },
};
