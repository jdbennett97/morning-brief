import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLlm } from '../../engine/lib/llm.mjs';
import { LLM } from '../../engine/config.mjs';

const KEY = 'test-key-not-real';
// The Gemini tests pin Gemini models; the defaults point at Azure since 2026-09-29.
const GEMINI_CONF = { ...LLM, models: { judge: 'gemini-3.8-flash', bulk: 'gemini-3.5-flash-lite', backup: 'gemini-3.5-flash-lite' } };
const ok = (text, extra = {}) => ({ status: 200, body: { candidates: [{ content: { parts: [{ text: 'thinking...', thought: true }, { text }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 30 }, modelVersion: 'gemini-3.8-flash-001', ...extra } });
const err = (status, error = {}) => ({ status, body: { error: { code: status, message: `error ${status}`, ...error } } });

/** A fake fetch serving `responses` in order; records each request. */
function fakeFetch(responses) {
  const seen = [];
  const f = async (url, init) => {
    seen.push({ url, init, body: JSON.parse(init.body) });
    const r = responses[Math.min(seen.length - 1, responses.length - 1)];
    if (r instanceof Error) throw r;
    return { status: r.status, json: async () => r.body, headers: { get: (h) => r.headers?.[h] ?? null } };
  };
  f.seen = seen;
  return f;
}
const req = { stage: 'test', role: 'judge', system: 'sys', user: 'hi', schema: { type: 'object' } };

test('a call sends the key in a header, the schema and thinking level, and skips thought parts', async () => {
  const fetch = fakeFetch([ok('{"a":1}')]);
  const llm = createLlm({ conf: GEMINI_CONF, apiKey: KEY, fetchImpl: fetch, sleep: async () => {} });
  const r = await llm.call(req);
  assert.deepEqual(r.json, { a: 1 });
  const { url, init, body } = fetch.seen[0];
  assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent');
  assert.ok(!url.includes(KEY), 'the key is never in the URL');
  assert.equal(init.headers['x-goog-api-key'], KEY);
  assert.deepEqual(body.generationConfig.thinkingConfig, { thinkingLevel: LLM.thinking.judge });
  assert.equal(body.generationConfig.responseMimeType, 'application/json');
  assert.ok(!('temperature' in body.generationConfig), 'temperature stays at the default');
  assert.deepEqual([r.entry.input_tokens, r.entry.output_tokens, r.entry.thinking_tokens, r.entry.model_version], [100, 20, 30, 'gemini-3.8-flash-001']);
});

test('503 "high demand" is retried with backoff; RetryInfo on a 429 sets the wait', async () => {
  const waits = [];
  const fetch = fakeFetch([err(503), err(429, { details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '7s' }] }), ok('{"a":2}')]);
  const r = await createLlm({ conf: GEMINI_CONF, apiKey: KEY, fetchImpl: fetch, sleep: async (ms) => waits.push(ms) }).call(req);
  assert.equal(r.ok, true);
  assert.equal(r.entry.attempts, 3);
  assert.ok(waits[0] >= 4000 && waits[0] <= 6000, 'first backoff is 5 s ±20%');
  assert.equal(waits[1], 7000);
});

test('a used-up daily quota fails at once with the quota name; 400 is never retried', async () => {
  const quota = err(429, { details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '20' }] }] });
  const q = await createLlm({ conf: GEMINI_CONF, apiKey: KEY, fetchImpl: fakeFetch([quota]), sleep: async () => {} }).call(req);
  assert.match(q.error, /^quota_exhausted \(GenerateRequestsPerDayPerProjectPerModel-FreeTier: 20\)/);
  assert.equal(q.entry.attempts, 1);
  const bad = await createLlm({ conf: GEMINI_CONF, apiKey: KEY, fetchImpl: fakeFetch([err(400, { message: 'API key not valid.' })]), sleep: async () => {} }).call(req);
  assert.equal(bad.error, 'HTTP 400: API key not valid.');
  assert.equal(bad.entry.attempts, 1);
});

