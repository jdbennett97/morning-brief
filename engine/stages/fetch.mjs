// Stage 1: run every source adapter in isolation and record its health (docs/DESIGN.md §3.1).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BOOTSTRAP_HOURS, REPACK_RE, SOURCE_TIMEOUT_MS, STREAMS, VENDORS } from '../config.mjs';
import { makeItem } from '../lib/item.mjs';
import { openSeen } from '../lib/state.mjs';
import { isWeekend } from '../lib/time.mjs';

const SOURCES_DIR = fileURLToPath(new URL('../sources/', import.meta.url));
const DAY_MS = 864e5;

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })])
    .finally(() => clearTimeout(timer));
}

function staleness(now, newest, maxDays) {
  if (!maxDays || !newest) return false;
  return (now - new Date(newest)) / DAY_MS > maxDays;
}

async function runSource(ctx, name) {
  const conf = STREAMS[name];
  const notices = [];
  const health = {
    source: name, family: conf.family, ok: false, error: null, parsed: 0, emitted: 0,
    expected: null, ms: 0, newest_entry_at: null, stale: false, notes: [], requests: [],
  };
  const file = path.join(SOURCES_DIR, `${name}.mjs`);
  if (!fs.existsSync(file)) {
    health.error = 'not_built';
    return { items: [], health, notices };
  }

  const weekend = isWeekend(ctx.now);
  const sctx = {
    edition: ctx.edition, now: ctx.now, since: ctx.since, replay: ctx.replay, weekend,
    conf, vendors: VENDORS, repackRe: REPACK_RE, bootstrapHours: BOOTSTRAP_HOURS,
    http: ctx.http.forSource(name),
    seen: (key) => openSeen(ctx.state, key),
    deferred: ctx.state.deferred, // { [key]: [...] } entries held back by per-feed caps
    notice: (level, code, text) => notices.push({ source: name, level, code, text }),
  };

  const t0 = Date.now();
  const items = [];
  try {
    const adapter = (await import(pathToFileURL(file).href)).default;
    const out = await withTimeout(adapter.fetch(sctx), SOURCE_TIMEOUT_MS, `timed out after ${SOURCE_TIMEOUT_MS / 1000} s`);
    const { items: raw = [], ...h } = out ?? {};
    Object.assign(health, h, { notes: [...(h.notes ?? [])] });
    for (const it of raw) {
      try {
        items.push(makeItem({ first_seen_at: ctx.now.toISOString(), source: name, family: conf.family, ...it }));
      } catch (e) {
        health.notes.push(`dropped invalid item: ${e.message}`);
      }
    }
  } catch (e) {
    health.error = e.message;
  }
  health.ms = Date.now() - t0;
  health.emitted = items.length;
  health.requests = ctx.http.log.filter((r) => r.source === name)
    .map(({ label, status, error, optional, ms }) => ({ label, status, error, optional, ms }));
  notices.push(...assessHealth(health, conf, ctx.now, weekend));
  return { items, health, notices };
}

/**
 * Decide a source's health from what it parsed and which requests failed, and flag stale
 * sources and feeds. Mutates `health` (ok, error, expected, stale, notes); returns notices.
 * ok means: no error, and a plausible number of entries parsed (before filtering or diffing).
 */
export function assessHealth(health, conf, now, weekend) {
  const name = health.source;
  const notices = [];
  const exp = conf.expected ?? { min: 1, max: Infinity };
  const min = weekend && exp.weekendMin != null ? exp.weekendMin : exp.min;
  health.expected = { min, max: exp.max };
  const required = (health.requests ?? []).filter((r) => !r.optional);
  const failed = required.filter((r) => r.error);
  if (!health.error && required.length && failed.length === required.length) health.error = `all requests failed (${failed[0].error})`;
  if (!health.error && health.parsed === 0 && min > 0) health.error = 'empty_parse';
  if (!health.error && health.parsed < min) health.error = `below_expected (${health.parsed} < ${min})`;
  if (health.parsed > exp.max) health.notes.push(`above expected (${health.parsed} > ${exp.max})`);
  if (failed.length && !health.error) health.notes.push(`${failed.length} of ${required.length} requests failed: ${failed.map((r) => `${r.label} ${r.error}`).join('; ')}`);
  health.ok = !health.error;

  health.stale = staleness(now, health.newest_entry_at, conf.maxStalenessDays);
  if (health.stale) notices.push({ source: name, level: 'warn', code: 'stale', text: `${name}: newest entry is from ${health.newest_entry_at.slice(0, 10)}, older than ${conf.maxStalenessDays} days` });
  for (const sf of health.subfeeds ?? []) { // e.g. Lab Watch feeds, each with its own cadence
    sf.stale = staleness(now, sf.newest_entry_at, sf.maxStalenessDays);
    if (sf.stale) notices.push({ source: name, level: 'warn', code: 'stale', text: `${name}/${sf.id}: newest entry is from ${sf.newest_entry_at.slice(0, 10)}, older than ${sf.maxStalenessDays} days` });
    if (sf.error) notices.push({ source: name, level: 'warn', code: 'subfeed_failed', text: `${name}/${sf.id}: ${sf.error}` });
  }
  if (!health.ok) notices.push({ source: name, level: 'warn', code: 'source_failed', text: `${name}: ${health.error}` });
  return notices;
}

export default {
  name: 'fetch',
  async run(ctx) {
    const names = Object.keys(STREAMS).filter((n) => !ctx.only || ctx.only.includes(n));
    const results = await Promise.all(names.map((n) => runSource(ctx, n)));
    return {
      edition: ctx.edition,
      now: ctx.now.toISOString(),
      since: ctx.since.toISOString(),
      replay: ctx.replay,
      items: results.flatMap((r) => r.items),
      health: results.map((r) => r.health),
      notices: results.flatMap((r) => r.notices),
    };
  },
};
