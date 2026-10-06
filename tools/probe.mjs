#!/usr/bin/env node
// M0a probe + recorder (docs/DESIGN.md §10). Fetches every v1 source plus the
// candidates, saves gzipped raw responses under out/probe/<stamp>/, and prints a
// status table. No dependencies; runs locally (Node >= 22) and in GitHub Actions.
//
//   node tools/probe.mjs              # everything
//   node tools/probe.mjs hn openrouter   # only sources whose name starts with these

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const UA = 'morning-brief/0.1 (personal AI news digest; source probe)';
const TIMEOUT_MS = 20_000;
const now = new Date();
const ymd = (d) => d.toISOString().slice(0, 10);

// ---- counters: body -> {items, newest} ------------------------------------
const count = (s, re) => (s.match(re) || []).length;
const maxDate = (dates) => {
  const t = dates.map((x) => Date.parse(x)).filter((n) => !Number.isNaN(n));
  return t.length ? new Date(Math.max(...t)).toISOString() : null;
};
const feed = (b) => ({
  items: count(b, /<item[\s>]/g) + count(b, /<entry[\s>]/g),
  newest: maxDate([...b.matchAll(/<(?:pubDate|updated|published)>([^<]+)</g)].map((m) => m[1])),
});
const sitemap = (b) => ({
  items: count(b, /<loc>/g),
  newest: maxDate([...b.matchAll(/<lastmod>([^<]+)</g)].map((m) => m[1])),
});
const markdown = (b) => ({
  items: count(b, /^#{2,3} /gm),
  newest: (b.match(/^#{2,3} (.+)$/m) || [])[1]?.slice(0, 60) ?? null, // first heading = newest entry
});
const C = {
  hn: (b) => {
    const h = JSON.parse(b).hits;
    return { items: h.length, newest: maxDate(h.map((x) => x.created_at)) };
  },
  hfPapers: (b) => {
    const a = JSON.parse(b);
    return { items: a.length, newest: `max upvotes ${Math.max(0, ...a.map((x) => x.paper?.upvotes ?? 0))}` };
  },
  hfModels: (b) => {
    const a = JSON.parse(b);
    return { items: a.length, newest: maxDate(a.map((x) => x.createdAt)) };
  },
  openrouter: (b) => {
    const a = JSON.parse(b).data;
    return {
      items: a.length,
      newest: a.length ? new Date(Math.max(...a.map((x) => x.created)) * 1000).toISOString() : null,
    };
  },
  alphaxiv: (b) => ({ items: JSON.parse(b).papers.length }),
  techmeme: (b) => ({ items: count(b, /class="clus"/gi) }),
  ainews: (b) => ({
    items: count(b, /<title>(?:<!\[CDATA\[)?\[AINews\]/g),
    newest: feed(b).newest,
  }),
  deepseek: (b) => ({
    items: count(b, /Date:\s*\d{4}-\d{2}-\d{2}/g),
    newest: (b.match(/Date:\s*(\d{4}-\d{2}-\d{2})/) || [])[1] ?? null,
  }),
  feed,
  sitemap,
  markdown,
};

// ---- sources ----------------------------------------------------------------
const HF_ORGS = [
  'openai',
  'google',
  'facebook',
  'meta-llama',
  'mistralai',
  'deepseek-ai',
  'Qwen',
  'microsoft',
  'nvidia',
  'apple',
  'CohereLabs',
  'allenai',
  'moonshotai',
  'zai-org',
  'MiniMaxAI',
  'XiaomiMiMo',
  'tencent',
  'baidu',
  'ByteDance-Seed',
  'stepfun-ai',
  'ibm-granite',
  'LiquidAI',
  'inclusionAI',
  'HuggingFaceTB',
  'amazon',
  'black-forest-labs',
  'xai-org',
];
const GNEWS_QUERIES = [
  '"AI model" release',
  '("new model" OR "model release" OR "open-weight") AI',
  'OpenAI OR Anthropic OR "Google DeepMind" OR Gemini',
  '"Meta AI" OR xAI OR Mistral OR DeepSeek OR Qwen OR Moonshot OR Zhipu',
  'LLM OR "large language model"',
  'AI (regulation OR "AI safety" OR lawsuit OR "executive order" OR "AI Act")',
  '("AI chip" OR Nvidia OR TPU OR "AI data center")',
];
const since36h = Math.floor(now.getTime() / 1000) - 36 * 3600;

const SOURCES = [
  // v1 streams
  {
    name: 'hn_algolia',
    group: 'v1',
    count: C.hn,
    url: `https://hn.algolia.com/api/v1/search_by_date?tags=story&numericFilters=created_at_i>${since36h},points>=25&hitsPerPage=1000`,
  },
  { name: 'techmeme_live', group: 'v1', count: C.techmeme, url: 'https://www.techmeme.com/' },
  // Hourly snapshots (/YYMMDD/hHH00) are blocked by Cloudflare from GitHub's servers (403, 2026-09-25);
  // the river lists every headline of the last few days instead.
  {
    name: 'techmeme_river',
    group: 'v1',
    count: (b) => ({ items: count(b, /class="ritem"/gi) }),
    url: 'https://www.techmeme.com/river',
  },
  { name: 'techmeme_rss', group: 'v1', count: C.feed, url: 'https://www.techmeme.com/feed.xml' },
  { name: 'ainews', group: 'v1', count: C.ainews, url: 'https://www.latent.space/feed' },
  {
    name: 'hf_papers_today',
    group: 'v1',
    count: C.hfPapers,
    url: `https://huggingface.co/api/daily_papers?date=${ymd(now)}`,
  },
  {
    name: 'hf_papers_yesterday',
    group: 'v1',
    count: C.hfPapers,
    url: `https://huggingface.co/api/daily_papers?date=${ymd(new Date(now - 864e5))}`,
  },
  {
    name: 'alphaxiv_hot',
    group: 'v1',
    count: C.alphaxiv,
    url: 'https://api.alphaxiv.org/papers/v3/feed?pageNum=0&pageSize=20&sort=Hot&interval=3%20Days',
  },
  { name: 'openrouter_models', group: 'v1', count: C.openrouter, url: 'https://openrouter.ai/api/v1/models' },
  ...HF_ORGS.map((org) => ({
    name: `hf_org_${org}`,
    group: 'v1',
    count: C.hfModels,
    url: `https://huggingface.co/api/models?author=${org}&sort=createdAt&direction=-1&limit=100`,
  })),
  // Lab Watch lite
  {
    name: 'lab_openai_changelog',
    group: 'v1',
    count: C.markdown,
    url: 'https://developers.openai.com/api/docs/changelog.md',
  },
  {
    name: 'lab_claude_release_notes',
    group: 'v1',
    count: C.markdown,
    url: 'https://platform.claude.com/docs/en/release-notes/overview.md',
  },
  {
    name: 'lab_gemini_changelog',
    group: 'v1',
    count: C.markdown,
    url: 'https://ai.google.dev/gemini-api/docs/changelog.md.txt',
  },
  {
    name: 'lab_xai_release_notes',
    group: 'v1',
    count: C.markdown,
    url: 'https://docs.x.ai/developers/release-notes.md',
  },
  {
    name: 'lab_zai_release_notes',
    group: 'v1',
    count: (b) => ({
      items: count(b, /<Update\b/g),
      newest: (b.match(/<Update[^>]*label="([^"]+)"/) || [])[1] ?? null,
    }),
    url: 'https://docs.z.ai/release-notes/new-released.md',
  },
  { name: 'lab_deepseek_updates', group: 'v1', count: C.deepseek, url: 'https://api-docs.deepseek.com/updates/' },
  { name: 'lab_openai_news_rss', group: 'v1', count: C.feed, url: 'https://openai.com/news/rss.xml' },
  { name: 'lab_deepmind_rss', group: 'v1', count: C.feed, url: 'https://deepmind.google/blog/rss.xml' },
  { name: 'lab_google_research_rss', group: 'v1', count: C.feed, url: 'https://research.google/blog/rss/' },
  { name: 'lab_anthropic_sitemap', group: 'v1', count: C.sitemap, url: 'https://www.anthropic.com/sitemap.xml' },
  { name: 'reddit_localllama', group: 'v1', count: C.feed, url: 'https://www.reddit.com/r/LocalLLaMA/top/.rss?t=day' },
  // candidates: Google News answers from GitHub's servers but stays deferred (docs/DESIGN.md §4 Later)
  ...GNEWS_QUERIES.map((q, i) => ({
    name: `cand_gnews_q${i + 1}`,
    group: 'candidate',
    count: C.feed,
    url: `https://news.google.com/rss/search?q=${encodeURIComponent(`${q} when:1d`)}&hl=en-US&gl=US&ceid=US:en`,
  })),
];

// ---- run ----------------------------------------------------------------------
const PACED_HOSTS = new Set(['news.google.com', 'www.reddit.com']); // ~1 request/s
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function probe(src) {
  const t0 = Date.now();
  const row = {
    name: src.name,
    group: src.group,
    url: src.url,
    status: null,
    ok: false,
    bytes: 0,
    ms: 0,
    items: null,
    newest: null,
    error: null,
  };
  try {
    const res = await fetch(src.url, {
      headers: { 'user-agent': UA },
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = await res.text();
    row.status = res.status;
    row.bytes = Buffer.byteLength(body);
    row.body = body;
    if (res.ok) {
      try {
        Object.assign(row, src.count(body));
      } catch (e) {
        row.error = `parse: ${e.message}`;
      }
      row.ok = row.error === null && row.items > 0;
      if (row.error === null && row.items === 0) row.error = 'empty_parse';
    } else {
      row.error = `HTTP ${res.status}`;
    }
  } catch (e) {
    row.error = e.name === 'TimeoutError' ? 'timeout' : e.message;
  }
  row.ms = Date.now() - t0;
  return row;
}

const only = process.argv.slice(2);
const selected = only.length ? SOURCES.filter((s) => only.some((p) => s.name.startsWith(p))) : SOURCES;
const where = process.env.GITHUB_ACTIONS ? 'actions' : 'local';
const stamp = `${now.toISOString().slice(0, 16).replace(':', '')}Z-${where}`;
const outDir = path.join('out', 'probe', stamp);
fs.mkdirSync(outDir, { recursive: true });

const rows = [];
let lastHost = null;
for (const src of selected) {
  const host = new URL(src.url).host;
  if (PACED_HOSTS.has(host) && host === lastHost) await sleep(1200);
  lastHost = host;
  const row = await probe(src);
  if (row.body !== undefined) {
    fs.writeFileSync(path.join(outDir, `${src.name}.gz`), zlib.gzipSync(row.body));
    delete row.body;
  }
  rows.push(row);
  process.stdout.write(`${row.ok ? 'ok  ' : 'FAIL'} ${src.name}\n`);
}

fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify({ where, at: now.toISOString(), rows }, null, 2));

const fmt = (r) =>
  `| ${r.ok ? 'ok' : '**FAIL**'} | ${r.group} | ${r.name} | ${r.status ?? '-'} | ${r.items ?? '-'} | ${Math.round(r.bytes / 1024)} KB | ${r.ms} ms | ${r.newest ?? ''} | ${r.error ?? ''} |`;
const failed = rows.filter((r) => !r.ok);
const table = [
  `### Source probe (${where}, ${now.toISOString()})`,
  '',
  `${rows.length - failed.length} of ${rows.length} ok. v1 failures: ${
    failed
      .filter((r) => r.group === 'v1')
      .map((r) => r.name)
      .join(', ') || 'none'
  }.`,
  '',
  '| | group | source | status | items | size | time | newest | error |',
  '|---|---|---|---|---|---|---|---|---|',
  ...rows.map(fmt),
].join('\n');
console.log(`\n${table}\n\nSaved to ${outDir}`);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`);
