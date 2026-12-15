// Every tunable in one place (docs/DESIGN.md §7.1). Values come from the design and the
// M0a probe; change them here, not in the adapters.

export const TZ = 'America/Los_Angeles'; // edition dates are local Pacific dates (§7.2)
export const UA = 'morning-brief/0.2 (personal AI news digest)';

// Fetch window: max(36 h, time since the last published edition + 2 h), capped at 72 h (§3.1).
export const WINDOW = { minHours: 36, catchUpHours: 2, maxHours: 72 };

export const HTTP = {
  timeoutMs: 15_000,
  retries: 1, // one retry on network errors, 429 and 5xx
  perHost: 2, // concurrent requests per host
  maxRequests: 250, // per run: about 70 for the streams, up to 80 for a 15-symbol watchlist, headroom
  // min ms between requests: Finnhub's free tier allows 60 a minute, SEC asks for at most 10 a second
  pacedHosts: { 'news.google.com': 1200, 'finnhub.io': 1100, 'data.sec.gov': 150, 'www.sec.gov': 150 },
};
export const SOURCE_TIMEOUT_MS = 60_000;

// Model repos that are re-packagings, not releases (§4).
export const REPACK_RE = /gguf|mlx|awq|gptq|fp8|nvfp4|int4|exl2|uncensored|abliterat/i;

// Vendors: which HF orgs, OpenRouter prefixes and domains belong to whom, and which count as
// top labs for the release rule (decision D2, default = the wider list).
export const VENDORS = {
  openai: { tier1: true, hf: ['openai'], openrouter: ['openai'], domains: ['openai.com'] },
  anthropic: { tier1: true, hf: [], openrouter: ['anthropic'], domains: ['anthropic.com', 'claude.com', 'claude.ai'] },
  google: {
    tier1: true,
    hf: ['google'],
    openrouter: ['google'],
    domains: ['google.com', 'deepmind.google', 'blog.google', 'ai.google.dev', 'research.google'],
  },
  meta: {
    tier1: true,
    hf: ['facebook', 'meta-llama'],
    openrouter: ['meta-llama', 'meta'],
    domains: ['meta.com', 'ai.meta.com', 'research.meta.ai', 'about.fb.com', 'llama.com'],
  },
  xai: { tier1: true, hf: ['xai-org'], openrouter: ['x-ai'], domains: ['x.ai'] },
  qwen: {
    tier1: true,
    hf: ['Qwen'],
    openrouter: ['qwen'],
    domains: ['qwen.ai', 'qwenlm.github.io', 'alibabacloud.com'],
  },
  deepseek: { tier1: true, hf: ['deepseek-ai'], openrouter: ['deepseek'], domains: ['deepseek.com'] },
  moonshot: {
    tier1: true,
    hf: ['moonshotai'],
    openrouter: ['moonshotai'],
    domains: ['moonshot.ai', 'kimi.ai', 'kimi.com'],
  },
  zhipu: { tier1: true, hf: ['zai-org'], openrouter: ['z-ai'], domains: ['z.ai', 'zhipuai.cn', 'bigmodel.cn'] },
  minimax: { tier1: true, hf: ['MiniMaxAI'], openrouter: ['minimax'], domains: ['minimax.io', 'minimaxi.com'] },
  xiaomi: {
    tier1: true,
    hf: ['XiaomiMiMo'],
    openrouter: ['xiaomi'],
    domains: ['mi.com', 'xiaomi.com', 'xiaomimimo.github.io'],
  },
  mistral: { tier1: true, hf: ['mistralai'], openrouter: ['mistralai'], domains: ['mistral.ai'] },
  microsoft: { tier1: false, hf: ['microsoft'], openrouter: ['microsoft'], domains: ['microsoft.com', 'microsoft.ai'] },
  nvidia: { tier1: false, hf: ['nvidia'], openrouter: ['nvidia'], domains: ['nvidia.com'] },
  apple: { tier1: false, hf: ['apple'], openrouter: [], domains: ['apple.com'] },
  cohere: { tier1: false, hf: ['CohereLabs'], openrouter: ['cohere'], domains: ['cohere.com'] },
  ai2: { tier1: false, hf: ['allenai'], openrouter: ['allenai'], domains: ['allenai.org'] },
  amazon: {
    tier1: false,
    hf: ['amazon'],
    openrouter: ['amazon'],
    domains: ['amazon.science', 'aboutamazon.com', 'aws.amazon.com'],
  },
  tencent: { tier1: false, hf: ['tencent'], openrouter: ['tencent'], domains: ['tencent.com'] },
  baidu: { tier1: false, hf: ['baidu'], openrouter: ['baidu'], domains: ['baidu.com'] },
  bytedance: {
    tier1: false,
    hf: ['ByteDance-Seed'],
    openrouter: ['bytedance', 'bytedance-seed'],
    domains: ['bytedance.com'],
  },
  stepfun: { tier1: false, hf: ['stepfun-ai'], openrouter: ['stepfun-ai', 'stepfun'], domains: ['stepfun.com'] },
  ibm: { tier1: false, hf: ['ibm-granite'], openrouter: ['ibm-granite'], domains: ['ibm.com'] },
  liquid: { tier1: false, hf: ['LiquidAI'], openrouter: ['liquid'], domains: ['liquid.ai'] },
  inclusionai: { tier1: false, hf: ['inclusionAI'], openrouter: ['inclusionai'], domains: [] },
  huggingface: { tier1: false, hf: ['HuggingFaceTB'], openrouter: [], domains: ['huggingface.co'] },
  bfl: { tier1: false, hf: ['black-forest-labs'], openrouter: ['black-forest-labs'], domains: ['bfl.ai'] },
};

