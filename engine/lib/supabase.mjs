// A small client for Supabase's REST API (PostgREST), with fetch and no SDK. The secret key goes
// in the `apikey` header only, never in a URL or a log line; Supabase refuses it from browsers, so
// it is used only by the engine and the Netlify functions.

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Postgres jsonb and text reject the NUL character, which a scraped headline can carry; files don't mind.
const NUL = String.fromCharCode(0);
const toJson = (body) => JSON.stringify(body, (k, v) => (typeof v === 'string' ? v.replaceAll(NUL, '') : v));

/**
 * { select, insert, upsert, remove } on `${url}/rest/v1/<table>`; `url` is the project URL, with
 * or without the /rest/v1 the dashboard's Data API page shows. `query` is a PostgREST query
 * string ("edition=eq.2026-10-06&order=edition.desc"). Network errors, 429 and 5xx are retried
 * twice; any other failure throws with the status and the start of the response.
 */
export function supabaseClient({ url, key, fetch = globalThis.fetch, backoffMs = [1000, 4000], timeoutMs = 30_000 }) {
  const base = `${String(url)
    .replace(/\/+$/, '')
    .replace(/\/rest\/v1$/, '')}/rest/v1/`;

  async function request(method, table, { query = '', body, prefer } = {}) {
    const headers = { apikey: key, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (prefer) headers.prefer = prefer;
    const payload = body === undefined ? undefined : toJson(body);
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(`${base}${table}${query ? `?${query}` : ''}`, {
          method,
          headers,
          body: payload,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        if (attempt < backoffMs.length) {
          await sleep(backoffMs[attempt]);
          continue;
        }
        throw new Error(`Supabase ${method} ${table}: ${e.cause?.code ?? e.name}`, { cause: e });
      }
      if (RETRY_STATUS.has(res.status) && attempt < backoffMs.length) {
        await sleep(backoffMs[attempt]);
        continue;
      }
      const text = await res.text();
      if (!res.ok) throw new Error(`Supabase ${method} ${table}: HTTP ${res.status} ${text.slice(0, 300)}`);
      return text ? JSON.parse(text) : null;
    }
  }

  return {
    select: (table, query) => request('GET', table, { query }),
    insert: (table, rows, { ignoreDuplicates = null } = {}) =>
      request('POST', table, {
        query: ignoreDuplicates ? `on_conflict=${ignoreDuplicates}` : '',
        body: rows,
        prefer: ignoreDuplicates ? 'resolution=ignore-duplicates,return=minimal' : 'return=minimal',
      }),
    upsert: (table, rows, onConflict) =>
      request('POST', table, {
        query: `on_conflict=${onConflict}`,
        body: rows,
        prefer: 'resolution=merge-duplicates,return=minimal',
      }),
    remove: (table, query) => request('DELETE', table, { query, prefer: 'return=minimal' }),
  };
}
