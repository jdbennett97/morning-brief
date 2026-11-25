// Stage 1: run every source adapter in isolation and record its health (docs/DESIGN.md §3.1).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BOOTSTRAP_HOURS, REPACK_RE, SOURCE_TIMEOUT_MS, STREAMS, VENDORS } from '../config.mjs';
import { makeItem } from '../lib/item.mjs';
import { knownModels } from '../lib/models.mjs';
import { openSeen } from '../lib/state.mjs';
import { isWeekend } from '../lib/time.mjs';

const SOURCES_DIR = fileURLToPath(new URL('../sources/', import.meta.url));
const DAY_MS = 864e5;

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function runSource(ctx, name) {
  const conf = STREAMS[name];
  const notices = [];
  const health = {
    source: name,
    family: conf.family,
    ok: false,
    error: null,
    parsed: 0,
    emitted: 0,
    expected: null,
    ms: 0,
    newest_entry_at: null,
    stale: false,
    notes: [],
    requests: [],
  };
  const file = path.join(SOURCES_DIR, `${name}.mjs`);
  if (!fs.existsSync(file)) {
    health.error = 'not_built';
    return { items: [], health, notices };
  }

  const weekend = isWeekend(ctx.now);
  // Seen-set changes are staged and kept only if the adapter finishes: a source that times out or
  // throws loses its items, so it must not mark their entries seen (they come back next run).
  // After a timeout the adapter may still be running; its client then refuses new requests.
  const staged = {};
  let closed = false;
  const http = ctx.http.forSource(name);
  const sctx = {
    edition: ctx.edition,
    now: ctx.now,
    since: ctx.since,
    replay: ctx.replay,
    weekend,
    conf,
    vendors: VENDORS,
    repackRe: REPACK_RE,
    bootstrapHours: BOOTSTRAP_HOURS,
    http: {
      ...http,
      get: async (url, opts = {}) =>
        closed
          ? { ok: false, status: null, body: null, json: null, error: 'source_timeout', label: opts.label }
          : http.get(url, opts),
    },
    seen: (key) => {
      if (!staged[key] && ctx.state.seen[key]) staged[key] = new Set(ctx.state.seen[key]);
      return openSeen({ seen: staged }, key);
    },
    deferred: ctx.state.deferred, // { [key]: [...] } entries held back by per-feed caps
    notice: (level, code, text) => notices.push({ source: name, level, code, text }),
  };

  const t0 = Date.now();
  const items = [];
  let models = null;
  let titles = [];
  try {
    const adapter = (await import(pathToFileURL(file).href)).default;
    const out = await withTimeout(
      adapter.fetch(sctx),
      ctx.sourceTimeoutMs ?? SOURCE_TIMEOUT_MS,
      `timed out after ${(ctx.sourceTimeoutMs ?? SOURCE_TIMEOUT_MS) / 1000} s`,
    );
    const { items: raw = [], models: m = null, titles: t = [], ...h } = out ?? {};
    models = m;
    titles = t;
    Object.assign(health, h, { notes: [...(h.notes ?? [])] });
    for (const it of raw) {
      try {
        items.push(makeItem({ first_seen_at: ctx.now.toISOString(), source: name, family: conf.family, ...it }));
      } catch (e) {
        health.notes.push(`dropped invalid item: ${e.message}`);
      }
    }
    // A new, empty set (the source failed on its first run) is not kept, so the next run still bootstraps.
    for (const [k, set] of Object.entries(staged)) if (set.size || ctx.state.seen[k]) ctx.state.seen[k] = set;
  } catch (e) {
    closed = true;
    health.error = e.message;
  }
  health.ms = Date.now() - t0;
  health.emitted = items.length;
  health.requests = ctx.http.log
    .filter((r) => r.source === name)
    .map(({ label, status, error, optional, ms }) => ({ label, status, error, optional, ms }));
  notices.push(...assessHealth(health, conf, ctx.now, weekend, ctx.state.health[name]));
  ctx.state.health[name] = {
    last_ok: health.ok ? ctx.now.toISOString() : (ctx.state.health[name]?.last_ok ?? null),
    fail_streak: health.fail_streak,
    failing_since: health.failing_since,
    last_count: health.parsed,
    newest_entry_at: health.newest_entry_at ?? ctx.state.health[name]?.newest_entry_at ?? null,
  };
  return { items, health, notices, models, titles };
}

