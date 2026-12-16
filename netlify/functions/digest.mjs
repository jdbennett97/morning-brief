// The brief for the site (docs/DESIGN.md §3.8): today's edition (by the Pacific date), or the last
// published one while today's isn't out. It reads the store server-side, so the database key never
// reaches the browser.

import { editionDate } from '../../engine/lib/time.mjs';
import { authorized, json, store } from '../lib/gate.mjs';

export default async (req) => {
  if (!authorized(req)) return json(401, { error: 'unauthorized' });
  try {
    const db = store();
    const today = process.env.BRIEF_TODAY ?? editionDate(new Date()); // BRIEF_TODAY: the demo's sample day
    const row = (await db.getEdition(today)) ?? (await db.lastEdition());
    if (!row) return json(404, { error: 'no edition yet' });
    return json(200, { today, trigger: row.trigger, edition: row.data });
  } catch (e) {
    console.error(`digest: ${e.message}`);
    return json(502, { error: "Couldn't read the brief" });
  }
};

export const config = { path: '/api/digest' };
