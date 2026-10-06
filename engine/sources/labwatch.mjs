// Lab Watch lite (docs/DESIGN.md §4 stream 8, official): lab changelogs, three lab RSS feeds and
// Anthropic's sitemap, each diffed against its own seen-set. One stream with per-feed health.
//
// Entries beyond conf.maxNewPerFeed stay un-seen, so they come out on the next run instead of
// being lost. On a feed's first run (bootstrap) only entries dated within bootstrapHours are
// emitted. Entries are keyed by their text, so a lab editing an old entry changes its key: an
// unseen entry whose own date is over EDIT_SLACK_DAYS old is recorded as seen but not emitted.
// Changelog entries share their page URL, so they carry extra.shared_page and
// normalization does not key them by URL (otherwise one changelog would become one story).

import { createHash } from 'node:crypto';
import { parseFeed, parseSitemap } from '../lib/feed.mjs';
import { decodeEntities, stripHtml, truncate } from '../lib/text.mjs';
import { monthNumber } from '../lib/time.mjs';

const sha = (s, n = 10) => createHash('sha1').update(s).digest('hex').slice(0, n);
const EDIT_SLACK_DAYS = 7; // changelog entries are often posted a day or two after their heading date

/** An entry's own date: its dated heading, or the end of its month heading. A sitemap lastmod is only an edit time. */
function ownDate(e) {
  if (e.date) return new Date(e.date);
  if (!e.month) return null;
  const m = new Date(e.month);
  return new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + 1, 1));
}

// ---- helpers ---------------------------------------------------------------------------

