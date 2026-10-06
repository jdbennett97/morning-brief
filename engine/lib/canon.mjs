// URL canonicalization and identity keys (docs/DESIGN.md §3.2).

import { decodeEntities } from './text.mjs';

// Tracking parameters, plus per-share gift and access tokens (NYT, Bloomberg/FT, WSJ, Verge, WaPo, FT, Bloomberg Law, Atlantic).
const TRACKING =
  /^(utm_.*|fbclid|gclid|dclid|mc_.*|ref|ref_src|ref_url|sp|st|oc|cmpid|smid|mkt_tok|trk|si|igshid|at_.*|guccounter|__.*|_hs.*|share|sh|unlocked_article_code|accesstoken|reflink|view_token|pwapi_token|itid|sharetype|giftcopy|taid|gift)$/i;
const STRIP_HOST = /^(www|m|mobile|amp)\./;
const LISTING = new Set([
  'news',
  'blog',
  'blogs',
  'research',
  'index',
  'press',
  'updates',
  'releases',
  'changelog',
  'articles',
  'posts',
  'category',
  'tag',
  'tags',
  'topics',
  'latest',
]);
const HF_RESERVED = new Set([
  'papers',
  'blog',
  'spaces',
  'datasets',
  'docs',
  'models',
  'collections',
  'organizations',
  'learn',
  'settings',
  'join',
  'login',
  'pricing',
  'chat',
  'api',
  'tasks',
  'posts',
  'enterprise',
  'inference-endpoints',
  'new',
]);

/** Canonical form of a URL for identity comparisons, or null if it isn't an http(s) URL. */
export function canon(raw) {
  let u;
  try {
    u = new URL(decodeEntities(String(raw ?? '').trim()));
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol)) return null;
  u.protocol = 'https:';
  u.hash = '';
  u.port = '';
  let host = u.hostname.toLowerCase().replace(STRIP_HOST, '');
  if (host === 'twitter.com' || host === 'mobile.twitter.com') host = 'x.com';
  u.hostname = host;

  const params = [...u.searchParams.entries()].filter(([k]) => !TRACKING.test(k) && !(host === 'x.com' && k === 's'));
  params.sort(([a], [b]) => a.localeCompare(b));
  u.search = '';
  for (const [k, v] of params) u.searchParams.append(k, v);

  let path = u.pathname
    .replace(/\/{2,}/g, '/')
    .replace(/(\/amp|\.amp)$/i, '')
    .replace(/\/+$/, '');
  let m;
  if (host === 'arxiv.org' && (m = /^\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?$/.exec(path)))
    path = `/abs/${m[1]}`;
  if (host === 'x.com' && (m = /^\/[^/]+\/status(?:es)?\/(\d+)/.exec(path))) path = `/i/status/${m[1]}`;
  if (host === 'threadreaderapp.com' && (m = /^\/thread\/(\d+)/.exec(path))) {
    u.hostname = 'x.com';
    path = `/i/status/${m[1]}`;
  }
  if (host === 'youtu.be' && path.length > 1) {
    u.hostname = 'youtube.com';
    u.search = `?v=${path.slice(1)}`;
    path = '/watch';
  }
  u.pathname = path || '/';
  const out = u.toString();
  return out.endsWith('/') && u.pathname === '/' && !u.search ? out.slice(0, -1) : out;
}

/** True for homepages and section indexes ("/", "/news", "/blog"...): never identity keys. */
export function isListingPage(canonical) {
  let u;
  try {
    u = new URL(canonical);
  } catch {
    return true;
  }
  const segs = u.pathname.split('/').filter(Boolean);
  return segs.length === 0 || (segs.length === 1 && LISTING.has(segs[0].toLowerCase()) && !u.search);
}

/** Identity keys derivable from one canonical URL (besides url:). */
export function urlIdKeys(canonical) {
  const keys = [];
  let u;
  try {
    u = new URL(canonical);
  } catch {
    return keys;
  }
  const host = u.hostname;
  const segs = u.pathname.split('/').filter(Boolean);
  let m;
  if (host === 'arxiv.org' && (m = /^\/abs\/(\d{4}\.\d{4,5})$/.exec(u.pathname))) keys.push(`arxiv:${m[1]}`);
  if (host === 'huggingface.co' && segs[0] === 'papers' && /^\d{4}\.\d{4,5}$/.test(segs[1] ?? ''))
    keys.push(`arxiv:${segs[1]}`);
  if (
    host === 'alphaxiv.org' &&
    ['abs', 'overview'].includes(segs[0]) &&
    (m = /^(\d{4}\.\d{4,5})(?:v\d+)?$/.exec(segs[1] ?? ''))
  )
    keys.push(`arxiv:${m[1]}`);
  // Repo pages and files only: a discussion thread (/discussions/12, often a bug report) is not the release.
  if (
    host === 'huggingface.co' &&
    segs.length >= 2 &&
    !HF_RESERVED.has(segs[0]) &&
    (segs.length === 2 || ['tree', 'blob', 'resolve'].includes(segs[2]))
  )
    keys.push(`hf:${segs[0]}/${segs[1]}`.toLowerCase());
  if (host === 'github.com' && segs.length === 2)
    keys.push(`gh:${segs[0]}/${segs[1].replace(/\.git$/, '')}`.toLowerCase()); // repo roots only
  if (host === 'news.ycombinator.com' && u.pathname === '/item' && (m = u.searchParams.get('id')))
    keys.push(`hnitem:${m}`);
  if ((host === 'reddit.com' || host === 'old.reddit.com') && segs[0] === 'r' && segs[2] === 'comments' && segs[3])
    keys.push(`reddit:${segs[3]}`);
  if (host === 'redd.it' && segs[0]) keys.push(`reddit:${segs[0]}`);
  if (host === 'x.com' && (m = /^\/i\/status\/(\d+)$/.exec(u.pathname))) keys.push(`x:${m[1]}`);
  return keys;
}

