// Techmeme (docs/DESIGN.md §4 stream 2, coverage family).
//
// Homepage: items in "Top News", "More News" and "Earlier Picks", each in <DIV CLASS="itc2"
// ID="260925p10">. An item has a headline (A.ourh) and compact link lists ("More:", "Forums:",
// "X:", ...). The number of "More:" links is the press-breadth signal. Every item is its own
// story; related items in a Top News cluster keep the lead's id in extra.lead.
// River: every headline of the last few days, with US Eastern timestamps, so stories that
// have left the homepage still count as present (without an outlet count).
// Sponsor Posts, Newest (duplicates), podcasts and events are skipped.

import { decodeEntities, stripHtml, truncate } from '../lib/text.mjs';
import { monthNumber, zonedTimeToUtc } from '../lib/time.mjs';

const TZ = 'America/New_York';
const STORY_SECTIONS = new Set(['Top News', 'More News', 'Earlier Picks']);

const hrefs = (html) => [...html.matchAll(/<A\s+[^>]*HREF="([^"]+)"/gi)].map((m) => decodeEntities(m[1]));
const citeText = (html) => stripHtml((/<CITE>([\s\S]*?)<\/CITE>/i.exec(html) ?? [])[1] ?? '').replace(/\s*:\s*$/, '');

/** Split a page into { title, html } by its <H2> section headings. */
function sections(html) {
  const out = [];
  const re = /<H2[^>]*>([\s\S]*?)<\/H2>/gi;
  const marks = [...html.matchAll(re)];
  marks.forEach((m, i) => {
    const end = i + 1 < marks.length ? marks[i + 1].index : html.length;
    out.push({ title: stripHtml(m[1]), html: html.slice(m.index + m[0].length, end) });
  });
  return out;
}

export function parseHomepage(html) {
  const stories = [];
  for (const sec of sections(html).filter((s) => STORY_SECTIONS.has(s.title))) {
    // Top News groups items into clusters (<DIV CLASS="clus">: a lead item, then related items).
    // Each item has its own id, headline and link lists. The permalink anchors are not reliable
    // markers: Techmeme sometimes puts a cluster's anchors together at the top, in another order.
    for (const [ci, chunk] of sec.html.split(/<DIV CLASS="clus">/i).entries()) {
      const parts = chunk.split(/<DIV CLASS="itc2" ID="(\d{6}p\d+)">/i); // [pre, pml1, body1, pml2, body2, ...]
      let lead = null;
      for (let i = 1; i < parts.length; i += 2) {
        const [pml, body] = [parts[i], parts[i + 1]];
        const head = /<A CLASS="[^"]*\bourh\b[^"]*" HREF="([^"]+)">([\s\S]*?)<\/A>/i.exec(body);
        if (!head) continue;
        const cluster = ci > 0 ? ci : null; // chunk 0 is whatever comes before the first cluster
        if (cluster) lead ??= pml;
        const lists = {};
        for (const m of body.matchAll(
          /<SPAN CLASS="drhed">([^<:]+):<\/SPAN>(?:&nbsp;|\s)*<span class="bls">([\s\S]*?)<\/span>/gi,
        )) {
          (lists[m[1].trim()] ??= []).push(...hrefs(m[2]));
        }
        const dek = /<\/A>\s*<\/STRONG>(?:&nbsp;|\s)*&mdash;(?:&nbsp;|\s)*([\s\S]*?)<\/DIV>/i.exec(
          body.slice(head.index),
        );
        stories.push({
          pml,
          section: sec.title,
          url: decodeEntities(head[1]),
          title: stripHtml(head[2]),
          cite: citeText(body),
          snippet: dek ? truncate(stripHtml(dek[1]), 400) : null,
          cluster,
          lead: cluster && lead !== pml ? lead : null,
          more: [...new Set(lists.More ?? [])],
          forums: [...new Set(lists.Forums ?? [])],
          xPosts: [...new Set(lists.X ?? [])],
          socials: Object.fromEntries(
            Object.entries(lists)
              .filter(([k]) => !['More', 'Forums', 'X'].includes(k))
              .map(([k, v]) => [k, v.length]),
          ),
        });
      }
    }
  }
  return stories;
}

