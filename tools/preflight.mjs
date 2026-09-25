#!/usr/bin/env node
// M0a preflight (docs/DESIGN.md §10): confirm the OpenAI key works with the two
// models the design uses, that strict json_schema output works (string enums, and
// whether integer enums are accepted), and what the account's rate limits are.
//
//   put OPENAI_API_KEY in .env, then: node tools/preflight.mjs

import fs from 'node:fs';

if (fs.existsSync('.env')) process.loadEnvFile('.env');
const KEY = process.env.OPENAI_API_KEY;
if (!KEY) {
  console.error('OPENAI_API_KEY is not set. Add it to .env (see .env.example).');
  process.exit(1);
}

const MODELS = ['gpt-6-luna', 'gpt-6-sol'];
const PROMPT = 'Rate how important this headline is to the AI field, 1-5: "Anthropic releases Claude Opus 5.5". Give a one-sentence reason.';
const schema = (score) => ({
  type: 'object', additionalProperties: false, required: ['reason', 'score'],
  properties: { reason: { type: 'string' }, score },
});
const SCHEMAS = {
  string_enum: schema({ type: 'string', enum: ['1', '2', '3', '4', '5'] }),
  integer_enum: schema({ type: 'integer', enum: [1, 2, 3, 4, 5] }),
};

async function call(model, schemaName, withReasoning) {
  const body = {
    model, input: PROMPT, max_output_tokens: 2000, store: false,
    text: { format: { type: 'json_schema', name: 'preflight', strict: true, schema: SCHEMAS[schemaName] } },
  };
  if (withReasoning) body.reasoning = { effort: 'low' };
  const t0 = Date.now();
  const res = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const json = await res.json().catch(() => ({}));
  const limits = Object.fromEntries(['requests', 'tokens'].map((k) => [k, res.headers.get(`x-ratelimit-limit-${k}`)]));
  return { res, json, ms: Date.now() - t0, limits };
}

let failures = 0;
for (const model of MODELS) {
  for (const schemaName of Object.keys(SCHEMAS)) {
    let r = await call(model, schemaName, true);
    let reasoningNote = 'reasoning.effort=low accepted';
    if (r.res.status === 400 && /reasoning/i.test(JSON.stringify(r.json))) {
      reasoningNote = 'reasoning param rejected; retried without it';
      r = await call(model, schemaName, false);
    }
    const label = `${model} / ${schemaName}`;
    if (!r.res.ok) {
      if (schemaName === 'string_enum') failures++; // integer enums are optional; string enums are what the design uses
      console.log(`FAIL  ${label}: HTTP ${r.res.status} ${r.json.error?.message ?? ''}`);
      continue;
    }
    const text = (r.json.output || []).flatMap((o) => o.content || []).find((c) => c.type === 'output_text')?.text;
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* reported below */ }
    const u = r.json.usage || {};
    console.log(`${parsed ? 'ok   ' : 'FAIL '} ${label}: ${r.ms} ms, status=${r.json.status}, ` +
      `tokens in=${u.input_tokens} out=${u.output_tokens} reasoning=${u.output_tokens_details?.reasoning_tokens ?? '?'}, ` +
      `limits requests/min=${r.limits.requests} tokens/min=${r.limits.tokens}; ${reasoningNote}`);
    console.log(`      -> ${parsed ? JSON.stringify(parsed) : `unparseable output: ${String(text).slice(0, 200)}`}`);
    if (!parsed && schemaName === 'string_enum') failures++;
  }
}
console.log(failures ? `\n${failures} required check(s) failed.` : '\nAll required checks passed.');
process.exit(failures ? 1 : 0);
