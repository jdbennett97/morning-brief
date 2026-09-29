// LLM calls through the Gemini API's generateContent (docs/DESIGN.md §7.4, confirmed by the M0a
// preflight). One small interface, so a paid provider can be added as a second adapter later.
//
// - The key goes in the x-goog-api-key header, never in a URL, a log or a recording.
// - JSON output is enforced with responseJsonSchema; thinkingLevel is always sent; temperature
//   stays at Gemini's default (Google advises against lowering it for Gemini 3.x).
// - 429/500/503/504 and network errors are retried with backoff (honoring RetryInfo). A used-up
//   daily quota is not retried: it fails at once with the quota's name, and later calls to that
//   model fail without sending. Timeouts aren't retried either, and a caller that splits its
//   work (the judge) turns off retries of dropped connections too.
// - Every call is logged ({stage, model, ms, tokens, attempts, tries, finish, model_version,
//   error}) and, with a `dir`, recorded as <dir>/NN-<stage>.json (prompt, schema, raw response).
//   Numbers continue after the records already there, so a --from rerun keeps the earlier ones.
// - Hard caps per run: calls, HTTP requests per model (failed attempts count against the free
//   tier's daily quota), and tokens, checked before sending with a pessimistic estimate.

import fs from 'node:fs';
import path from 'node:path';
import { LLM } from '../config.mjs';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const RETRY_STATUS = new Set([429, 500, 503, 504]);
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** From a 429 body: the violated per-day quota ("GenerateRequestsPerDayPerProjectPerModel-FreeTier: 20"), else null. */
function dailyQuota(json) {
  for (const d of json?.error?.details ?? []) {
    for (const v of d.violations ?? []) if (/PerDay/i.test(v.quotaId ?? '')) return `${v.quotaId}${v.quotaValue ? `: ${v.quotaValue}` : ''}`;
  }
  return null;
}

/** RetryInfo's retryDelay ("31s") in seconds, else null. */
function retryDelayS(json) {
  for (const d of json?.error?.details ?? []) {
    const m = /^(\d+(?:\.\d+)?)s$/.exec(d.retryDelay ?? '');
    if (m) return Number(m[1]);
  }
  return null;
}

