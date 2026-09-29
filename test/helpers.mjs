// Test helpers: run a source adapter against fixture bodies, the way the fetch stage would.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOOTSTRAP_HOURS, REPACK_RE, STREAMS, VENDORS } from '../engine/config.mjs';
import { makeItem } from '../engine/lib/item.mjs';
import { loadState, openSeen } from '../engine/lib/state.mjs';

export const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));

export function fixture(...parts) {
  return fs.readFileSync(path.join(FIXTURES, ...parts), 'utf8');
}

/**
 * A fake http client serving `bodies` by label: { label: 'body' | { status, body } }.
 * Unknown labels return a replay_miss, like a real replay. Requests are logged on `.log`.
 */
export function fakeHttp(bodies) {
  const log = [];
  return {
    log,
    async get(url, { label, as = 'text', optional = false } = {}) {
      log.push({ label, url, optional });
      const b = bodies[label];
      if (b === undefined) return { ok: false, status: null, body: null, json: null, error: 'replay_miss', label };
      const { status = 200, body } = typeof b === 'string' ? { body: b } : b;
      if (status < 200 || status >= 300) return { ok: false, status, body: null, json: null, error: `HTTP ${status}`, label };
      if (as === 'json') {
        try { return { ok: true, status, body, json: JSON.parse(body), error: null, label }; } catch (e) { return { ok: false, status, body: null, json: null, error: `bad_json: ${e.message}`, label }; }
      }
      return { ok: true, status, body, json: null, error: null, label };
    },
  };
}

/**
 * A fake LLM client with the real client's interface. `handler(req)` returns the parsed JSON
 * answer, or { error } to fail the call. Calls are logged on `.log` and `.requests`.
 * embed() answers each text with `vectorOf(text)` and logs the texts on `.embeds`.
 */
export function fakeLlm(handler, vectorOf = () => [1, 0]) {
  const log = [];
  const requests = [];
  const embeds = [];
  return {
    log, requests, embeds, totals: {},
    async embed({ texts }) {
      embeds.push(texts);
      return { ok: true, vectors: texts.map(vectorOf), error: null, entry: {} };
    },
    async call(req) {
      requests.push(req);
      const entry = { stage: req.stage, model: req.role, ms: 0, attempts: 1, input_tokens: 0, output_tokens: 0, thinking_tokens: 0, finish: 'STOP', model_version: 'fake', error: null, paid_cost_usd: null };
      log.push(entry);
      const r = await handler(req);
      if (r?.error) { entry.error = r.error; return { ok: false, json: null, error: r.error, entry }; }
      return { ok: true, json: r, error: null, entry };
    },
  };
}

/** Run an adapter with a fake ctx; returns its output with items validated by makeItem. */
export async function runAdapter(adapter, { stream, bodies, now, since, weekend = false, state = loadState(null), conf }) {
  const notices = [];
  const http = fakeHttp(bodies);
  const nowDate = new Date(now);
  const ctx = {
    edition: nowDate.toISOString().slice(0, 10), now: nowDate,
    since: since ? new Date(since) : new Date(nowDate - 36 * 3600e3),
    replay: true, weekend, conf: conf ?? STREAMS[stream], vendors: VENDORS, repackRe: REPACK_RE,
    bootstrapHours: BOOTSTRAP_HOURS, http, seen: (key) => openSeen(state, key), deferred: state.deferred,
    notice: (level, code, text) => notices.push({ level, code, text }),
  };
  const out = await adapter.fetch(ctx);
  const items = (out.items ?? []).map((it) => makeItem({ first_seen_at: nowDate.toISOString(), source: stream, family: ctx.conf.family, ...it }));
  return { ...out, items, notices, requests: http.log, state };
}
