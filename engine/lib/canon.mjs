// URL canonicalization and identity keys (docs/DESIGN.md §3.2).

import { decodeEntities } from './text.mjs';

const TRACKING = /^(utm_.*|fbclid|gclid|dclid|mc_.*|ref|ref_src|ref_url|sp|st|oc|cmpid|smid|mkt_tok|trk|si|igshid|at_.*|guccounter|__.*|_hs.*|share|sh)$/i;
const STRIP_HOST = /^(www|m|mobile|amp)\./;
const LISTING = new Set(['news', 'blog', 'blogs', 'research', 'index', 'press', 'updates', 'releases', 'changelog', 'articles', 'posts', 'category', 'tag', 'tags', 'topics', 'latest']);
const HF_RESERVED = new Set(['papers', 'blog', 'spaces', 'datasets', 'docs', 'models', 'collections', 'organizations', 'learn', 'settings', 'join', 'login', 'pricing', 'chat', 'api', 'tasks', 'posts', 'enterprise', 'inference-endpoints', 'new']);

/** Canonical form of a URL for identity comparisons, or null if it isn't an http(s) URL. */
export function canon(raw) {
  let u;
  try { u = new URL(decodeEntities(String(raw ?? '').trim())); } catch { return null; }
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

  let path = u.pathname.replace(/\/{2,}/g, '/').replace(/(\/amp|\.amp)$/i, '').replace(/\/+$/, '');
  let m;
  if (host === 'arxiv.org' && (m = /^\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?$/.exec(path))) path = `/abs/${m[1]}`;
  if (host === 'x.com' && (m = /^\/[^/]+\/status(?:es)?\/(\d+)/.exec(path))) path = `/i/status/${m[1]}`;
  if (host === 'threadreaderapp.com' && (m = /^\/thread\/(\d+)/.exec(path))) { u.hostname = 'x.com'; path = `/i/status/${m[1]}`; }
  if (host === 'youtu.be' && path.length > 1) { u.hostname = 'youtube.com'; u.search = `?v=${path.slice(1)}`; path = '/watch'; }
  u.pathname = path || '/';
  const out = u.toString();
  return out.endsWith('/') && u.pathname === '/' && !u.search ? out.slice(0, -1) : out;
}

/** True for homepages and section indexes ("/", "/news", "/blog"...): never identity keys. */
export function isListingPage(canonical) {
  let u;
  try { u = new URL(canonical); } catch { return true; }
  const segs = u.pathname.split('/').filter(Boolean);
  return segs.length === 0 || (segs.length === 1 && LISTING.has(segs[0].toLowerCase()) && !u.search);
}

/** Identity keys derivable from one canonical URL (besides url:). */
export function urlIdKeys(canonical) {
  const keys = [];
  let u;
  try { u = new URL(canonical); } catch { return keys; }
  const host = u.hostname;
  const segs = u.pathname.split('/').filter(Boolean);
  let m;
  if (host === 'arxiv.org' && (m = /^\/abs\/(\d{4}\.\d{4,5})$/.exec(u.pathname))) keys.push(`arxiv:${m[1]}`);
  if (host === 'huggingface.co' && segs[0] === 'papers' && /^\d{4}\.\d{4,5}$/.test(segs[1] ?? '')) keys.push(`arxiv:${segs[1]}`);
  if (host === 'alphaxiv.org' && ['abs', 'overview'].includes(segs[0]) && (m = /^(\d{4}\.\d{4,5})(?:v\d+)?$/.exec(segs[1] ?? ''))) keys.push(`arxiv:${m[1]}`);
  if (host === 'huggingface.co' && segs.length >= 2 && !HF_RESERVED.has(segs[0])) keys.push(`hf:${segs[0]}/${segs[1]}`.toLowerCase());
  if (host === 'github.com' && segs.length === 2) keys.push(`gh:${segs[0]}/${segs[1].replace(/\.git$/, '')}`.toLowerCase()); // repo roots only
  if (host === 'news.ycombinator.com' && u.pathname === '/item' && (m = u.searchParams.get('id'))) keys.push(`hnitem:${m}`);
  if ((host === 'reddit.com' || host === 'old.reddit.com') && segs[0] === 'r' && segs[2] === 'comments' && segs[3]) keys.push(`reddit:${segs[3]}`);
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
  return String(id ?? '').toLowerCase().trim()
    .replace(/^[^/]+\//, '')
    .replace(/-(\d{4}-\d{2}-\d{2}|\d{8}|\d{2}-\d{4})$/, '')
    .replace(/[._\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Model family: the name up to and including its version number, so tiers and sizes of one
 * release group together while different model lines stay apart.
 *   gpt-6-sol, gpt-6-luna -> gpt-6      mimo-v2-6-pro-rl -> mimo-v2-6     claude-opus-5-5 -> claude-opus-5-5
 *   gemini-3-8-flash-tts -> gemini-3-8  gemma-4-27b-it -> gemma-4         qwen-image-2-1 -> qwen-image-2-1
 * Returns null when the id has no version number.
 */
export function modelFamily(norm) {
  const t = String(norm ?? '').split('-').filter(Boolean);
  const i = t.findIndex((x) => /\d/.test(x));
  if (i < 0) return null;
  let end = i;
  while (end + 1 < t.length && /^\d+$/.test(t[end + 1])) end++;
  return t.slice(0, end + 1).join('-');
}

/** A model slug in an official URL path, e.g. anthropic.com/claude-opus-5-5 -> claude-opus-5-5. */
export function modelSlugFromUrl(canonical) {
  let u;
  try { u = new URL(canonical); } catch { return null; }
  const last = u.pathname.split('/').filter(Boolean).pop() ?? '';
  const t = last.toLowerCase().split('-');
  // Short, starts with a word, contains a version-like token: "claude-opus-5-5", "gpt-6-sol".
  return t.length >= 2 && t.length <= 5 && /^[a-z]+$/.test(t[0]) && t.some((x) => /^v?\d+(\.\d+)?$/.test(x)) ? normModel(last) : null;
}