export function createLlm({ apiKey, dir = null, conf = LLM, fetchImpl = fetch, sleep = defaultSleep } = {}) {
  const log = [];
  const totals = { calls: 0, input: 0, output: 0, reserved: 0, requests: {} };
  const exhausted = new Map(); // model -> its daily-quota error, once one call has seen it
  let seq = 0;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    seq = Math.max(0, ...fs.readdirSync(dir).map((f) => parseInt(f, 10)).filter(Number.isFinite));
  }

  /**
   * One schema-enforced call. Returns { ok, json, error, entry } and never throws.
   * role: 'judge' | 'bulk' picks the default model, thinking level and timeout.
   * expectOutputTokens: the caller's pessimistic guess at output plus thinking, for the token cap.
   * retryNetwork: false when the caller splits its work after a dropped connection instead.
   */
  async function call({ stage, role = 'bulk', model = conf.models[role], system, user, schema, thinkingLevel = conf.thinking[role], maxOutputTokens = 32_768, expectOutputTokens = Math.min(maxOutputTokens, 8192), timeoutMs = conf.timeoutMs[role], retryNetwork = true }) {
    const entry = { stage, model, ms: 0, attempts: 0, tries: [], input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cached_tokens: 0, finish: null, model_version: null, response_id: null, error: null, cost_usd: 0, paid_cost_usd: null };
    log.push(entry);
    const fail = (error) => { entry.error = error; return { ok: false, json: null, error, entry }; };
    if (!apiKey) return fail('no_api_key: set GEMINI_API_KEY in .env');
    if (exhausted.has(model)) return fail(exhausted.get(model));
    if (totals.calls >= conf.maxCallsPerRun) return fail(`cap_calls (${conf.maxCallsPerRun} per run)`);
    const estimateIn = Math.ceil((system.length + user.length) / 3); // about 3.8 characters per token measured; err high
    if (totals.input + estimateIn > conf.maxTokensPerRun.input || totals.output + totals.reserved + expectOutputTokens > conf.maxTokensPerRun.output) return fail('cap_tokens');
    totals.calls++;
    totals.reserved += expectOutputTokens; // calls in flight count against the output cap

    const generationConfig = { responseMimeType: 'application/json', responseJsonSchema: schema, thinkingConfig: { thinkingLevel }, maxOutputTokens };
    const body = { systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text: user }] }], generationConfig };
    const t0 = Date.now();
    const maxRequests = conf.maxRequestsPerRun?.[model] ?? Infinity;
    let json = null;
    let error = null;
    for (let attempt = 1; ; attempt++) {
      if (exhausted.has(model)) { error = exhausted.get(model); break; } // a parallel call just found the quota gone
      if ((totals.requests[model] ?? 0) >= maxRequests) { error = `cap_requests (${maxRequests} requests to ${model} per run)`; break; }
      totals.requests[model] = (totals.requests[model] ?? 0) + 1;
      entry.attempts = attempt;
      const tA = Date.now();
      let status = null;
      error = null;
      json = null;
      try {
        const res = await fetchImpl(`${BASE}/models/${model}:generateContent`, {
          method: 'POST', headers: { 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
          body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
        });
        status = res.status;
        if (status === 200) json = await res.json(); // a cut connection or timeout while reading lands in the catch
        else {
          json = await res.json().catch(() => ({}));
          error = `HTTP ${status}: ${String(json?.error?.message ?? '').slice(0, 200)}`;
        }
      } catch (e) {
        if (status === 200) status = null; // the answer never fully arrived
        const cause = e.cause ? ` (${[e.cause.code, e.cause.message].filter(Boolean).join(': ')})` : '';
        error = e.name === 'TimeoutError' ? `timeout after ${timeoutMs / 1000} s` : `network: ${e.message}${cause}`;
      }
      entry.tries.push({ status, error, ms: Date.now() - tA });
      if (!error) break;
      const quota = status === 429 ? dailyQuota(json) : null;
      if (quota) { error = `quota_exhausted (${quota}); daily quotas reset at midnight Pacific`; exhausted.set(model, error); break; }
      const dropped = status === null && !error.startsWith('timeout');
      const retryable = RETRY_STATUS.has(status) || (dropped && retryNetwork);
      if (!retryable || attempt > conf.backoffS.length) break;
      const hinted = status === 429 ? retryDelayS(json) : null;
      const waitS = hinted != null ? Math.min(hinted, conf.maxRetryAfterS) : conf.backoffS[attempt - 1] * (0.8 + Math.random() * 0.4);
      await sleep(waitS * 1000);
    }
    entry.ms = Date.now() - t0;
    totals.reserved -= expectOutputTokens;

    const usage = json?.usageMetadata ?? {};
    entry.input_tokens = usage.promptTokenCount ?? 0;
    entry.output_tokens = usage.candidatesTokenCount ?? 0;
    entry.thinking_tokens = usage.thoughtsTokenCount ?? 0;
    entry.cached_tokens = usage.cachedContentTokenCount ?? 0;
    entry.model_version = json?.modelVersion ?? null;
    entry.response_id = json?.responseId ?? null;
    totals.input += entry.input_tokens;
    totals.output += entry.output_tokens + entry.thinking_tokens;
    const price = conf.paidPrices?.[model];
    if (price) entry.paid_cost_usd = Number(((entry.input_tokens * price[0] + (entry.output_tokens + entry.thinking_tokens) * price[1]) / 1e6).toFixed(5));
    const cand = json?.candidates?.[0];
    if (!error) entry.finish = cand?.finishReason ?? json?.promptFeedback?.blockReason ?? null;
    const record = (r) => {
      if (dir) fs.writeFileSync(path.join(dir, `${String(++seq).padStart(2, '0')}-${stage}.json`), JSON.stringify({ model, generationConfig, system, user, response: json, entry }, null, 1));
      return r;
    };
    if (error) return record(fail(error));
    if (entry.finish === 'MAX_TOKENS') return record(fail('max_tokens'));
    if (entry.finish !== 'STOP') return record(fail(`finish_${entry.finish ?? 'missing'}`));
    const text = (cand.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? '').join('');
    try {
      return record({ ok: true, json: JSON.parse(text), error: null, entry });
    } catch (e) {
      return record(fail(`bad_json: ${e.message}`));
    }
  }

  // The free tier counts every embedded text as a request, failed ones included, at most
  // conf.embed.perMinute a minute: each attempt waits until the last minute's texts leave room.
  const embedSent = []; // [time, texts] per attempt in the last minute
  async function embedRoom(n) {
    const used = () => embedSent.reduce((t, [, k]) => t + k, 0);
    for (;;) {
      while (embedSent.length && Date.now() - embedSent[0][0] > 61_000) embedSent.shift();
      if (!embedSent.length || used() + n <= conf.embed.perMinute) break;
      await sleep(61_000 - (Date.now() - embedSent[0][0]));
      embedSent.shift(); // it has left the window
    }
    embedSent.push([Date.now(), n]);
  }

  /**
   * Embeddings for `texts` (batchEmbedContents, conf.embed.batch texts a request), paced under
   * the per-minute limit and retried like call(); a 429's RetryInfo sets the wait, and a used-up
   * daily quota fails at once. Returns { ok, vectors, error, entry } and never throws; `vectors`
   * follows `texts`.
   */
  async function embed({ stage, texts, model = conf.embed.model, dims = conf.embed.dims }) {
    const entry = { stage, model, ms: 0, attempts: 0, tries: [], texts: texts.length, input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cached_tokens: 0, finish: null, model_version: null, response_id: null, error: null, cost_usd: 0, paid_cost_usd: null };
    log.push(entry);
    const fail = (error) => { entry.error = error; return { ok: false, vectors: null, error, entry }; };
    if (!apiKey) return fail('no_api_key: set GEMINI_API_KEY in .env');
    const maxRequests = conf.maxRequestsPerRun?.[model] ?? Infinity;
    const vectors = [];
    const t0 = Date.now();
    for (let i = 0; i < texts.length; i += conf.embed.batch) {
      const body = { requests: texts.slice(i, i + conf.embed.batch).map((text) => ({ model: `models/${model}`, content: { parts: [{ text }] }, outputDimensionality: dims })) };
      let error = null;
      for (let attempt = 1; ; attempt++) {
        if ((totals.requests[model] ?? 0) >= maxRequests) { error = `cap_requests (${maxRequests} requests to ${model} per run)`; break; }
        totals.requests[model] = (totals.requests[model] ?? 0) + 1;
        entry.attempts++;
        await embedRoom(body.requests.length);
        const tA = Date.now();
        let status = null;
        let json = null;
        error = null;
        try {
          const res = await fetchImpl(`${BASE}/models/${model}:batchEmbedContents`, {
            method: 'POST', headers: { 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
            body: JSON.stringify(body), signal: AbortSignal.timeout(conf.timeoutMs.bulk),
          });
          status = res.status;
          json = await res.json().catch(() => ({}));
          if (status !== 200) error = `HTTP ${status}: ${String(json?.error?.message ?? '').slice(0, 200)}`;
          else if ((json.embeddings ?? []).length !== body.requests.length) error = 'bad_embeddings';
        } catch (e) {
          error = e.name === 'TimeoutError' ? `timeout after ${conf.timeoutMs.bulk / 1000} s` : `network: ${e.message}`;
        }
        entry.tries.push({ status, error, ms: Date.now() - tA });
        if (!error) { vectors.push(...json.embeddings.map((e) => e.values)); break; }
        const quota = status === 429 ? dailyQuota(json) : null;
        if (quota) { error = `quota_exhausted (${quota}); daily quotas reset at midnight Pacific`; break; }
        if (!(RETRY_STATUS.has(status) || status === null) || attempt > conf.backoffS.length) break;
        const hinted = status === 429 ? retryDelayS(json) : null;
        await sleep((hinted != null ? Math.min(hinted, conf.maxRetryAfterS) : conf.backoffS[attempt - 1] * (0.8 + Math.random() * 0.4)) * 1000);
      }
      if (error) { entry.ms = Date.now() - t0; return fail(error); }
    }
    entry.ms = Date.now() - t0;
    entry.finish = 'STOP';
    return { ok: true, vectors, error: null, entry };
  }

  return { call, embed, log, totals };
}