test('MAX_TOKENS, other finish reasons and bad JSON are failures; a timeout is not retried', async () => {
  const trunc = ok('{"a":'); trunc.body.candidates[0].finishReason = 'MAX_TOKENS';
  assert.equal((await createLlm({ conf: GEMINI_CONF, apiKey: KEY, fetchImpl: fakeFetch([trunc]) }).call(req)).error, 'max_tokens');
  const safety = ok('{}'); safety.body.candidates[0].finishReason = 'SAFETY';
  assert.equal((await createLlm({ conf: GEMINI_CONF, apiKey: KEY, fetchImpl: fakeFetch([safety]) }).call(req)).error, 'finish_SAFETY');
  assert.match((await createLlm({ conf: GEMINI_CONF, apiKey: KEY, fetchImpl: fakeFetch([ok('not json')]) }).call(req)).error, /^bad_json/);
  const timeout = Object.assign(new Error('t'), { name: 'TimeoutError' });
  const t = await createLlm({ conf: GEMINI_CONF, apiKey: KEY, fetchImpl: fakeFetch([timeout, ok('{}')]), sleep: async () => {} }).call(req);
  assert.match(t.error, /^timeout/);
  assert.equal(t.entry.attempts, 1);
});

test('no key, and the per-run call cap, fail without sending', async () => {
  const fetch = fakeFetch([ok('{}')]);
  assert.match((await createLlm({ conf: GEMINI_CONF, apiKey: '', fetchImpl: fetch }).call(req)).error, /^no_api_key/);
  const llm = createLlm({ conf: GEMINI_CONF, apiKey: KEY, fetchImpl: fetch, conf: { ...GEMINI_CONF, maxCallsPerRun: 1 } });
  await llm.call(req);
  assert.match((await llm.call(req)).error, /^cap_calls/);
  assert.equal(fetch.seen.length, 1);
});

test('recordings hold the prompt and response but never the key', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-'));
  await createLlm({ conf: GEMINI_CONF, apiKey: KEY, dir, fetchImpl: fakeFetch([ok('{"a":1}')]) }).call(req);
  const files = fs.readdirSync(dir);
  assert.deepEqual(files, ['01-test.json']);
  const rec = fs.readFileSync(path.join(dir, files[0]), 'utf8');
  assert.ok(!rec.includes(KEY));
  assert.equal(JSON.parse(rec).user, 'hi');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- M0c review fixes: quota, request cap, dropped bodies, records --------------------------

const quota429 = () => err(429, { details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '20' }] }] });

test('a used-up daily quota stops later calls to that model without sending; the other model still works', async () => {
  const fetch = fakeFetch([quota429(), ok('{"b":1}')]);
  const llm = createLlm({ conf: GEMINI_CONF, apiKey: KEY, fetchImpl: fetch, sleep: async () => {} });
  assert.match((await llm.call(req)).error, /^quota_exhausted/);
  assert.match((await llm.call(req)).error, /^quota_exhausted/);
  assert.equal(fetch.seen.length, 1, 'the second call is never sent');
  assert.equal((await llm.call({ ...req, role: 'bulk' })).ok, true);
});

test('the per-model request cap counts retries; each attempt is recorded', async () => {
  const fetch = fakeFetch([err(503)]);
  const llm = createLlm({ conf: GEMINI_CONF, apiKey: KEY, fetchImpl: fetch, sleep: async () => {}, conf: { ...GEMINI_CONF, maxRequestsPerRun: { 'gemini-3.8-flash': 3 } } });
  const r = await llm.call(req);
  assert.match(r.error, /^cap_requests \(3 requests to gemini-3\.8-flash per run\)/);
  assert.equal(fetch.seen.length, 3);
  assert.deepEqual(r.entry.tries.map((t) => t.status), [503, 503, 503]);
  assert.match((await llm.call(req)).error, /^cap_requests/);
  assert.equal(fetch.seen.length, 3);
});

test('a dropped connection is retried unless the caller splits instead; a 200 whose body never arrives is a drop', async () => {
  const drop = Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET', message: 'other side closed' } });
  const once = fakeFetch([drop, ok('{}')]);
  const d = await createLlm({ conf: GEMINI_CONF, apiKey: KEY, fetchImpl: once, sleep: async () => {} }).call({ ...req, retryNetwork: false });
  assert.equal(d.error, 'network: fetch failed (UND_ERR_SOCKET: other side closed)');
  assert.equal(once.seen.length, 1);
  let n = 0;
  const cut = async () => (++n === 1 ? { status: 200, json: async () => { throw new TypeError('terminated'); } } : { status: 200, json: async () => ok('{"a":3}').body });
  const r = await createLlm({ conf: GEMINI_CONF, apiKey: KEY, fetchImpl: cut, sleep: async () => {} }).call(req);
  assert.deepEqual(r.json, { a: 3 });
  assert.equal(r.entry.attempts, 2);
  assert.deepEqual([r.entry.tries[0].status, r.entry.tries[0].error], [null, 'network: terminated']);
});

