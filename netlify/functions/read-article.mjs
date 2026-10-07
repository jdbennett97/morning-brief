// An article's text for the listen button (text-to-speech), from the engine's own extractor
// (engine/lib/extract.mjs, DESIGN §3.7), so listening reads what the cards were written from.

import { UA } from '../../engine/config.mjs';
import { readArticle } from '../../engine/lib/extract.mjs';
import { authorized, json } from '../lib/gate.mjs';

const MAX_CHARS = 5000; // about 3-4 minutes of speech

// The http client readArticle expects ({ ok, status, body, error }), without the engine's recording.
const live = {
  async get(url, { headers = {} } = {}) {
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,*/*', ...headers },
        redirect: 'follow',
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) return { ok: false, status: res.status, body: null, error: `HTTP ${res.status}` };
      return { ok: true, status: res.status, body: await res.text(), error: null };
    } catch (e) {
      return { ok: false, status: null, body: null, error: e.name === 'TimeoutError' ? 'timed out' : 'fetch failed' };
    }
  },
};

export default async (req) => {
  if (!authorized(req)) return json(401, { error: 'unauthorized' });
  const url = new URL(req.url).searchParams.get('url') ?? '';
  if (!/^https?:\/\//i.test(url)) return json(400, { error: 'missing or bad ?url=' });
  const r = await readArticle(live, url, MAX_CHARS);
  // private: a shared cache must never hand a gated response to someone without the password
  if (r.ok) return json(200, { text: r.text }, { 'cache-control': 'private, max-age=3600' });
  return json(422, { error: `Couldn't read the article (${r.error})` });
};

export const config = { path: '/api/read-article' };
