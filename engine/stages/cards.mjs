// Stage 8: write each card from the actual article (docs/DESIGN.md §3.7), one bulk call per card,
// one at a time, then the same summary for every story in the headline list (D8). The source
// text is the primary link's article, falling back to up to 2 other member URLs; changelog
// entries and catalog listings are their own text.
//
// `drop` (the text contradicts the headline or is about another event) is ignored for stories
// the vendor itself confirmed; a dropped Big story is kept with a notice; a dropped Worth card
// is replaced by the next Worth story; a dropped list story is left out. If the call fails, the
// judge's reason becomes the take and a member snippet the summary, with a notice.

import { CARDS, PROFILE_PATH } from '../config.mjs';
import { canon } from '../lib/canon.mjs';
import { readArticle, readPlan } from '../lib/extract.mjs';
import { loadProfile, profileText } from '../lib/profile.mjs';
import { promptSchema, promptText } from '../lib/prompts.mjs';
import { truncate } from '../lib/text.mjs';

const SELF_TEXT = new Set(['changelog', 'model_catalog']); // the entry or listing is the source
const HEADLINE_KINDS = new Set(['research', 'tool_or_repo', 'benchmark_eval']); // the card's own plain headline replaces the grouping headline

/** The source text for one story: { text, url, read } (read: fetched from the web). */
async function sourceText(story, items, http, cache) {
  const byUrl = new Map(items.map((i) => [canon(i.url), i]));
  const urls = [
    story.primary.url,
    ...story.members
      .filter((m) => m.kind !== 'discussion' && canon(m.url) !== canon(story.primary.url))
      .map((m) => m.url),
  ]
    .filter((u, i, a) => a.indexOf(u) === i)
    .slice(0, 1 + CARDS.fallbackUrls);
  for (const url of urls) {
    // A changelog entry or catalog listing is its own text: its page holds every other entry too.
    const own = byUrl.get(canon(url));
    if (own && SELF_TEXT.has(own.official_kind) && (own.snippet ?? '').length >= 80)
      return { text: own.snippet, url, read: true };
    const key = readPlan(url)?.url ?? url; // one request per page read: an HF papers link and its arXiv page are one paper
    if (!cache.has(key)) cache.set(key, await readArticle(http, url, CARDS.articleChars));
    const r = cache.get(key);
    if (r.ok) return { text: r.text, url, read: true };
  }
  return { text: null, url: null, read: false };
}

function cardUser(story, j, profile, src) {
  return [
    `READER PROFILE:\n${profileText(profile)}`,
    `STORY: ${story.headline}`,
    `EVENT: ${j.event_type}; importance ${j.importance}: ${j.importance_reason}`,
    j.followup_status === 'substantive_update'
      ? `UPDATE to a story shown ${story.memory.shown_date}: ${j.followup_new_info}`
      : null,
    'MEMBERS:',
    ...story.members
      .slice(0, 6)
      .map(
        (m) =>
          ` - ${m.domain}: "${truncate(m.title, 160)}"${m.snippet ? ` — ${truncate(m.snippet.replace(/\s+/g, ' '), 200)}` : ''}`,
      ),
    src.text
      ? `SOURCE TEXT (${src.url}):\n<<<\n${src.text}\n>>>`
      : 'SOURCE TEXT: none could be fetched. Write from the member snippets above, saying only what they say and never that details are missing, and set supports_headline to false.',
  ]
    .filter(Boolean)
    .join('\n');
}