// Lab Watch lite (§4 stream 8). `id` doubles as the recording label (`lab_<id>`), matching the probe.
// parse:
//   md-entries       one entry per heading at `level` (OpenAI: "### Sep 22" under "## September, 2026";
//                    xAI: "### Grok 4.7" under "## September")
//   md-date-bullets  date headings at `level`, one entry per top-level bullet (Claude, Gemini)
//   zai-updates      <Update label="YYYY-MM-DD" description="GLM-5.3"> blocks
//   deepseek-dates   <h2>Date: YYYY-MM-DD</h2> sections with one <h3> per release
// `page` is the human-readable URL for entries of a changelog (its entries share it).
// maxStalenessDays: how long without a new entry before a "stale feed" notice, from each feed's cadence.
export const LAB_WATCH = [
  {
    id: 'openai_changelog',
    vendor: 'openai',
    type: 'markdown',
    parse: 'md-entries',
    level: 3,
    url: 'https://developers.openai.com/api/docs/changelog.md',
    page: 'https://developers.openai.com/api/docs/changelog',
    maxStalenessDays: 21,
  },
  {
    id: 'claude_release_notes',
    vendor: 'anthropic',
    type: 'markdown',
    parse: 'md-date-bullets',
    level: 3,
    url: 'https://platform.claude.com/docs/en/release-notes/overview.md',
    page: 'https://platform.claude.com/docs/en/release-notes/overview',
    maxStalenessDays: 21,
  },
  {
    id: 'gemini_changelog',
    vendor: 'google',
    type: 'markdown',
    parse: 'md-date-bullets',
    level: 2,
    url: 'https://ai.google.dev/gemini-api/docs/changelog.md.txt',
    page: 'https://ai.google.dev/gemini-api/docs/changelog',
    maxStalenessDays: 21,
  },
  {
    id: 'xai_release_notes',
    vendor: 'xai',
    type: 'markdown',
    parse: 'md-entries',
    level: 3,
    url: 'https://docs.x.ai/developers/release-notes.md',
    page: 'https://docs.x.ai/developers/release-notes',
    maxStalenessDays: 45,
  },
  {
    id: 'zai_release_notes',
    vendor: 'zhipu',
    type: 'markdown',
    parse: 'zai-updates',
    url: 'https://docs.z.ai/release-notes/new-released.md',
    page: 'https://docs.z.ai/release-notes/new-released',
    maxStalenessDays: 60,
  },
  {
    id: 'deepseek_updates',
    vendor: 'deepseek',
    type: 'html',
    parse: 'deepseek-dates',
    url: 'https://api-docs.deepseek.com/updates/',
    page: 'https://api-docs.deepseek.com/updates',
    maxStalenessDays: 60,
  },
  { id: 'openai_news_rss', vendor: 'openai', type: 'rss', url: 'https://openai.com/news/rss.xml', maxStalenessDays: 7 },
  {
    id: 'deepmind_rss',
    vendor: 'google',
    type: 'rss',
    url: 'https://deepmind.google/blog/rss.xml',
    maxStalenessDays: 21,
  },
  {
    id: 'google_research_rss',
    vendor: 'google',
    type: 'rss',
    url: 'https://research.google/blog/rss/',
    maxStalenessDays: 21,
  },
  {
    id: 'anthropic_sitemap',
    vendor: 'anthropic',
    type: 'sitemap',
    url: 'https://www.anthropic.com/sitemap.xml',
    skip: /\/(careers|legal|jobs|events)(\/|$)/,
    maxStalenessDays: 14,
  },
];