export function parseRiver(html) {
  const rows = [];
  for (const sec of sections(html)) {
    const d = /^([A-Za-z]+) (\d{1,2}), (\d{4})$/.exec(sec.title);
    if (!d) continue;
    const [year, month, day] = [Number(d[3]), monthNumber(d[1]), Number(d[2])];
    for (const m of sec.html.matchAll(/<tr class="ritem">([\s\S]*?)<\/tr>/gi)) {
      const row = m[1];
      const t = /(\d{1,2}):(\d{2})\s*([AP]M)/i.exec(row);
      const pml = (/pml="(\d{6}p\d+)"/.exec(row) ?? [])[1];
      const link = /<\/cite>(?:&nbsp;|\s)*<a href="([^"]+)">([\s\S]*?)<\/a>/i.exec(row);
      if (!t || !pml || !link) continue;
      let hour = Number(t[1]) % 12;
      if (t[3].toUpperCase() === 'PM') hour += 12;
      rows.push({
        pml,
        url: decodeEntities(link[1]),
        title: stripHtml(link[2]),
        cite: citeText(row),
        published_at: zonedTimeToUtc(year, month, day, hour, Number(t[2]), TZ).toISOString(),
      });
    }
  }
  return rows;
}

export default {
  name: 'techmeme',
  async fetch(ctx) {
    const [home, river] = await Promise.all([
      ctx.http.get('https://www.techmeme.com/', { label: 'techmeme_live' }),
      ctx.http.get('https://www.techmeme.com/river', { label: 'techmeme_river' }),
    ]);
    const stories = home.ok ? parseHomepage(home.body) : [];
    const rows = river.ok ? parseRiver(river.body) : [];
    const timeByPml = new Map(rows.map((r) => [r.pml, r.published_at]));
    const onHome = new Set(stories.map((s) => s.pml));

    const items = stories.map((s) => ({
      id: `tm:${s.pml}`,
      title: s.title,
      url: s.url,
      snippet: s.snippet,
      published_at: timeByPml.get(s.pml) ?? null,
      aliases: [...s.more, ...s.forums, ...s.xPosts],
      engagement: {
        outlets: s.more.length,
        x_posts: s.xPosts.length,
        forums: s.forums.length,
        ...(s.section === 'Top News' && s.cluster ? { rank: s.cluster } : {}), // the cluster's position
      },
      extra: {
        pml: s.pml,
        lead: s.lead,
        section: s.section,
        cite: s.cite,
        forum_urls: s.forums,
        socials: s.socials,
        permalink: `https://www.techmeme.com/${s.pml.slice(0, 6)}/${s.pml.slice(6)}#a${s.pml}`,
      },
    }));
    for (const r of rows) {
      if (onHome.has(r.pml) || new Date(r.published_at) < ctx.since) continue;
      items.push({
        id: `tm:${r.pml}`,
        title: r.title,
        url: r.url,
        published_at: r.published_at,
        engagement: {},
        extra: {
          pml: r.pml,
          section: 'River',
          cite: r.cite,
          permalink: `https://www.techmeme.com/${r.pml.slice(0, 6)}/${r.pml.slice(6)}#a${r.pml}`,
        },
      });
    }

    const subfeeds = [
      {
        id: 'homepage',
        ok: home.ok && stories.length > 0,
        error: home.ok ? (stories.length ? null : 'empty_parse') : home.error,
        parsed: stories.length,
        emitted: stories.length,
        newest_entry_at: null,
      },
      {
        id: 'river',
        ok: river.ok && rows.length > 0,
        error: river.ok ? (rows.length ? null : 'empty_parse') : river.error,
        parsed: rows.length,
        emitted: items.length - stories.length,
        newest_entry_at:
          rows
            .map((r) => r.published_at)
            .sort()
            .at(-1) ?? null,
      },
    ];
    return {
      items,
      // The homepage is the signal that matters; if it parses to nothing, the stream is broken.
      parsed: stories.length ? stories.length + rows.length : 0,
      newest_entry_at: subfeeds[1].newest_entry_at,
      subfeeds,
    };
  },
};
