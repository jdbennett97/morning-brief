// The watchlist box on the page (docs/DESIGN.md §3.11, W2). GET answers the list the next run will
// use; POST saves the whole list, as a Watchlist line ("AAPL, MSFT (Microsoft; Satya Nadella)"), in
// the store's `watchlist` setting, which replaces the profile's line from then on. Only the format
// is checked here: the Finnhub key stays in Actions, so a symbol Finnhub doesn't know shows up as
// a notice in the next brief.

import { WATCHLIST } from '../../engine/config.mjs';
import { activeWatchlist, parseProfile, parseWatchlist } from '../../engine/lib/profile.mjs';
import { authorized, json, store } from '../lib/gate.mjs';

const MAX_TEXT = 4000; // 15 entries of up to 200 characters (the page's field), with room to spare

export default async (req) => {
  if (req.method !== 'GET' && req.method !== 'POST') return json(405, { error: 'method not allowed' });
  if (!authorized(req)) return json(401, { error: 'unauthorized' });
  if (req.method === 'GET') {
    try {
      const db = store();
      // `rejected`: entries of the profile line that aren't a symbol, so the box can show them
      const { symbols, rejected } = activeWatchlist(parseProfile(await db.getProfile()), await db.getWatchlist());
      return json(200, { symbols, rejected });
    } catch (e) {
      console.error(`watchlist: ${e.message}`);
      return json(502, { error: "Couldn't read the watchlist" });
    }
  }
  let text;
  try {
    text = (await req.json()).watchlist;
  } catch {
    return json(400, { error: 'bad JSON' });
  }
  if (typeof text !== 'string' || text.length > MAX_TEXT) return json(400, { error: 'send the list as text' });
  const { symbols, rejected } = parseWatchlist(text);
  if (rejected.length)
    return json(400, {
      error: `Not saved. Not a symbol, a repeat, or past the ${WATCHLIST.maxSymbols}-symbol limit: ${rejected.join(', ')}`,
    });
  try {
    await store().putWatchlist(text.trim());
    return json(200, { symbols });
  } catch (e) {
    console.error(`watchlist: ${e.message}`);
    return json(502, { error: "Couldn't save the watchlist" });
  }
};

export const config = { path: '/api/watchlist' };
