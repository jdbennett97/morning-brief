// HTTP client with timeouts, retries, per-host limits, and record/replay (docs/DESIGN.md §3.1, §7.6).
//
// Every request carries a `label`, unique per run. In live mode the body is saved to
// <dir>/<label>.gz (plus <label>.meta.json), which is the same layout tools/probe.mjs writes,
// so probe recordings can be replayed directly. Replay mode never touches the network.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Probe recordings made before a source was renamed; replay also looks for these labels.
const LABEL_ALIASES = { reddit_localllama: ['cand_reddit_localllama'] };

export function createHttp({
  mode = 'live',
  dir,
  userAgent,
  timeoutMs = 15_000,
  retries = 1,
  perHost = 2,
  maxRequests = 150,
  pacedHosts = {},
}) {
  if (!dir) throw new Error('createHttp needs a dir (recording target, or the recording to replay)');
  if (mode === 'live') fs.mkdirSync(dir, { recursive: true });
  const probeStatus = loadProbeStatus(dir);
  const labels = new Set();
  const hosts = new Map(); // host -> { active, queue: [], last }
  const log = []; // one entry per request, for health reporting
  let count = 0;

  async function acquire(host) {
    const h = hosts.get(host) ?? hosts.set(host, { active: 0, queue: [], last: 0 }).get(host);
    if (h.active >= perHost) await new Promise((r) => h.queue.push(r));
    h.active++;
    const gap = pacedHosts[host] ?? 0;
    const wait = h.last + gap - Date.now();
    if (gap && wait > 0) await sleep(wait);
    h.last = Date.now();
    return () => {
      h.active--;
      h.queue.shift()?.();
    };
  }

  async function fetchWithRetry(url, headers) {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(url, {
          headers: { 'user-agent': userAgent, ...headers },
          redirect: 'follow',
          signal: AbortSignal.timeout(timeoutMs),
        });
        const body = await res.text();
        if (!RETRY_STATUS.has(res.status) || attempt >= retries) return { status: res.status, body };
        const after = Number(res.headers.get('retry-after'));
        await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 10) * 1000 : 2000);
      } catch (e) {
        if (attempt >= retries) throw e;
        await sleep(2000);
      }
    }
  }

  function readRecording(label) {
    for (const name of [label, ...(LABEL_ALIASES[label] ?? [])]) {
      const file = path.join(dir, `${name}.gz`);
      if (!fs.existsSync(file)) continue;
      const meta = readJson(path.join(dir, `${name}.meta.json`));
      return {
        status: meta?.status ?? probeStatus.get(name) ?? 200,
        body: zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'),
      };
    }
    return null;
  }

  /**
   * GET a URL. Returns { ok, status, body, json, error, label } and never throws for
   * network or HTTP errors; the caller decides what a failure means for its health.
   * `optional: true` marks enrichment requests (e.g. a README) whose absence in a replay is fine.
   */
  async function get(url, { label, as = 'text', optional = false, headers = {}, source = null } = {}) {
    if (!label) throw new Error(`http.get needs a label (${url})`);
    if (labels.has(label)) throw new Error(`duplicate http label in one run: ${label}`);
    labels.add(label);
    const entry = { source, label, url, optional, status: null, ms: 0, bytes: 0, error: null };
    log.push(entry);
    const t0 = Date.now();
    const fail = (error) => {
      entry.error = error;
      return { ok: false, status: entry.status, body: null, json: null, error, label };
    };
    try {
      let rec;
      if (mode === 'replay') {
        rec = readRecording(label);
        if (!rec) return fail('replay_miss');
      } else {
        if (count >= maxRequests) return fail('request_cap');
        count++;
        const release = await acquire(new URL(url).host);
        try {
          rec = await fetchWithRetry(url, headers);
        } finally {
          release();
        }
        fs.writeFileSync(path.join(dir, `${label}.gz`), zlib.gzipSync(rec.body));
        fs.writeFileSync(
          path.join(dir, `${label}.meta.json`),
          JSON.stringify({ url, status: rec.status, at: new Date().toISOString() }),
        );
      }
      entry.status = rec.status;
      entry.bytes = Buffer.byteLength(rec.body);
      if (rec.status < 200 || rec.status >= 300) return fail(`HTTP ${rec.status}`);
      let json = null;
      if (as === 'json') {
        try {
          json = JSON.parse(rec.body);
        } catch (e) {
          return fail(`bad_json: ${e.message}`);
        }
      }
      return { ok: true, status: rec.status, body: rec.body, json, error: null, label };
    } catch (e) {
      return fail(e.name === 'TimeoutError' ? 'timeout' : e.message);
    } finally {
      entry.ms = Date.now() - t0;
    }
  }

  return {
    mode,
    log,
    get,
    /** A client that tags every request with the source name, for per-source health. */
    forSource: (source) => ({ mode, get: (url, opts = {}) => get(url, { ...opts, source }) }),
  };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// tools/probe.mjs writes statuses to summary.json rather than per-label meta files.
function loadProbeStatus(dir) {
  const summary = readJson(path.join(dir, 'summary.json'));
  return new Map((summary?.rows ?? []).map((r) => [r.name, r.status]));
}