test('the token caps are checked before sending, with an input estimate and the output the caller expects', async () => {
  const fetch = fakeFetch([ok('{}')]);
  const llm = createLlm({ conf: GEMINI_CONF, apiKey: KEY, fetchImpl: fetch, conf: { ...GEMINI_CONF, maxTokensPerRun: { input: 1000, output: 10_000 } } });
  assert.equal((await llm.call({ ...req, user: 'x'.repeat(4000) })).error, 'cap_tokens');
  assert.equal((await llm.call({ ...req, expectOutputTokens: 20_000 })).error, 'cap_tokens');
  assert.equal(fetch.seen.length, 0);
});

test('embed: the key goes in a header, texts go in batches in order, a per-minute 429 waits, a daily quota stops', async () => {
  const vec = (n) => ({ embeddings: Array.from({ length: n }, (_, i) => ({ values: [i, 1] })) });
  const perMinute = err(429, { details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '38s' }] });
  const conf = { ...GEMINI_CONF, embed: { ...LLM.embed, batch: 50, perMinute: 100 } };
  const fetch = fakeFetch([{ status: 200, body: vec(50) }, perMinute, { status: 200, body: vec(50) }, { status: 200, body: vec(20) }]);
  const waits = [];
  const llm = createLlm({ conf: GEMINI_CONF, apiKey: KEY, conf, fetchImpl: fetch, sleep: async (ms) => { waits.push(ms); } });
  const r = await llm.embed({ stage: 'taste', texts: Array.from({ length: 120 }, (_, i) => `t${i}`), model: 'gemini-embedding-2', dims: 256 });
  assert.equal(r.ok, true);
  assert.equal(r.vectors.length, 120);
  assert.deepEqual(r.vectors[100], [0, 1]);
  assert.equal(fetch.seen.length, 4);
  assert.equal(waits[0], 38_000, 'the 429 waits as RetryInfo says');
  assert.equal(waits.length, 3, 'then the retry and the last batch each wait for room in the minute (failed texts count)');
  assert.match(fetch.seen[0].url, /models\/gemini-embedding-2:batchEmbedContents$/);
  assert.equal(fetch.seen[0].init.headers['x-goog-api-key'], KEY);
  assert.equal(fetch.seen[0].body.requests.length, 50);
  assert.equal(fetch.seen[0].body.requests[0].outputDimensionality, 256);
  const daily = err(429, { details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'EmbedContentRequestsPerDayPerUserPerProjectPerModel-FreeTier', quotaValue: '1000' }] }] });
  const once = fakeFetch([daily]);
  const q = await createLlm({ conf: GEMINI_CONF, apiKey: KEY, fetchImpl: once, sleep: async () => {} }).embed({ stage: 'taste', texts: ['a'] });
  assert.match(q.error, /^quota_exhausted \(EmbedContentRequestsPerDay/);
  assert.equal(once.seen.length, 1);
  const bad = await createLlm({ conf: GEMINI_CONF, apiKey: KEY, fetchImpl: fakeFetch([err(400)]), sleep: async () => {} }).embed({ stage: 'taste', texts: ['a'] });
  assert.match(bad.error, /^HTTP 400/);
});

// ---- Azure OpenAI (azure:<deployment>) ------------------------------------------------------

const AZ = { endpoint: 'https://res.openai.azure.com/', apiKey: 'azure-key-not-real' };
const azureOk = (text, extra = {}) => ({ status: 200, body: {
  id: 'resp_1', model: 'gpt-6-sol-2026-09-22', status: 'completed',
  output: [{ type: 'reasoning', summary: [] }, { type: 'message', content: [{ type: 'output_text', text }] }],
  usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 10 }, output_tokens: 50, output_tokens_details: { reasoning_tokens: 30 } }, ...extra } });

