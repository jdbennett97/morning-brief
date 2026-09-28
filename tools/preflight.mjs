#!/usr/bin/env node
// M0a preflight (docs/DESIGN.md §10, decision D1): confirm the Gemini API key works
// with the two models v1 starts on (free tier), that schema-enforced JSON output works,
// and which request shape to build on: the newer Interactions API or the legacy (still
// supported) generateContent. Prints each response's shape so llm.mjs can be written
// against what the API actually returns. Uses 4 generation requests of the free quota.
//
//   put GEMINI_API_KEY in .env, then: node tools/preflight.mjs

import fs from 'node:fs';

if (fs.existsSync('.env')) process.loadEnvFile('.env');
const KEY = process.env.GEMINI_API_KEY;
if (!KEY) {
  console.error('GEMINI_API_KEY is not set. Add it to .env (see .env.example).');
  process.exit(1); // safe here: no connections are open yet
}

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const MODELS = ['gemini-3.8-flash', 'gemini-3.5-flash-lite']; // judge, bulk
const PROMPT = 'Rate how important this headline is to the AI field, 1-5: "Anthropic releases Claude Opus 5.5". Give a one-sentence reason.';
const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['reason', 'score'],
  properties: { reason: { type: 'string' }, score: { type: 'string', enum: ['1', '2', '3', '4', '5'] } },
};
const headers = { 'x-goog-api-key': KEY, 'content-type': 'application/json' }; // key in a header, never in a URL

async function post(path, body) {
  const t0 = Date.now();
  const res = await fetch(`${BASE}/${path}`, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
  return { res, json: await res.json().catch(() => ({})), ms: Date.now() - t0 };
}

// Same request with and without the thinking setting, in case a model rejects it.
async function withThinkingFallback(send) {
  let r = await send(true);
  if (r.res.status === 400 && /thinking/i.test(JSON.stringify(r.json))) return { ...(await send(false)), note: 'thinking setting rejected; retried without it' };
  return { ...r, note: 'thinking=low accepted' };
}

const SHAPES = {
  interactions: {
    send: (model) => withThinkingFallback((thinking) => post('interactions', {
      model, input: PROMPT, store: false,
      response_format: { type: 'text', mime_type: 'application/json', schema: SCHEMA },
      ...(thinking && { generation_config: { thinking_level: 'low' } }),
    })),
    text: (j) => j.output_text ?? (j.outputs || []).filter((o) => typeof o.text === 'string').map((o) => o.text).join(''),
    usage: (j) => j.usage,
  },
  generateContent: {
    send: (model) => withThinkingFallback((thinking) => post(`models/${model}:generateContent`, {
      contents: [{ parts: [{ text: PROMPT }] }],
      generationConfig: {
        responseMimeType: 'application/json', responseJsonSchema: SCHEMA,
        ...(thinking && { thinkingConfig: { thinkingLevel: 'low' } }),
      },
    })),
    text: (j) => (j.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join(''),
    usage: (j) => j.usageMetadata,
  },
};

// Exit codes are set via process.exitCode, not process.exit(): exiting while fetch
// connections are open trips a libuv assertion on Windows (Node 25).
async function main() {
  // 1. Which models can this key see? (a list call, not a generation request)
  const list = await fetch(`${BASE}/models?pageSize=1000`, { headers, signal: AbortSignal.timeout(30_000) });
  const listJson = await list.json().catch(() => ({}));
  if (!list.ok) {
    console.error(`Listing models failed: HTTP ${list.status} ${listJson.error?.message ?? ''}`);
    return 1;
  }
  const available = new Map((listJson.models || []).map((m) => [m.name.replace(/^models\//, ''), m]));
  for (const id of MODELS) {
    const m = available.get(id);
    console.log(m ? `ok    ${id} is available (input limit ${m.inputTokenLimit}, output limit ${m.outputTokenLimit})`
      : `FAIL  ${id} is not in this key's model list. Similar: ${[...available.keys()].filter((k) => k.includes(id.split('-').slice(0, 2).join('-'))).join(', ') || 'none'}`);
  }

  // 2. One schema-enforced call per model per request shape.
  const results = {};
  for (const model of MODELS.filter((id) => available.has(id))) {
    for (const [shape, s] of Object.entries(SHAPES)) {
      const r = await s.send(model);
      const label = `${model} / ${shape}`;
      if (!r.res.ok) {
        const quota = r.res.status === 429 ? ` quota: ${JSON.stringify(r.json.error?.details ?? []).slice(0, 300)}` : '';
        console.log(`FAIL  ${label}: HTTP ${r.res.status} ${r.json.error?.message ?? ''}${quota}`);
        continue;
      }
      const text = s.text(r.json);
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* reported below */ }
      const valid = parsed && typeof parsed.reason === 'string' && ['1', '2', '3', '4', '5'].includes(parsed.score);
      results[`${model}/${shape}`] = valid;
      console.log(`${valid ? 'ok   ' : 'FAIL '} ${label}: ${r.ms} ms; ${r.note}`);
      console.log(`      output: ${valid ? JSON.stringify(parsed) : `invalid: ${String(text).slice(0, 200)}`}`);
      console.log(`      response keys: ${Object.keys(r.json).join(', ')}`);
      console.log(`      usage: ${JSON.stringify(s.usage(r.json) ?? null)}`);
    }
  }

  // 3. Verdict: each model must work through at least one request shape.
  const failed = MODELS.filter((id) => !Object.keys(SHAPES).some((shape) => results[`${id}/${shape}`]));
  console.log('\nExact per-day quotas are shown in AI Studio under your project\'s rate limits; the API does not report them.');
  console.log(failed.length ? `Required check failed for: ${failed.join(', ')}` : 'All required checks passed.');
  return failed.length ? 1 : 0;
}

process.exitCode = await main();