// Streams in fetch order. `expected` is the sanity range for entries *parsed* from the source
// (before filtering or diffing); `weekendMin` applies on Saturday and Sunday (edition date, TZ).
export const STREAMS = {
  hn: { family: 'community', minPoints: 25, expected: { min: 20, max: 500 }, maxStalenessDays: 1 },
  techmeme: { family: 'coverage', expected: { min: 5, max: 400 } },
  ainews: { family: 'social', maxIssues: 2, maxIssueChars: 60_000, expected: { min: 1, max: 50 }, maxStalenessDays: 4 },
  hf_papers: { family: 'research', minUpvotes: 15, max: 15, expected: { min: 5, max: 200, weekendMin: 0 } },
  alphaxiv: { family: 'research', pageSize: 20, expected: { min: 5, max: 40 } },
  openrouter: { family: 'official', expected: { min: 100, max: 3000 }, maxStalenessDays: 7 },
  hf_orgs: { family: 'official', limit: 100, expected: { min: 100, max: 5000 }, maxStalenessDays: 7 },
  labwatch: { family: 'official', feeds: LAB_WATCH, maxNewPerFeed: 5, expected: { min: 10, max: 5000 } },
};

// Bootstrap: on the first run of a diff source (no seen-set yet), only emit entries whose own
// timestamp is trustworthy and within this many hours; everything else just fills the seen-set.
export const BOOTSTRAP_HOURS = 48;

// ---- M0c: the LLM stages ------------------------------------------------------------------

// Models (§7.4, decision D1, revised 2026-09-29: GPT-6 Luna on Azure, since the
// Gemini free tier's Flash models answered 503 nearly all day). `judge` scores stories; `bulk`
// extracts AINews events, groups units and writes cards and list summaries; `backup` (Gemini
// Flash-Lite, free, another provider) judges whatever the judge leaves unscored. Luna costs about
// $0.04 a run.
export const LLM = {
  models: { judge: 'azure:gpt-6-luna', bulk: 'azure:gpt-6-luna', backup: 'gemini-3.5-flash-lite' },
  // Always sent explicitly (Gemini thinking level, Azure reasoning effort). On the 9/25 replay
  // Flash-Lite at `low` grouped by topic and `high` fixed most wrong merges; Luna at `high` grouped
  // the gold days with no wrong merges. Extraction at `medium` found 15 events, not 8.
  // judge_backup: the backup model when it judges (M0c gate 5 measures low vs medium).
  thinking: { judge: 'low', judge_backup: 'low', bulk: 'low', group: 'high', extract: 'medium' },
  roles: { group: 'bulk' }, // which model groups
  // group: one call with high thinking, 46-105 s on 130-285 units, but 9/29 (298 units) passed 150 s
  // and fell back to no grouping. Luna writes about 200 tokens/s, so the call's 65K-token cap needs ~330 s.
  timeoutMs: { judge: 240_000, bulk: 150_000, backup: 150_000, group: 360_000 },
  maxCallsPerRun: 50,
  // No new call starts this long after the run began (cap_time), so a day of hung Azure requests
  // ends as a degraded edition inside digest.yml's 45-minute job, not as a cancelled job with no
  // edition. Normal runs take 4-6 minutes; 10/14 took 23 (calls of 138-464 s that usually take 4-110).
  maxRunMs: 30 * 60_000,
  // HTTP requests, retries included: the free tier allows gemini-3.8-flash 20 a day, and failed
  // attempts count (8 = 2 chunks x 4 attempts). A Luna run sends about 30 (judge, extract, group,
  // about 9 cards and up to 15 list summaries).
  maxRequestsPerRun: { 'gemini-3.8-flash': 8, 'azure:gpt-6-luna': 60 },
  // Output counts thinking tokens. Measured days have 130-180 stories (the design assumed ~80):
  // about 62K without judge thinking. 120K is $0.45 at the paid judge price, the per-run cost cap.
  maxTokensPerRun: { input: 250_000, output: 120_000 },
  backoffS: [5, 15, 45], // 4 attempts on 429/500/503/504 or a network error, ±20% jitter
  maxRetryAfterS: 60,
  // Paid prices per million tokens [in, out], to show what a run would cost after an upgrade; the free tier is $0.
  // Azure deployments (named after their model) bill every call against the account (list prices, 2026-09-22).
  paidPrices: { 'gemini-3.8-flash': [0.75, 3.75], 'azure:gpt-6-sol': [2, 10], 'azure:gpt-6-luna': [0.1, 0.5] },
  // Hard limits on billed (Azure) calls, checked before sending: output per call, and a run's spend
  // plus the expected cost of calls in flight. A Sol judge run is about $0.40-0.55 (200 stories).
  billed: { maxOutputTokens: 40_000, maxCostPerRunUsd: 1.0 },
};

