// Engine state between runs (docs/DESIGN.md §6.3): seen-sets for diff sources, per-source
// health, entries deferred by per-feed caps, story memory (shown cards), listed overflow
// headlines, and what the watchlist showed (§3.11).
//
// A published run (--publish) keeps state in the store (lib/store.mjs), saved with each edition.
// Dev runs keep it in a folder, out/state/ by default (git-ignored). Either way it is written only
// when an edition is published or a dev run completes (§7.3). Replay runs never save.

import fs from 'node:fs';
import path from 'node:path';
import { normModel } from './canon.mjs';

const FILES = {
  seen: 'seen.json',
  health: 'source-health.json',
  deferred: 'deferred.json',
  stories: 'stories.json',
  listed: 'listed.json',
  watchlist: 'watchlist.json', // { session, edition, seen: { key: edition } } (§3.11)
};

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** The state from its saved documents ({ seen, health, deferred, stories, listed }; missing ones start empty). */
export function stateFromDocs(docs = {}, dir = null) {
  return {
    dir,
    seen: Object.fromEntries(Object.entries(docs.seen ?? {}).map(([k, v]) => [k, new Set(v)])),
    health: docs.health ?? {},
    deferred: docs.deferred ?? {},
    stories: docs.stories ?? {},
    listed: docs.listed ?? {},
    watchlist: docs.watchlist ?? {},
  };
}

/** The documents to save, with each seen-set as a sorted array. */
export function stateToDocs(state) {
  return {
    seen: Object.fromEntries(
      Object.keys(state.seen)
        .sort()
        .map((k) => [k, [...state.seen[k]].sort()]),
    ),
    health: state.health,
    deferred: state.deferred,
    stories: state.stories ?? {},
    listed: state.listed ?? {},
    watchlist: state.watchlist ?? {},
  };
}

export function loadState(dir) {
  const docs = dir
    ? Object.fromEntries(Object.entries(FILES).map(([name, file]) => [name, readJson(path.join(dir, file), {})]))
    : {};
  return stateFromDocs(docs, dir);
}

/**
 * A seen-set for one diff source (e.g. "openrouter", "hf_org:Qwen", "lab:openai_changelog").
 * `bootstrap` is true when this key had no seen-set before this run: the adapter should then
 * only emit entries with a trustworthy recent timestamp (config BOOTSTRAP_HOURS).
 */
export function openSeen(state, key) {
  const bootstrap = !state.seen[key];
  const set = state.seen[key] ?? (state.seen[key] = new Set());
  return {
    key,
    bootstrap,
    has: (id) => set.has(id),
    add: (id) => set.add(id),
    size: () => set.size,
  };
}

/** One record per line, sorted by key, so the file is easy to read and diff (stories.json, §7.3). */
const perLine = (obj) =>
  `{\n${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${JSON.stringify(obj[k])}`)
    .join(',\n')}\n}\n`;

export function saveState(state, dir = state.dir) {
  if (!dir) throw new Error('saveState needs a directory');
  fs.mkdirSync(dir, { recursive: true });
  const docs = stateToDocs(state);
  fs.writeFileSync(path.join(dir, FILES.seen), `${JSON.stringify(docs.seen, null, 1)}\n`);
  fs.writeFileSync(path.join(dir, FILES.health), `${JSON.stringify(docs.health, null, 1)}\n`);
  fs.writeFileSync(path.join(dir, FILES.deferred), `${JSON.stringify(docs.deferred, null, 1)}\n`);
  fs.writeFileSync(path.join(dir, FILES.stories), perLine(docs.stories));
  fs.writeFileSync(path.join(dir, FILES.listed), perLine(docs.listed));
  fs.writeFileSync(path.join(dir, FILES.watchlist), `${JSON.stringify(docs.watchlist, null, 1)}\n`);
}

/** Every model id the OpenRouter and HF org seen-sets know, normalized (for version bumps, §3.6). */
export function knownModelIds(state) {
  const out = new Set();
  for (const [key, set] of Object.entries(state.seen ?? {}))
    if (key === 'openrouter' || key.startsWith('hf_org:')) for (const id of set) out.add(normModel(id));
  return [...out].sort();
}
