// What the Netlify functions share: the password gate, JSON responses, and the store. Kept outside
// netlify/functions/, where every file would be deployed as a function.

import { timingSafeEqual } from 'node:crypto';
import { openStore } from '../../engine/lib/store.mjs';

export const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });

/** Whether the request carries the site password (SHARED_SECRET) in its x-digest-key header. */
export function authorized(req, secret = process.env.SHARED_SECRET ?? '') {
  const given = Buffer.from(req.headers.get('x-digest-key') ?? '');
  const want = Buffer.from(secret);
  return want.length > 0 && given.length === want.length && timingSafeEqual(given, want);
}

/** On Netlify always Supabase (a missing key is an error, not an empty site); server.mjs sets BRIEF_STORE. */
export const store = () => openStore({ backend: process.env.BRIEF_STORE ?? 'supabase' });