/**
 * Normalized model id: lowercase, no vendor prefix, no date suffix, separators as '-'.
 *   anthropic/claude-opus-5.5 and claude-opus-5-5 -> claude-opus-5-5
 *   openai/gpt-6-sol-20260922 -> gpt-6-sol
 */
export function normModel(id) {
  return String(id ?? '')
    .toLowerCase()
    .trim()
    .replace(/^[^/]+\//, '')
    .replace(/-(\d{4}-\d{2}-\d{2}|\d{8}|\d{2}-\d{4})$/, '')
    .replace(/[._\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

// A parameter-count token: 27b, 0.6b, a3b (active), e4b, 8x7b, 300m.
const SIZE = /^[ae]?\d+(\.\d+)?[bmkt]$|^\d+x\d+(\.\d+)?b$/;

/**
 * Model family of a raw model id (before normModel, so "0.6B" still reads as one size): the name
 * without size tokens, up to and including its version number, so tiers and sizes of one release
 * group together while different model lines stay apart. With only a size, the name minus sizes.
 *   gpt-6-sol, gpt-6-luna -> gpt-6      MiMo-V2.6-Pro-RL -> mimo-v2-6       claude-opus-5.5 -> claude-opus-5-5
 *   gemini-3.8-flash-tts -> gemini-3-8  gemma-4-27b-it -> gemma-4           Qwen3.8-0.6B, Qwen3.8-27B -> qwen3-8
 *   gpt-oss-20b, gpt-oss-120b -> gpt-oss                                    qwen-image-2.1 -> qwen-image-2-1
 * Returns null when the id has no number at all.
 */
export function modelFamily(id) {
  const raw = String(id ?? '')
    .toLowerCase()
    .trim()
    .replace(/^[^/]+\//, '')
    .replace(/-(\d{4}-\d{2}-\d{2}|\d{8}|\d{2}-\d{4})$/, '');
  const t = raw.split(/[-_\s]+/).filter((x) => x && !SIZE.test(x));
  if (!/\d/.test(raw) || !t.length) return null;
  const i = t.findIndex((x) => /\d/.test(x));
  if (i < 0) return normModel(t.join('-'));
  let end = i;
  while (end + 1 < t.length && /^\d{1,2}$/.test(t[end + 1])) end++; // claude-opus-5-5 written with hyphens
  return normModel(t.slice(0, end + 1).join('-'));
}

/**
 * A model name in a short official title or URL slug, after a leading "Introducing" and before
 * a colon: "Introducing GPT-6 Sol and Luna" -> gpt-6-sol-and-luna, anthropic.com/claude-opus-5-5
 * -> claude-opus-5-5. It must be short (2-5 words), start with a word and have a version number,
 * so headlines like "Better prompt caching for GPT-6" don't count.
 */
export function modelNameIn(text) {
  const s = String(text ?? '')
    .toLowerCase()
    .split(/\s*[:|—–]\s/)[0]
    .trim()
    .replace(/[\s_,]+/g, '-')
    .replace(/[^a-z0-9.-]/g, '')
    .replace(/^(introducing|announcing|meet|releasing|launching|say-hello-to)-/, '');
  const t = s.split('-').filter(Boolean);
  return t.length >= 2 && t.length <= 5 && /^[a-z]+$/.test(t[0]) && t.some((x) => /^v?\d+(\.\d+)?$/.test(x)) ? s : null;
}

/** A model slug in an official URL path, e.g. anthropic.com/claude-opus-5-5 -> claude-opus-5-5. */
export function modelSlugFromUrl(canonical) {
  let u;
  try {
    u = new URL(canonical);
  } catch {
    return null;
  }
  const name = modelNameIn(u.pathname.split('/').filter(Boolean).pop() ?? '');
  return name ? normModel(name) : null;
}