export default {
  name: 'cards',
  llm: true,
  async run(ctx, { normalize, assemble, judge, select }) {
    if (judge.failed) return { cards: [], list: [], notices: [], dropped: [] };
    const profile = ctx.profile ?? loadProfile(PROFILE_PATH);
    const stories = new Map(assemble.stories.map((s) => [s.story_id, s]));
    const itemsById = new Map(normalize.items.map((i) => [i.id, i]));
    const cache = new Map();
    const notices = [];
    const dropped = [];
    // One story's source text and written text; `drop` only counts when the vendor didn't confirm the story.
    const write = async (id, stage) => {
      const s = stories.get(id);
      const j = judge.judged[id];
      const src = await sourceText(
        s,
        s.item_ids.map((x) => itemsById.get(x)),
        ctx.http,
        cache,
      );
      const res = await ctx.llm.call({
        stage,
        role: 'bulk',
        system: promptText('card'),
        user: cardUser(s, j, profile, src),
        schema: promptSchema('card'),
        maxOutputTokens: 4096,
        expectOutputTokens: 2000,
      });
      const card = res.ok ? res.json : null;
      const vendorConfirmed = s.official.artifacts.some((a) => a.vendor === s.vendor && a.kind !== 'openrouter_new');
      return {
        s,
        j,
        src,
        res,
        card,
        drop: Boolean(card?.drop) && !vendorConfirmed,
        headline:
          card && HEADLINE_KINDS.has(j.event_type) && card.display_headline ? card.display_headline : s.headline,
        summary: card?.summary ?? truncate(s.members.find((m) => m.snippet)?.snippet ?? '', 300) ?? '',
      };
    };
    const tierOf = (id) => (select.tiers.big.includes(id) ? 'big' : select.tiers.lane.includes(id) ? 'lane' : 'worth');
    const queue = [...select.cards];
    const spare = select.tiers.overflow.filter((id) => select.placements[id].overflowed); // next Worth stories, in order
    const cards = [];
    while (queue.length) {
      const id = queue.shift();
      const p = select.placements[id];
      const tier = tierOf(id);
      const { s, j, src, res, card, drop, headline, summary } = await write(id, 'cards');
      if (!res.ok)
        notices.push({
          source: 'cards',
          level: 'warn',
          code: 'card_failed',
          text: `Card for "${s.headline}" written from the judge's reason (${res.error})`,
        });
      if (drop) {
        if (tier === 'big')
          notices.push({
            source: 'cards',
            level: 'warn',
            code: 'big_card_mismatch',
            text: `The article for "${s.headline}" didn't match its headline; shown anyway`,
          });
        else {
          dropped.push({ story_id: id, tier, url: src.url });
          if (tier === 'worth' && spare.length) {
            // the next Worth story moves up, ahead of the lane
            const at = queue.findIndex((x) => tierOf(x) === 'lane');
            queue.splice(at < 0 ? queue.length : at, 0, spare.shift());
          }
          continue;
        }
      }
      cards.push({
        story_id: id,
        tier,
        headline,
        kind: j.event_type,
        summary,
        why_it_matters: card?.why_it_matters ?? j.importance_reason,
        primary: { url: s.primary.url, label: s.primary.domain, type: s.primary.class },
        links: s.also,
        signals_label: s.evidence.label,
        scores: { importance: p.I, relevance: p.R },
        followup:
          p.followup === 'substantive_update'
            ? { kind: j.followup_kind, new_info: j.followup_new_info, shown_date: s.memory.shown_date }
            : null,
        text_read: src.read,
        source_url: src.url,
        supports_headline: card?.supports_headline ?? null,
        error: res.ok ? null : res.error,
      });
    }
    // The headline list (D8): each story gets the same summary a card would, from its article. A
    // Worth story that moved up to replace a dropped card was written already: a card now, or dropped.
    const written = new Set([...cards, ...dropped].map((c) => c.story_id));
    const list = [];
    for (const id of (select.tiers.list ?? []).filter((x) => !written.has(x))) {
      const { s, j, src, res, card, drop, headline, summary } = await write(id, 'list');
      if (!res.ok)
        notices.push({
          source: 'cards',
          level: 'warn',
          code: 'list_summary_failed',
          text: `Summary for "${s.headline}" taken from a snippet (${res.error})`,
        });
      if (drop) {
        dropped.push({ story_id: id, tier: 'list', url: src.url });
        continue;
      }
      list.push({
        story_id: id,
        headline,
        kind: j.event_type,
        summary,
        primary: { url: s.primary.url, label: s.primary.domain, type: s.primary.class },
        cleared: select.placements[id].placement !== 'below',
        followup:
          select.placements[id].followup === 'substantive_update'
            ? { kind: j.followup_kind, new_info: j.followup_new_info, shown_date: s.memory.shown_date }
            : null,
        text_read: src.read,
        source_url: src.url,
        supports_headline: card?.supports_headline ?? null,
        error: res.ok ? null : res.error,
      });
    }
    return { cards, list, dropped, notices };
  },
};
