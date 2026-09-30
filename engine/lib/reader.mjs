// The reader step (docs/DESIGN.md D8): predict the reader's own rating (must / want / meh / no) of
// every judged story from taste.md, seeing what the labeling page shows (headline, source, date,
// snippet), and pick the day's top cards. One call to the judge model; select places everything
// below Big news by it. The judge's importance still decides Big news.

import fs from 'node:fs';
import { READER } from '../config.mjs';
import { fill, promptSchema, promptText, shortHash } from './prompts.mjs';
import { truncate } from './text.mjs';

const LABELS = new Set(['must', 'want', 'meh', 'no']);

/** taste.md without its # comment lines. */
export const tasteText = (raw) => raw.split('\n').filter((l) => !l.startsWith('#')).join('\n').trim();

/** One story as the reader sees it. */
function storyLine(sid, s) {
  const date = (s.earliest_published_at ?? '').slice(5, 10);
  const snippet = truncate(s.members?.find((m) => m.snippet)?.snippet?.replace(/\s+/g, ' '), 220);
  return `[${sid}] ${truncate(s.primary?.title ?? s.headline, 200)} — ${s.primary?.domain ?? '?'}${date ? ` ${date}` : ''}${snippet ? ` — ${snippet}` : ''}`;
}

/**
 * stories: the judged stories (in the judge's seeded order). Returns { labels: { story_id: { label,
 * reason } }, top: [story_id], version, rated, of, bad, error } and never throws.
 */
export async function readerPass(llm, stories, { edition, taste = fs.readFileSync(READER.tastePath, 'utf8') } = {}) {
  const system = fill(promptText('reader'), { taste: tasteText(taste), top: READER.top });
  const version = shortHash(system, JSON.stringify(promptSchema('reader')));
  const sids = new Map(stories.map((s, i) => [`S${String(i + 1).padStart(3, '0')}`, s]));
  const out = { labels: {}, top: [], version, rated: 0, of: sids.size, bad: 0, error: null };
  if (!sids.size) return out;
  const user = `RUN DATE: ${edition}\nSTORIES (${sids.size}):\n${[...sids].map(([sid, s]) => storyLine(sid, s)).join('\n')}`;
  const res = await llm.call({
    stage: 'reader', role: 'judge', system, user, schema: promptSchema('reader'), thinkingLevel: READER.thinking,
    maxOutputTokens: 16_000, expectOutputTokens: 40 * sids.size + 1000,
  });
  if (!res.ok) return { ...out, error: res.error };
  for (const r of res.json.stories ?? []) {
    const s = sids.get(r.story_id);
    if (!s || !LABELS.has(r.label) || out.labels[s.story_id]) { out.bad++; continue; }
    out.labels[s.story_id] = { label: r.label, reason: truncate(r.reason ?? '', 160) };
  }
  out.rated = Object.keys(out.labels).length;
  out.top = [...new Set((res.json.top ?? []).map((sid) => sids.get(sid)?.story_id).filter((id) => ['must', 'want'].includes(out.labels[id]?.label)))].slice(0, READER.top);
  return out;
}
