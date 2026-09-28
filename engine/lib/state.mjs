// Engine state between runs (docs/DESIGN.md §6.3): seen-sets for diff sources, per-source
// health, and entries deferred by per-feed caps.
//
// M0b/M0c dev runs keep state in out/state/ (git-ignored). From M1 the published run uses
// data/state/, written only when an edition is published (§7.3). Replay runs never save.

import fs from 'node:fs';
import path from 'node:path';

const FILES = { seen: 'seen.json', health: 'source-health.json', deferred: 'deferred.json' };

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export function loadState(dir) {
  const seenRaw = dir ? readJson(path.join(dir, FILES.seen), {}) : {};
  return {
    dir,
    seen: Object.fromEntries(Object.entries(seenRaw).map(([k, v]) => [k, new Set(v)])),
    health: dir ? readJson(path.join(dir, FILES.health), {}) : {},
    deferred: dir ? readJson(path.join(dir, FILES.deferred), {}) : {},
  };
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

export function saveState(state, dir = state.dir) {
  if (!dir) throw new Error('saveState needs a directory');
  fs.mkdirSync(dir, { recursive: true });
  const seen = Object.fromEntries(Object.keys(state.seen).sort().map((k) => [k, [...state.seen[k]].sort()]));
  fs.writeFileSync(path.join(dir, FILES.seen), `${JSON.stringify(seen, null, 1)}\n`);
  fs.writeFileSync(path.join(dir, FILES.health), `${JSON.stringify(state.health, null, 1)}\n`);
  fs.writeFileSync(path.join(dir, FILES.deferred), `${JSON.stringify(state.deferred, null, 1)}\n`);
}
