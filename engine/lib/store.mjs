// Where the engine's data lives between runs (docs/DESIGN.md §7.3): editions, run summaries,
// state, the reader profile, the watchlist saved from the page, feedback (thumbs from the site and
// imported labels), labeled days and evals. One interface, two backends:
//   files     a folder (out/store/ by default), and interests.md for the profile: local runs,
//             tests, a no-key demo
//   supabase  Supabase Postgres through its REST API (tables in db/schema.sql)
// The engine, the tools and the Netlify functions all go through it.

import fs from 'node:fs';
import path from 'node:path';
import { STORE } from '../config.mjs';
import { readProfileFile } from './profile.mjs';
import { loadState, saveState, stateFromDocs, stateToDocs } from './state.mjs';
import { supabaseClient } from './supabase.mjs';

const DAY_MS = 864e5;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const daysBefore = (day, n) => new Date(new Date(`${day}T00:00:00Z`).getTime() - n * DAY_MS).toISOString().slice(0, 10);

// Editions that count as published: a later run that day is skipped unless forced, and the next
// day starts from the last one and the state saved with it.
export const PUBLISHED = ['ok', 'degraded'];

/**
 * `backend` 'files' or 'supabase'; by default Supabase when SUPABASE_URL and SUPABASE_SECRET_KEY
 * are set. Only one of them set is a mistake (a mistyped secret), never a quiet fallback to files.
 */
export function openStore({ backend = null, env = process.env, dir = STORE.dir, fetch } = {}) {
  const keys = Boolean(env.SUPABASE_URL && env.SUPABASE_SECRET_KEY);
  if (!keys && !backend && (env.SUPABASE_URL || env.SUPABASE_SECRET_KEY))
    throw new Error('only one of SUPABASE_URL and SUPABASE_SECRET_KEY is set (set both, or neither for out/store/)');
  const which = backend ?? (keys ? 'supabase' : 'files');
  if (which === 'files') return fileStore(dir);
  if (which !== 'supabase') throw new Error(`unknown store "${which}" (files or supabase)`);
  if (!keys) throw new Error('the supabase store needs SUPABASE_URL and SUPABASE_SECRET_KEY');
  return supabaseStore(supabaseClient({ url: env.SUPABASE_URL, key: env.SUPABASE_SECRET_KEY, fetch }));
}

// A label (tools/label.mjs) is a feedback row: its day is the edition, its label the rating. Its
// fixed tap_id makes a retried insert harmless.
function labelToFeedback(l) {
  const { day, sid, label, note, urls, ...data } = l;
  return {
    tap_id: `labels:${day}:${sid}`,
    at: l.at ?? new Date().toISOString(),
    source: 'labels',
    edition: day,
    story_id: sid,
    rating: label,
    note: note ?? '',
    urls: urls ?? [],
    data,
  };
}
const feedbackToLabel = (f) => ({
  day: f.edition,
  sid: f.story_id,
  label: f.rating,
  note: f.note,
  urls: f.urls,
  ...f.data,
});