/**
 * Decide a source's health from what it parsed and which requests failed, and flag stale
 * sources and feeds. Mutates `health` (ok, error, expected, stale, notes, fail_streak,
 * failing_since); returns notices. `prev` is the source's record from state (source-health.json).
 * ok means: no error, and a plausible number of entries parsed (before filtering or diffing).
 * Every failed run gets a notice; after 2 in a row the source is *failing* (DESIGN §3.1).
 */
export function assessHealth(health, conf, now, weekend, prev = {}) {
  const name = health.source;
  const notices = [];
  const exp = conf.expected ?? { min: 1, max: Infinity };
  const min = weekend && exp.weekendMin != null ? exp.weekendMin : exp.min;
  health.expected = { min, max: exp.max };
  const required = (health.requests ?? []).filter((r) => !r.optional);
  const failed = required.filter((r) => r.error);
  const failedText = `${failed.length} of ${required.length} requests failed: ${failed.map((r) => `${r.label} ${r.error}`).join('; ')}`;
  if (!health.error && required.length && failed.length === required.length)
    health.error = `all requests failed (${failed[0].error})`;
  if (!health.error && failed.length && health.parsed < min) health.error = failedText; // the real cause, not "markup changed"
  if (!health.error && health.parsed === 0 && min > 0) health.error = 'empty_parse';
  if (!health.error && health.parsed < min) health.error = `below_expected (${health.parsed} < ${min})`;
  if (health.parsed > exp.max) health.notes.push(`above expected (${health.parsed} > ${exp.max})`);
  if (failed.length && !health.error) health.notes.push(failedText);
  health.ok = !health.error;
  health.fail_streak = health.ok ? 0 : (prev?.fail_streak ?? 0) + 1;
  health.failing_since = health.ok ? null : (prev?.failing_since ?? now.toISOString());

  const stale = (id, newest, maxDays, parsed) => {
    if (!maxDays || !parsed) return false;
    const text = newest
      ? `newest entry is from ${newest.slice(0, 10)}, older than ${maxDays} days`
      : 'no entry dates parsed (the date format may have changed)';
    if (newest && (now - new Date(newest)) / DAY_MS <= maxDays) return false;
    notices.push({ source: name, level: 'warn', code: 'stale', text: `${id}: ${text}` });
    return true;
  };
  health.stale = stale(name, health.newest_entry_at, conf.maxStalenessDays, health.parsed);
  for (const sf of health.subfeeds ?? []) {
    // e.g. Lab Watch feeds, each with its own cadence
    sf.stale = stale(`${name}/${sf.id}`, sf.newest_entry_at, sf.maxStalenessDays, sf.parsed);
    if (sf.error)
      notices.push({ source: name, level: 'warn', code: 'subfeed_failed', text: `${name}/${sf.id}: ${sf.error}` });
  }
  if (!health.ok) {
    const since =
      health.fail_streak >= 2
        ? ` (failing since ${health.failing_since.slice(0, 10)}, ${health.fail_streak} runs in a row)`
        : '';
    notices.push({ source: name, level: 'warn', code: 'source_failed', text: `${name}: ${health.error}${since}` });
  }
  return notices;
}

export default {
  name: 'fetch',
  async run(ctx) {
    const names = Object.keys(STREAMS).filter((n) => !ctx.only || ctx.only.includes(n));
    const results = await Promise.all(names.map((n) => runSource(ctx, n)));
    // A stream taken out of STREAMS keeps no health record, so saved state never shows it as down.
    for (const n of Object.keys(ctx.state.health)) if (!STREAMS[n]) delete ctx.state.health[n];
    const items = results.flatMap((r) => r.items);
    // Saved with the outputs so a resumed run sees the same: model ids for version bumps, and when
    // each model and lab feed entry first appeared, for stale releases (§3.6).
    const known = knownModels(
      ctx.state,
      results.map((r) => r.models),
      items,
      ctx.now,
    );
    return {
      edition: ctx.edition,
      now: ctx.now.toISOString(),
      since: ctx.since.toISOString(),
      replay: ctx.replay,
      items,
      health: results.map((r) => r.health),
      notices: results.flatMap((r) => r.notices),
      known_model_ids: Object.keys(known).sort(),
      known_models: known,
      lab_titles: results.flatMap((r) => r.titles),
    };
  },
};