// The reader profile (§5.2): Strong / Some / Avoid / Tone / Subscriptions lines. It is personal, so it
// is git-ignored; a published run reads it from the store (the settings table on Supabase). Without
// it, local runs use the shipped example.
export const PROFILE_PATH = 'interests.md';
export const PROFILE_EXAMPLE = 'interests.example.md';

// The store (lib/store.mjs): the files backend's folder, and how many days of state it keeps.
export const STORE = { dir: 'out/store', stateKeepDays: 14 };

// AINews extraction (§3.2 step 1): an issue is cut into parts of about partChars at its section
// headings (issues run 20-31K characters: 2-3 parts), one call per part, at most maxEvents each.
export const AINEWS = { maxEvents: 25, partChars: 12_000 };

// Group and screen (§3.3).
export const GROUP = { maxStoryUnits: 40, keepRate: [0.4, 0.9], recentDays: 14 };

// The watchlist (§3.11): at most maxSymbols from the profile's Watchlist: line; news items kept per
// symbol and for the whole call; days an item or filing stays "already shown"; earnings look-ahead.
export const WATCHLIST = {
  maxSymbols: 15,
  perSymbolItems: 40,
  totalItems: 150,
  seenDays: 3,
  earningsDays: 7,
  newsDates: 4, // at most this many UTC dates of company news (one call each)
  // A hung provider can't hold up the brief: no new request after budgetMs, or after this many
  // failures in a row (a request can take 32 s: a 15 s timeout, a pause and one retry).
  budgetMs: 180_000,
  maxFailuresInARow: 3,
};

// Popularity evidence (§3.4): v1 thresholds fitted to 9/24; refit after 14 days of logs.
export const POPULARITY = {
  hn_points: { strong: 150, very: 400 },
  techmeme_outlets: { strong: 10, very: 15 }, // homepage "More" count; river-only stories are just present
  hf_upvotes: { strong: 75, very: 150 },
  alphaxiv_likes: { strong: 40, very: 100 },
  // AINews: a lead or featured event is strong, never very strong
};

// Judge (§3.5): chunks judged in parallel; members shown per story; a wall-clock budget for the
// judge model and another for the backup (no new calls after it), so a run of dropped
// connections ends as a backup or failed edition inside CI's 45-minute job instead of crashing it.
export const JUDGE = { chunks: 2, maxMembers: 5, snippetChars: 300, budgetMs: 8 * 60_000 };

// Select (§3.6). staleModelHours: a model first listed this long before the window opened is
// not new today (a 1-day buffer, since OpenRouter sometimes lists a model a day before launch).
// inflatedShare: the share of AI stories rated 3+ above which scoring looks inflated (provisional,
// to be fitted on the backfilled September days). listMax / listMinScore: the headline list under
// the cards (D8, decided 2026-09-30): at most 15 stories, and none below importance + relevance 6.
export const SELECT = {
  cardBudget: 8,
  laneMax: 2,
  bigNoticeOver: 4,
  staleModelHours: 24,
  inflatedShare: 0.35,
  listMax: 15,
  listMinScore: 6,
};

// Cards (§3.7): article text read per card or list story, and how many other member URLs to try.
export const CARDS = { articleChars: 6000, fallbackUrls: 2 };

// Outlets for a news story's link (lib/outlets.mjs). Of the outlets that covered a story, it links
// to one you can read: `yours` (your subscriptions, from the profile's Subscriptions line, set at
// startup), then `known` established outlets, then any other site, and `paywall` sites last (hard
// paywalls, and sites "Couldn't open" labels flagged). A subdomain counts as its parent. Edit freely.
export const OUTLETS = {
  yours: [],
  paywall: [
    'theinformation.com',
    'wsj.com',
    'bloomberg.com',
    'bloomberglaw.com',
    'barrons.com',
    'economist.com',
    'businessinsider.com',
    'reuters.com',
    'newyorker.com',
  ],
  known: [
    'apnews.com',
    'npr.org',
    'bbc.com',
    'bbc.co.uk',
    'theguardian.com',
    'latimes.com',
    'cnn.com',
    'nbcnews.com',
    'cbsnews.com',
    'cnbc.com',
    'axios.com',
    'politico.com',
    'semafor.com',
    'thehill.com',
    'theatlantic.com',
    'time.com',
    'fortune.com',
    'fastcompany.com',
    'vox.com',
    'theverge.com',
    'arstechnica.com',
    'wired.com',
    'technologyreview.com',
    'techcrunch.com',
    'engadget.com',
    'theregister.com',
    'zdnet.com',
    'venturebeat.com',
    'geekwire.com',
    '404media.co',
    'platformer.news',
    'therecord.media',
    'spectrum.ieee.org',
    'quantamagazine.org',
    'nature.com',
    'science.org',
  ],
};

// Story memory (§3.9).
export const MEMORY = { keepDays: 60, listedDays: 3 };