function fileStore(root) {
  const p = (...parts) => path.join(root, ...parts);
  const readJson = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null);
  const writeJson = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(value, null, 1)}\n`);
  };
  const readLines = (file) =>
    fs.existsSync(file)
      ? fs
          .readFileSync(file, 'utf8')
          .split('\n')
          .filter((l) => l.trim())
          .map((l) => JSON.parse(l))
      : [];
  const writeLines = (file, rows) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  };
  // The dates a folder holds as <date>.json files or <date>/ folders, oldest first.
  const dates = (dir) =>
    fs.existsSync(dir)
      ? fs
          .readdirSync(dir)
          .map((f) => f.replace(/\.json$/, ''))
          .filter((d) => DATE.test(d))
          .sort()
      : [];
  const feedback = p('feedback.jsonl');

  return {
    backend: 'files',
    getEdition: async (edition) => readJson(p('editions', `${edition}.json`)),
    async lastEdition(before = null) {
      for (const d of dates(p('editions')).reverse()) {
        const row = before && d >= before ? null : readJson(p('editions', `${d}.json`));
        if (PUBLISHED.includes(row?.status)) return row;
      }
      return null;
    },
    putEdition: async (row) => writeJson(p('editions', `${row.edition}.json`), row),
    addRun: async (row) =>
      writeJson(p('runs', `${row.edition}_${row.started_at.slice(11, 23).replace(/[:.]/g, '')}.json`), row),
    async loadState(through) {
      const d = dates(p('state'))
        .filter((x) => x <= through)
        .at(-1);
      return d ? { edition: d, state: loadState(p('state', d)) } : null;
    },
    async saveState(edition, state, keepDays = STORE.stateKeepDays) {
      saveState(state, p('state', edition));
      for (const d of dates(p('state')))
        if (d < daysBefore(edition, keepDays)) fs.rmSync(p('state', d), { recursive: true });
    },
    getProfile: async () => readProfileFile(), // interests.md, edited in place
    getWatchlist: async () => (fs.existsSync(p('watchlist.txt')) ? fs.readFileSync(p('watchlist.txt'), 'utf8') : null),
    async putWatchlist(text) {
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(p('watchlist.txt'), text);
    },
    async addRatings(rows) {
      const all = readLines(feedback);
      const known = new Set(all.map((r) => r.tap_id));
      for (const r of rows) {
        if (r.tap_id && known.has(r.tap_id)) continue; // a retried tap
        all.push(r);
        known.add(r.tap_id);
      }
      writeLines(feedback, all);
    },
    labels: async (day) =>
      readLines(feedback)
        .filter((r) => r.source === 'labels' && r.edition === day)
        .map(feedbackToLabel),
    async replaceLabels(day, labels) {
      const keep = readLines(feedback).filter((r) => !(r.source === 'labels' && r.edition === day));
      writeLines(feedback, [...keep, ...labels.map(labelToFeedback)]);
    },
    getLabelDay: async (day) => readJson(p('label-days', `${day}.json`)),
    async putLabelDay(row) {
      const file = p('label-days', `${row.day}.json`);
      writeJson(file, { ...readJson(file), ...row });
    },
    addEval: async (row) => writeLines(p('evals.jsonl'), [...readLines(p('evals.jsonl')), row]),
  };
}

function supabaseStore(db) {
  const one = (rows) => rows?.[0] ?? null;
  return {
    backend: 'supabase',
    getEdition: async (edition) => one(await db.select('editions', `edition=eq.${edition}`)),
    lastEdition: async (before = null) =>
      one(
        await db.select(
          'editions',
          `status=in.(${PUBLISHED})&${before ? `edition=lt.${before}&` : ''}order=edition.desc&limit=1`,
        ),
      ),
    putEdition: (row) => db.upsert('editions', [row], 'edition'),
    addRun: (row) => db.insert('runs', [row]),
    async loadState(through) {
      const latest = one(await db.select('state', `select=edition&edition=lte.${through}&order=edition.desc&limit=1`));
      if (!latest) return null;
      const rows = await db.select('state', `edition=eq.${latest.edition}`);
      return { edition: latest.edition, state: stateFromDocs(Object.fromEntries(rows.map((r) => [r.name, r.data]))) };
    },
    async saveState(edition, state, keepDays = STORE.stateKeepDays) {
      const rows = Object.entries(stateToDocs(state)).map(([name, data]) => ({ edition, name, data }));
      await db.upsert('state', rows, 'edition,name');
      await db.remove('state', `edition=lt.${daysBefore(edition, keepDays)}`);
    },
    async getProfile() {
      const row = one(await db.select('settings', 'key=eq.profile'));
      if (!row)
        throw new Error('no profile in the settings table (node tools/store.mjs push-profile uploads interests.md)');
      return row.value;
    },
    putProfile: (text) =>
      db.upsert('settings', [{ key: 'profile', value: text, updated_at: new Date().toISOString() }], 'key'),
    getWatchlist: async () => one(await db.select('settings', 'key=eq.watchlist'))?.value ?? null,
    putWatchlist: (text) =>
      db.upsert('settings', [{ key: 'watchlist', value: text, updated_at: new Date().toISOString() }], 'key'),
    addRatings: (rows) => db.insert('feedback', rows, { ignoreDuplicates: 'tap_id' }),
    labels: async (day) =>
      (await db.select('feedback', `source=eq.labels&edition=eq.${day}&order=id`)).map(feedbackToLabel),
    async replaceLabels(day, labels) {
      await db.remove('feedback', `source=eq.labels&edition=eq.${day}`);
      if (labels.length) await db.insert('feedback', labels.map(labelToFeedback), { ignoreDuplicates: 'tap_id' });
    },
    getLabelDay: async (day) => one(await db.select('label_days', `day=eq.${day}`)),
    putLabelDay: (row) => db.upsert('label_days', [row], 'day'),
    addEval: (row) => db.insert('evals', [row]),
  };
}