test('azure: the Responses API with strict json_schema and reasoning effort; the key only in the api-key header', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-'));
  const fetch = fakeFetch([azureOk('{"a":1}')]);
  const conf = { ...GEMINI_CONF, paidPrices: { 'azure:gpt-6-sol': [2, 10] } };
  const r = await createLlm({ conf: GEMINI_CONF, apiKey: KEY, azure: AZ, dir, conf, fetchImpl: fetch }).call({ ...req, model: 'azure:gpt-6-sol', schema: { type: 'object', properties: {} }, thinkingLevel: 'low', maxOutputTokens: 4000 });
  assert.deepEqual(r.json, { a: 1 });
  const s = fetch.seen[0];
  assert.equal(s.url, 'https://res.openai.azure.com/openai/v1/responses');
  assert.equal(s.init.headers['api-key'], AZ.apiKey);
  assert.equal(s.init.headers['x-goog-api-key'], undefined);
  assert.deepEqual(s.body.text.format, { type: 'json_schema', name: 'test', schema: { type: 'object', properties: {} }, strict: true });
  assert.deepEqual([s.body.model, s.body.instructions, s.body.input, s.body.reasoning.effort, s.body.max_output_tokens, s.body.store], ['gpt-6-sol', 'sys', 'hi', 'low', 4000, false]);
  assert.deepEqual([r.entry.input_tokens, r.entry.output_tokens, r.entry.thinking_tokens, r.entry.cached_tokens], [100, 20, 30, 10]);
  assert.equal(r.entry.cost_usd, 0.0007, 'Azure calls are billed: 100 x $2/M + 50 x $10/M');
  assert.equal(r.entry.model_version, 'gpt-6-sol-2026-09-22');
  const rec = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8');
  assert.ok(!rec.includes(AZ.apiKey) && !rec.includes(KEY));
  assert.equal(JSON.parse(rec).requestConfig.text.format.strict, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('azure: a 429 waits for retry-after-ms; incomplete answers and refusals fail; no endpoint fails without sending', async () => {
  const waits = [];
  const fetch = fakeFetch([{ status: 429, headers: { 'retry-after-ms': '1500' }, body: { error: { code: '429', message: 'Rate limit' } } }, azureOk('{}')]);
  const r = await createLlm({ conf: GEMINI_CONF, azure: AZ, fetchImpl: fetch, sleep: async (ms) => { waits.push(ms); } }).call({ ...req, model: 'azure:gpt-6-sol' });
  assert.equal(r.ok, true);
  assert.deepEqual(waits, [1500]);
  const cut = await createLlm({ conf: GEMINI_CONF, azure: AZ, fetchImpl: fakeFetch([azureOk('{"a"', { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } })]) }).call({ ...req, model: 'azure:gpt-6-sol' });
  assert.equal(cut.error, 'max_tokens');
  const refused = azureOk('');
  refused.body.output[1].content = [{ type: 'refusal', refusal: 'no' }];
  assert.equal((await createLlm({ conf: GEMINI_CONF, azure: AZ, fetchImpl: fakeFetch([refused]) }).call({ ...req, model: 'azure:gpt-6-sol' })).error, 'finish_REFUSAL');
  const none = fakeFetch([azureOk('{}')]);
  assert.match((await createLlm({ conf: GEMINI_CONF, apiKey: KEY, fetchImpl: none }).call({ ...req, model: 'azure:gpt-6-sol' })).error, /^no_api_key: set AZURE_OPENAI_ENDPOINT/);
  assert.equal(none.seen.length, 0);
});

test('azure: billed calls are capped per run by cost (spent + in flight) and per call by output tokens, before sending', async () => {
  const conf = { ...GEMINI_CONF, paidPrices: { 'azure:gpt-6-sol': [2, 10] }, billed: { maxOutputTokens: 1000, maxCostPerRunUsd: 0.01 } };
  const fetch = fakeFetch([azureOk('{}')]);
  const llm = createLlm({ conf: GEMINI_CONF, azure: AZ, conf, fetchImpl: fetch });
  // 1000 output tokens at most ($0.01) plus input: over the $0.01 cap, so nothing is sent.
  const over = await llm.call({ ...req, model: 'azure:gpt-6-sol', maxOutputTokens: 50_000, expectOutputTokens: 50_000 });
  assert.match(over.error, /^cap_cost \(\$0\.01 per run/);
  assert.equal(fetch.seen.length, 0);
  const ok = await createLlm({ conf: GEMINI_CONF, azure: AZ, conf: { ...conf, billed: { maxOutputTokens: 1000, maxCostPerRunUsd: 1 } }, fetchImpl: fetch }).call({ ...req, model: 'azure:gpt-6-sol', maxOutputTokens: 50_000 });
  assert.equal(ok.ok, true);
  assert.equal(fetch.seen[0].body.max_output_tokens, 1000);
  const unpriced = await createLlm({ conf: GEMINI_CONF, azure: AZ, fetchImpl: fetch }).call({ ...req, model: 'azure:some-other-model' });
  assert.match(unpriced.error, /^no_price/);
});

test('record numbers continue after the records already in the folder', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-'));
  fs.writeFileSync(path.join(dir, '03-group.json'), '{}');
  await createLlm({ conf: GEMINI_CONF, apiKey: KEY, dir, fetchImpl: fakeFetch([ok('{}')]) }).call(req);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['03-group.json', '04-test.json']);
  fs.rmSync(dir, { recursive: true, force: true });
});