/** Markdown to one line of plain text: links to their text, no emphasis/code marks or bullets. */
export function mdText(s) {
  return stripHtml(
    String(s ?? '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/^\s*[-*]\s+/gm, '')
      .replace(/\\([*_`])/g, (_, c) => String.fromCharCode(0xe000 + '*_`'.indexOf(c))) // escaped marks are literal: hide them
      .replace(/\*\*|__|`|(?<!\w)[*_]|[*_](?!\w)/g, '') // emphasis and code marks, not underscores inside words
      .replace(/[-]/g, (c) => '*_`'[c.charCodeAt(0) - 0xe000]),
  );
}

function firstSentence(s, max = 200) {
  const t = mdText(s);
  const m = /^(.{20,}?[.!?])(\s|$)/.exec(t);
  return truncate(m ? m[1] : t, max);
}

// A model id keeps a digit once any date suffix is removed; beta flags like
// `cache-diagnosis-2026-04-07` or `antigravity-preview-09-2026` don't.
const looksLikeModel = (id) => /\d/.test(id.replace(/-(\d{4}-\d{2}-\d{2}|\d{2}-\d{4}|\d{8})$/, ''));

/** Model ids an entry names: `backticked-ids`, and OpenAI-style "Model: id" tags. */
export function modelIdsIn(text) {
  const ids = new Set();
  for (const m of String(text).matchAll(/`([a-z][a-z0-9]*(?:[-.][a-z0-9]+)+)`/gi)) ids.add(m[1].toLowerCase());
  for (const m of String(text).matchAll(/\bModel:\s*([a-z][a-z0-9.-]*\d[a-z0-9.-]*)/gi)) ids.add(m[1].toLowerCase());
  return [...ids].filter(looksLikeModel);
}

/** "September 24, 2026" or "Sep 22" (with the year from a parent heading) -> ISO date, else null. */
export function headingDate(text, contextYear = null) {
  const m = /\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:,\s*(\d{4}))?\b/.exec(text);
  if (!m) return null;
  const month = monthNumber(m[1]);
  const year = Number(m[3] ?? contextYear);
  if (!month || !year) return null;
  return new Date(Date.UTC(year, month - 1, Number(m[2]))).toISOString();
}

function headings(lines) {
  return lines
    .map((l, i) => {
      const m = /^(#{1,6})\s+(.*)$/.exec(l);
      return m ? { i, level: m[1].length, text: m[2].trim() } : null;
    })
    .filter(Boolean);
}

// ---- per-format parsers: text -> [{ key, title, text, date, url?, modelIds }] --------------

/** A month-only heading ("September") as the first of that month, the most recent such month up to `now`. */
function monthStart(text, now) {
  const m = /^([A-Za-z]{3,9})(?:,?\s*(\d{4}))?$/.exec(text.trim());
  const month = m && monthNumber(m[1]);
  if (!month) return null;
  let year = Number(m[2] ?? now.getUTCFullYear());
  if (!m[2] && month > now.getUTCMonth() + 1) year -= 1;
  return new Date(Date.UTC(year, month - 1, 1)).toISOString();
}

export function parseMdEntries(md, level, now = new Date()) {
  const lines = String(md).split(/\r?\n/);
  const hs = headings(lines);
  const out = [];
  hs.forEach((h, n) => {
    if (h.level !== level) return;
    const end = hs.slice(n + 1).find((x) => x.level <= level)?.i ?? lines.length;
    const parent = [...hs.slice(0, n)].reverse().find((x) => x.level < level)?.text ?? '';
    const body = lines
      .slice(h.i + 1, end)
      .join('\n')
      .trim();
    const year = (/\b(\d{4})\b/.exec(parent) ?? [])[1] ?? null;
    const date = headingDate(h.text, year);
    const month = date ? null : monthStart(parent, now); // xAI: entries under "## September"
    // "Feature · Model: gpt-6-sol · API: …" tag lines carry model ids but make poor titles.
    const isTagLine = (l) => /·/.test(l) || /^(Feature|Update|Fix|Deprecation|Retirement|Model|API)$/.test(l.trim());
    const prose = body
      .split('\n')
      .filter((l) => l.trim() && !isTagLine(l))
      .join(' ');
    out.push({
      key: sha(`${parent}|${h.text}|${body.slice(0, 200)}`),
      title: date ? firstSentence(prose || h.text) : truncate(`${mdText(h.text)}: ${firstSentence(prose)}`, 220),
      text: mdText(body),
      date,
      month,
      modelIds: modelIdsIn(`${h.text} ${body}`),
    });
  });
  return out;
}

export function parseMdDateBullets(md, level) {
  const lines = String(md).split(/\r?\n/);
  const hs = headings(lines);
  const out = [];
  hs.forEach((h, n) => {
    if (h.level !== level) return;
    const date = headingDate(h.text);
    if (!date) return;
    const end = hs.slice(n + 1).find((x) => x.level <= level)?.i ?? lines.length;
    const bullets = [];
    for (const l of lines.slice(h.i + 1, end)) {
      if (/^[-*]\s+/.test(l)) bullets.push(l);
      else if (bullets.length && l.trim()) bullets[bullets.length - 1] += `\n${l}`;
    }
    const chunks = bullets.length ? bullets : [lines.slice(h.i + 1, end).join('\n')];
    for (const c of chunks.filter((x) => x.trim())) {
      out.push({
        key: sha(`${h.text}|${c.slice(0, 200)}`),
        title: firstSentence(c),
        text: mdText(c),
        date,
        modelIds: modelIdsIn(c),
      });
    }
  });
  return out;
}

export function parseZaiUpdates(md) {
  return [...String(md).matchAll(/<Update\s+label="([^"]+)"\s+description="([^"]*)"\s*>([\s\S]*?)<\/Update>/g)].map(
    (m) => {
      const name = m[2].trim();
      const d = /^(\d{4}-\d{2}-\d{2})$/.exec(m[1].trim());
      return {
        key: sha(`${m[1]}|${name}|${m[3].slice(0, 200)}`),
        title: truncate(`${name}: ${firstSentence(m[3])}`, 220),
        text: mdText(m[3]),
        date: d ? new Date(`${d[1]}T00:00:00Z`).toISOString() : null,
        modelIds: [...new Set([name.toLowerCase().replace(/\s+/g, '-'), ...modelIdsIn(m[3])])].filter((x) =>
          /\d/.test(x),
        ),
      };
    },
  );
}

export function parseDeepseekDates(html, page) {
  const art = /<article[\s\S]*?<\/article>/i.exec(html)?.[0] ?? html;
  const out = [];
  let date = null;
  const re = /<h([23])([^>]*)>([\s\S]*?)<\/h\1>/gi;
  const marks = [...art.matchAll(re)];
  marks.forEach((m, n) => {
    const anchor = (/\bid="([^"]+)"/.exec(m[2]) ?? [])[1];
    const text = stripHtml(m[3])
      .replace(/\u200B/g, '')
      .trim();
    if (m[1] === '2') {
      const d = /Date:\s*(\d{4}-\d{2}-\d{2})/.exec(text);
      date = d ? new Date(`${d[1]}T00:00:00Z`).toISOString() : null;
      return;
    }
    const body = art.slice(m.index + m[0].length, marks[n + 1]?.index ?? art.length);
    const name = text.replace(/\s+(Release|Update)$/i, '');
    out.push({
      key: sha(`${date}|${text}`),
      title: text,
      text: truncate(stripHtml(body), 600),
      date,
      url: anchor ? `${page}#${anchor}` : page,
      modelIds: [
        ...new Set([
          /\d/.test(name) ? name.toLowerCase().replace(/\s+/g, '-') : null,
          ...modelIdsIn(decodeEntities(body)),
        ]),
      ].filter(Boolean),
    });
  });
  return out;
}

// ---- adapter ---------------------------------------------------------------------------

async function readFeed(ctx, feed) {
  const res = await ctx.http.get(feed.url, { label: `lab_${feed.id}` });
  if (!res.ok) return { error: res.error, entries: [] };
  try {
    switch (feed.parse ?? feed.type) {
      case 'md-entries':
        return { entries: parseMdEntries(res.body, feed.level, ctx.now) };
      case 'md-date-bullets':
        return { entries: parseMdDateBullets(res.body, feed.level) };
      case 'zai-updates':
        return { entries: parseZaiUpdates(res.body) };
      case 'deepseek-dates':
        return { entries: parseDeepseekDates(res.body, feed.page) };
      case 'rss':
        return {
          entries: parseFeed(res.body)
            .filter((e) => e.link && e.title)
            .map((e) => ({
              key: e.id ?? e.link,
              title: e.title,
              text: stripHtml(e.summary ?? ''),
              url: e.link,
              date: e.published ? new Date(e.published).toISOString() : null,
              modelIds: [],
              kind: 'lab_post',
            })),
        };
      case 'sitemap':
        return {
          entries: parseSitemap(res.body)
            .filter((u) => u.loc && !u.index && !(feed.skip && feed.skip.test(new URL(u.loc).pathname)))
            .map((u) => ({
              key: u.loc,
              title: null,
              text: '',
              url: u.loc,
              date: null,
              lastmod: u.lastmod ? new Date(u.lastmod).toISOString() : null,
              modelIds: [],
              kind: 'lab_post',
            })),
        };
      default:
        throw new Error(`unknown parse ${feed.parse ?? feed.type}`);
    }
  } catch (e) {
    return { error: `parse: ${e.message}`, entries: [] };
  }
}

/** Title for a new sitemap URL: the page's <title> when fetched, else its slug in words. */
async function pageTitle(ctx, feed, url) {
  const res = await ctx.http.get(url, { label: `lab_${feed.id}_title_${sha(url, 8)}`, optional: true });
  const t = res.ok
    ? stripHtml((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(res.body) ?? [])[1] ?? '').replace(
        /\s*[|\\-]\s*Anthropic\s*$/i,
        '',
      )
    : '';
  if (t) return t;
  const slug = new URL(url).pathname.split('/').filter(Boolean).pop() ?? url;
  return slug.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase());
}

export default {
  name: 'labwatch',
  async fetch(ctx) {
    const recentCut = ctx.now.getTime() - ctx.bootstrapHours * 3600e3;
    const editCut = ctx.now.getTime() - EDIT_SLACK_DAYS * 864e5;
    const results = await Promise.all(ctx.conf.feeds.map((f) => readFeed(ctx, f)));
    const items = [];
    const subfeeds = [];
    const notes = [];
    const titles = []; // every dated entry up to now, so select can tell when a model was first named (§3.6)
    for (const [n, feed] of ctx.conf.feeds.entries()) {
      const { entries, error } = results[n];
      const sf = {
        id: feed.id,
        ok: !error && entries.length > 0,
        error: error ?? (entries.length ? null : 'empty_parse'),
        parsed: entries.length,
        emitted: 0,
        newest_entry_at: null,
        maxStalenessDays: feed.maxStalenessDays,
      };
      subfeeds.push(sf);
      if (!entries.length) continue;
      for (const e of entries)
        if (e.date && e.title && new Date(e.date) <= ctx.now)
          titles.push({ text: [e.title, ...e.modelIds].join(' '), at: e.date, feed: feed.id });
      const when = (e) => e.date ?? e.month ?? e.lastmod;
      const dates = entries.map(when).filter(Boolean).sort();
      sf.newest_entry_at = dates.at(-1) ?? null;

      const seen = ctx.seen(`lab:${feed.id}`);
      let fresh = entries.filter((e) => !seen.has(e.key));
      if (seen.bootstrap) {
        fresh = fresh.filter((e) => e.date && new Date(e.date).getTime() >= recentCut && new Date(e.date) <= ctx.now);
      } else {
        const edited = fresh.filter((e) => ownDate(e)?.getTime() < editCut);
        if (edited.length) notes.push(`${feed.id}: ${edited.length} old entries changed text; recorded, not emitted`);
        fresh = fresh.filter((e) => !edited.includes(e));
      }
      fresh.sort((a, b) => String(when(b) ?? '').localeCompare(String(when(a) ?? '')));
      const take = fresh.slice(0, ctx.conf.maxNewPerFeed);
      if (fresh.length > take.length)
        notes.push(`${feed.id}: ${fresh.length} new entries; ${fresh.length - take.length} held for the next run`);
      const held = new Set(fresh.slice(take.length).map((e) => e.key));
      // Record everything as seen except entries held back by the cap (they come out next run).
      for (const e of entries) if (!held.has(e.key)) seen.add(e.key);
      if (seen.bootstrap) sf.bootstrap = true;

      for (const e of take) {
        const kind = e.kind ?? 'changelog';
        const title = e.title ?? (feed.type === 'sitemap' ? await pageTitle(ctx, feed, e.url) : null);
        if (!title) continue;
        items.push({
          id: `lab:${feed.id}:${sha(e.key)}`,
          official_kind: kind,
          vendor: feed.vendor,
          title,
          url: e.url ?? feed.page ?? feed.url,
          snippet: truncate(e.text, 400) || null,
          published_at: e.date,
          model_ids: e.modelIds,
          // Changelog entries share one page (anchors are dropped when URLs are canonicalized).
          extra: {
            feed: feed.id,
            lastmod: e.lastmod ?? null,
            month: e.month ?? null,
            shared_page: feed.type === 'markdown' || feed.type === 'html',
          },
        });
        sf.emitted++;
      }
    }
    const boot = subfeeds.filter((s) => s.bootstrap);
    if (boot.length)
      notes.push(
        `bootstrap for ${boot.length} feeds (${boot.reduce((s, f) => s + f.parsed, 0)} entries recorded); only entries dated in the last ${ctx.bootstrapHours} h are emitted`,
      );
    return {
      items,
      parsed: subfeeds.reduce((s, f) => s + f.parsed, 0),
      newest_entry_at: null,
      subfeeds,
      notes,
      titles,
    };
  },
};
