// RSS 2.0, Atom and sitemap parsing on fast-xml-parser, flattened to one entry shape.

import { XMLParser } from 'fast-xml-parser';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  parseTagValue: false, // keep ids and dates as strings
  processEntities: true,
  htmlEntities: true,
  isArray: (name) => ['item', 'entry', 'link', 'category', 'url', 'sitemap'].includes(name),
});

const text = (v) => {
  if (v == null) return null;
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return text(v[0]);
  return v['#text'] ?? null;
};

function atomLink(links = []) {
  const alt = links.find((l) => !l['@_rel'] || l['@_rel'] === 'alternate') ?? links[0];
  return alt ? (alt['@_href'] ?? text(alt)) : null;
}

/**
 * Parse an RSS or Atom document.
 * Returns [{ id, title, link, published, updated, summary, content, categories }] with raw
 * strings (dates unparsed, HTML not stripped). Throws on a document that is neither.
 */
export function parseFeed(xml) {
  const doc = parser.parse(xml);
  if (doc.rss?.channel) {
    return (doc.rss.channel.item ?? []).map((i) => ({
      id: text(i.guid) ?? text(i.link?.[0] ?? i.link),
      title: text(i.title),
      link: text(i.link?.[0] ?? i.link),
      published: text(i.pubDate) ?? text(i['dc:date']),
      updated: null,
      summary: text(i.description),
      content: text(i['content:encoded']),
      categories: (i.category ?? []).map(text).filter(Boolean),
    }));
  }
  if (doc.feed) {
    return (doc.feed.entry ?? []).map((e) => ({
      id: text(e.id) ?? atomLink(e.link),
      title: text(e.title),
      link: atomLink(e.link),
      published: text(e.published),
      updated: text(e.updated),
      summary: text(e.summary),
      content: text(e.content),
      categories: (e.category ?? []).map((c) => c['@_term'] ?? text(c)).filter(Boolean),
    }));
  }
  throw new Error('not an RSS or Atom document');
}

/** Parse a sitemap: [{ loc, lastmod }]. A sitemap index returns its child sitemaps with `index: true`. */
export function parseSitemap(xml) {
  const doc = parser.parse(xml);
  if (doc.urlset) return (doc.urlset.url ?? []).map((u) => ({ loc: text(u.loc), lastmod: text(u.lastmod) }));
  if (doc.sitemapindex)
    return (doc.sitemapindex.sitemap ?? []).map((s) => ({ loc: text(s.loc), lastmod: text(s.lastmod), index: true }));
  throw new Error('not a sitemap');
}
