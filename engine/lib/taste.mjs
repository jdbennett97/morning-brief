// Similar-story memory (docs/DESIGN.md D8): the judge sees how you rated the labeled stories most
// like each new one, so a rating steers similar stories from the next day on. Labels come from
// data/labels (the labeling page; later the site). Texts are embedded once and cached in
// TASTE.cacheDir; a run without the cache (CI) embeds them again.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LLM, TASTE } from '../config.mjs';
import { truncate } from './text.mjs';

/** The text a story is compared by: its title and snippet, as the labeling page shows them. */
export const storyText = (title, snippet) => [title, snippet].filter(Boolean).join('\n');

/** An assembled story's text, built the way tools/label.mjs builds the labeling page's. */
export const textOfStory = (s) => storyText(truncate(s.primary?.title ?? s.headline, 200), truncate(s.members?.find((m) => m.snippet)?.snippet?.replace(/\s+/g, ' '), 220));

/**
 * Labeled stories with the text you saw: [{ day, sid, label, title, text }]. A label on a link
 * you couldn't open is left out, since the rating may be about the paywall.
 */
export function loadLabels(dir = TASTE.labelsDir) {
  const file = path.join(dir, 'labels.jsonl');
  if (!fs.existsSync(file)) return [];
  const batches = new Map();
  const snippetOf = (day, sid) => {
    if (!batches.has(day)) {
      const f = path.join(dir, 'batches', `${day}.json`);
      batches.set(day, new Map(fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')).stories.map((s) => [s.sid, s.snippet]) : []));
    }
    return batches.get(day).get(sid);
  };
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
    .filter((l) => l.label && !l.blocked)
    .map((l) => ({ day: l.day, sid: l.sid, label: l.label, title: l.title, text: storyText(l.title, snippetOf(l.day, l.sid)) }));
}

function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** For each story vector: the up-to-k labels most like it with similarity >= minSim, best first. */
export function nearest(storyVecs, labelVecs, labels, { k = TASTE.k, minSim = TASTE.minSim } = {}) {
  return storyVecs.map((v) => labelVecs.map((u, i) => ({ ...labels[i], sim: cosine(v, u) }))
    .filter((x) => x.sim >= minSim).sort((a, b) => b.sim - a.sim).slice(0, k));
}

/** Embeddings for `texts`, reusing cached ones: { vectors, embedded, error }. */
export async function embedAll(llm, texts, { cacheDir = TASTE.cacheDir, model = LLM.embed.model, dims = LLM.embed.dims } = {}) {
  const file = cacheDir ? path.join(cacheDir, `embeddings-${model}-${dims}.json`) : null;
  const cache = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const key = (t) => crypto.createHash('sha1').update(t).digest('hex').slice(0, 16);
  const todo = [...new Set(texts.filter((t) => !cache[key(t)]))];
  if (todo.length) {
    const res = await llm.embed({ stage: 'taste', texts: todo, model, dims });
    if (!res.ok) return { vectors: null, embedded: 0, error: res.error };
    todo.forEach((t, i) => { cache[key(t)] = res.vectors[i].map((x) => Number(x.toFixed(5))); });
    if (file) { fs.mkdirSync(cacheDir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(cache)); }
  }
  return { vectors: texts.map((t) => cache[key(t)]), embedded: todo.length, error: null };
}

/**
 * Your ratings of the stories most like each of `texts`, from labels of days before `edition`
 * (never the same day or later, so a replay of a labeled day can't see its own labels).
 * Returns { lines: Map index -> 'want "Title" (09-24); meh "…"', pool, error }.
 */
export async function similarRatings(llm, texts, labels, edition, opts = {}) {
  const pool = labels.filter((l) => l.day < edition);
  if (!pool.length || !texts.length) return { lines: new Map(), pool: pool.length, error: null };
  const { vectors, error } = await embedAll(llm, [...pool.map((l) => l.text), ...texts], opts);
  if (error) return { lines: new Map(), pool: pool.length, error };
  const near = nearest(vectors.slice(pool.length), vectors.slice(0, pool.length), pool, opts);
  const lines = new Map();
  near.forEach((n, i) => { if (n.length) lines.set(i, n.map((x) => `${x.label} "${truncate(x.title, 100)}" (${x.day.slice(5)})`).join('; ')); });
  return { lines, pool: pool.length, error: null };
}
