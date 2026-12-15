#!/usr/bin/env node
// The store from the command line (engine/lib/store.mjs, tables in db/schema.sql).
//
//   node tools/store.mjs check          can the keys in .env reach every Supabase table, and does a
//                                       write the size of a day's state go through? (free)
//   node tools/store.mjs push-profile   upload interests.md as the profile published runs use
//   node tools/store.mjs profile        print the profile the store holds

import fs from 'node:fs';
import { PROFILE_PATH } from '../engine/config.mjs';
import { parseProfile } from '../engine/lib/profile.mjs';
import { openStore } from '../engine/lib/store.mjs';
import { supabaseClient } from '../engine/lib/supabase.mjs';

if (fs.existsSync('.env')) process.loadEnvFile('.env');
const TABLES = {
  editions: 'edition',
  runs: 'id',
  state: 'edition',
  settings: 'key',
  feedback: 'id',
  label_days: 'day',
  evals: 'id',
};

async function check() {
  const { SUPABASE_URL: url, SUPABASE_SECRET_KEY: key } = process.env;
  if (!url || !key) throw new Error('set SUPABASE_URL and SUPABASE_SECRET_KEY in .env');
  const db = supabaseClient({ url, key });
  for (const [table, column] of Object.entries(TABLES)) {
    const rows = await db.select(table, `select=${column}&limit=1`);
    console.log(`  ${table.padEnd(10)} ok${rows.length ? '' : ' (empty)'}`);
  }
  const big = 'x'.repeat(600_000);
  await db.upsert('settings', [{ key: 'check', value: big }], 'key');
  const back = await db.select('settings', 'key=eq.check');
  await db.remove('settings', 'key=eq.check');
  if (back[0]?.value !== big) throw new Error('a 600 KB write did not read back');
  console.log('Supabase store ok: every table answers, and a 600 KB write round-trips.');
}

async function pushProfile() {
  const text = fs.readFileSync(PROFILE_PATH, 'utf8');
  const p = parseProfile(text); // refuse a profile the engine can't read
  const db = openStore({ backend: 'supabase' });
  await db.putProfile(text);
  console.log(
    `Uploaded ${PROFILE_PATH}: ${p.strong.length} strong, ${p.some.length} some and ${p.avoid.length} avoid interests, ${p.subscriptions.length} subscriptions.`,
  );
  if (p.watchlist.symbols.length && (await db.getWatchlist()) != null)
    console.log("Its Watchlist line isn't used: the page's watchlist box saved a list, which replaces it.");
}

const COMMANDS = {
  check,
  'push-profile': pushProfile,
  profile: async () => console.log(await openStore().getProfile()),
};
const [cmd] = process.argv.slice(2);
if (!COMMANDS[cmd]) {
  console.error('usage: node tools/store.mjs check | push-profile | profile');
  process.exitCode = 1;
} else
  // exitCode rather than a throw: exiting with open fetch connections trips a libuv assertion on Windows.
  await COMMANDS[cmd]().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
