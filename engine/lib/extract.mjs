// Article text for card writing (docs/DESIGN.md §3.7). Takes the *longest* <article>/<main>
// block (DeepMind went from 101 to 4.7K characters with this), and uses the source's own raw
// text where one exists: a Hugging Face repo's README, a GitHub repo's readme API, an arXiv
// abstract page. Requests go through the run's http client, so they are recorded and replay.

import { createHash } from 'node:crypto';
import { parse } from 'node-html-parser';
import { cleanReadme } from '../sources/hf_orgs.mjs';
import { htmlToText, truncate } from './text.mjs';

const MIN_CHARS = 400; // shorter than this is a paywall, a cookie wall or a JS shell

/** The main text of an HTML page. */
export function articleText(html) {
  const root = parse(String(html ?? ''), { blockTextElements: { script: false, style: false, noscript: false } });
  const blocks = root
    .querySelectorAll('article, main')
    .map((b) => htmlToText(b.innerHTML))
    .sort((a, b) => b.length - a.length);
  if (blocks[0]?.length >= MIN_CHARS) return blocks[0];
  return htmlToText((root.querySelector('body') ?? root).innerHTML);
}

/** Where to read a URL from: { url, as: 'html' | 'readme', headers }. */
export function readPlan(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^www\./, '');
  const segs = u.pathname.split('/').filter(Boolean);
  let m;
  if (host === 'huggingface.co' && segs[0] === 'papers' && /^\d{4}\.\d{4,5}$/.test(segs[1] ?? ''))
    return { url: `https://arxiv.org/abs/${segs[1]}`, as: 'html' };
  if (
    host === 'huggingface.co' &&
    segs.length === 2 &&
    !['papers', 'blog', 'spaces', 'datasets', 'docs'].includes(segs[0])
  )
    return { url: `https://huggingface.co/${segs[0]}/${segs[1]}/raw/main/README.md`, as: 'readme' };
  if (host === 'github.com' && segs.length === 2)
    return {
      url: `https://api.github.com/repos/${segs[0]}/${segs[1]}/readme`,
      as: 'readme',
      headers: { accept: 'application/vnd.github.raw' },
    };
  if (host === 'arxiv.org' && (m = /^\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5})/.exec(u.pathname)))
    return { url: `https://arxiv.org/abs/${m[1]}`, as: 'html' };
  return { url, as: 'html' };
}

/** Fetch and extract one URL: { ok, text, url, error }. Never throws. */
export async function readArticle(http, url, maxChars) {
  const plan = readPlan(url);
  if (!plan) return { ok: false, text: null, url, error: 'bad_url' };
  const label = `card_${createHash('sha1').update(plan.url).digest('hex').slice(0, 10)}`;
  const res = await http.get(plan.url, { label, optional: true, headers: plan.headers ?? {} });
  if (!res.ok) return { ok: false, text: null, url: plan.url, error: res.error };
  const text = plan.as === 'html' ? articleText(res.body) : cleanReadme(res.body);
  if (!text || text.length < MIN_CHARS) return { ok: false, text: null, url: plan.url, error: 'too_short' };
  return { ok: true, text: truncate(text, maxChars), url: plan.url, error: null };
}
