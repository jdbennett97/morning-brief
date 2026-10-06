#!/usr/bin/env node
// Story labels (docs/LABELS.md): you rate a day's stories on the labeling page, and the labels
// tune and test the engine. This tool builds a day's batch from a run folder and imports the
// labels the page saved, both in the store (lib/store.mjs: Supabase when its keys are set, else
// out/store/).
//
//   node tools/label.mjs prepare <run dir>      -> the day's batch in the store, and the page's
//                                                  documents in out/labels/<day>/ (seeded with ArtifactData)
//   node tools/label.mjs import <labels doc>    -> the day's labels and day row in the store (the day's
//                                                  labels are replaced, so importing again is safe)
//
// A batch is about 40 stories, shuffled: every story the engine shows (cards and the headline
// list, up to 20), 12 random ones from below the bar, and 5 units screening dropped. It
// needs a run through select (the backup judge is enough: it only picks what to show you).
// Labels attach to the stories' member URLs, not to story ids, so they carry over when the
// grouping or the prompts change.

import fs from 'node:fs';
import path from 'node:path';
import { OUTLETS } from '../engine/config.mjs';
import { canon } from '../engine/lib/canon.mjs';
import { accessOf } from '../engine/lib/outlets.mjs';
import { parseProfile } from '../engine/lib/profile.mjs';
import { openStore } from '../engine/lib/store.mjs';
import { truncate } from '../engine/lib/text.mjs';
import { seededShuffle } from '../engine/stages/judge.mjs';

if (fs.existsSync('.env')) process.loadEnvFile('.env');
const store = openStore();
const OVERFLOW_MAX = 20;
const BELOW_SAMPLE = 12;
const DROPPED_SAMPLE = 5;
const MEMBERS_MAX = 6;
// The held-out days for the M0d gates: never used to tune prompts (docs/DESIGN.md §1 test data).
const TEST_DAYS = ['2026-09-26', '2026-10-02'];
const splitOf = (day) => (day >= TEST_DAYS[0] && day <= TEST_DAYS[1] ? 'test' : 'tune');
const X_HANDLE = /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/([^/?#]+)\/status/;
const whereOf = (m) => {
  const h = X_HANDLE.exec(m.url ?? '');
  return h && h[1] !== 'i' ? `x.com/${h[1]}` : m.domain;
};
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

/** A story as the labeling page shows it: no scores, no placement. */
function blindStory(sid, s) {
  const members = s.members.slice(0, MEMBERS_MAX).map((m) => ({
    where: whereOf(m),
    access: accessOf(m.domain),
    date: m.date?.slice(0, 10) ?? null,
    title: truncate(m.title, 200),
    url: m.url,
  }));
  return {
    sid,
    kind: 'story',
    title: truncate(s.primary.title ?? s.headline, 200),
    url: s.primary.url,
    where: s.primary.domain,
    access: accessOf(s.primary.domain),
    date:
      s.earliest_published_at?.slice(0, 10) ??
      s.members
        .map((m) => m.date)
        .filter(Boolean)
        .sort()[0]
        ?.slice(0, 10) ??
      null,
    snippet: truncate(s.members.find((m) => m.snippet)?.snippet?.replace(/\s+/g, ' '), 220) ?? '',
    members,
    n_sources: new Set(s.members.map((m) => m.source)).size,
    urls: s.member_urls,
  };
}

/** A unit screening dropped, shown like a one-member story. */
function blindDropped(u, itemsById) {
  const items = u.item_ids.map((id) => itemsById.get(id)).filter(Boolean);
  return {
    sid: `d_${u.uid}`,
    kind: 'dropped',
    title: truncate(u.title, 200),
    url: u.url,
    where: items[0]?.domain ?? null,
    access: accessOf(items[0]?.domain),
    date: u.earliest_published_at?.slice(0, 10) ?? null,
    snippet: truncate(items.find((i) => i.snippet)?.snippet?.replace(/\s+/g, ' '), 220) ?? '',
    members: items.slice(0, MEMBERS_MAX).map((i) => ({
      where: whereOf(i),
      access: accessOf(i.domain),
      date: i.published_at?.slice(0, 10) ?? null,
      title: truncate(i.title, 200),
      url: i.url,
    })),
    n_sources: u.sources.length,
    urls: [
      ...new Set(
        items
          .flatMap((i) => [i.url, i.discussion_url])
          .filter(Boolean)
          .map(canon)
          .filter(Boolean),
      ),
    ].sort(),
  };
}

async function prepare(runDir) {
  OUTLETS.yours = parseProfile(await store.getProfile()).subscriptions; // the page tags the outlets you can open
  const fetch = read(path.join(runDir, '01-fetch.json'));
  const normalize = read(path.join(runDir, '03-normalize.json'));
  const group = read(path.join(runDir, '04-group.json'));
  const assemble = read(path.join(runDir, '05-assemble.json'));
  const judge = read(path.join(runDir, '06-judge.json'));
  const sel = read(path.join(runDir, '07-select.json'));
  const day = fetch.edition;
  const byId = new Map(assemble.stories.map((s) => [s.story_id, s]));

  const shown = [...sel.tiers.big, ...sel.tiers.worth, ...sel.tiers.lane, ...(sel.tiers.unranked ?? [])];
  const listAll = sel.tiers.list ?? sel.tiers.overflow; // the headline list (D8); runs made before it: overflow
  const overflow = listAll.slice(0, OVERFLOW_MAX);
  const taken = new Set([...shown, ...overflow]);
  const below = seededShuffle(
    assemble.stories.map((s) => s.story_id).filter((id) => !taken.has(id)),
    `${day}:below`,
  ).slice(0, BELOW_SAMPLE);
  const itemsById = new Map(normalize.items.map((i) => [i.id, i]));
  const unitsById = new Map(normalize.units.map((u) => [u.uid, u]));
  const dropped = seededShuffle(
    group.dropped.map((d) => d.uid),
    `${day}:dropped`,
  )
    .slice(0, DROPPED_SAMPLE)
    .map((uid) => unitsById.get(uid))
    .filter(Boolean);

  const stratum = new Map([
    ...shown.map((id) => [id, 'card']),
    ...overflow.map((id) => [id, 'overflow']),
    ...below.map((id) => [id, 'below']),
  ]);
  const stories = seededShuffle(
    [
      ...[...stratum.keys()].map((id) => blindStory(id, byId.get(id))),
      ...dropped.map((u) => blindDropped(u, itemsById)),
    ],
    `${day}:order`,
  );
  const engine = Object.fromEntries(
    [...stratum].map(([id, st]) => {
      const p = sel.placements[id];
      const j = judge.judged[id];
      const s = byId.get(id);
      // `overflowed` is what the page reveals as "Headline only": Worth stories past the card cap, and every headline-list story.
      return [
        id,
        {
          stratum: st,
          placement: p.placement,
          overflowed: Boolean(p.overflowed) || st === 'overflow',
          below_reason: p.below_reason ?? null,
          I: p.I,
          R: p.R,
          rules: p.rules ?? [],
          headline: s.headline,
          event_type: j?.event_type ?? null,
          release_class: j?.release_class ?? null,
          source_quality: j?.source_quality ?? null,
          matched_interest: j?.matched_interest ?? null,
          importance_reason: j?.importance_reason ?? null,
          relevance_reason: j?.relevance_reason ?? null,
          judged_by: j?.judged_by ?? null,
          band: s.evidence.band,
        },
      ];
    }),
  );
  for (const u of dropped)
    engine[`d_${u.uid}`] = {
      stratum: 'dropped',
      placement: 'dropped',
      reason: group.dropped.find((d) => d.uid === u.uid)?.reason ?? null,
    };

  const meta = {
    day,
    split: splitOf(day),
    prepared_at: new Date().toISOString(),
    source_run: runDir.replace(/\\/g, '/'),
    judge_version: judge.judge_version,
    count: stories.length,
    counts: {
      card: shown.length,
      overflow: overflow.length,
      overflow_total: listAll.length,
      below: below.length,
      dropped: dropped.length,
      stories_in_run: assemble.stories.length,
    },
  };
  await store.putLabelDay({ day, split: meta.split, batch: { ...meta, stories, engine } });
  // The page's documents: the blind stories, the engine's snapshot (read only after you finish the day), an empty labels doc.
  const docs = path.join('out', 'labels', day);
  fs.mkdirSync(docs, { recursive: true });
  fs.writeFileSync(path.join(docs, 'day.json'), JSON.stringify({ ...meta, stories }));
  fs.writeFileSync(path.join(docs, 'engine.json'), JSON.stringify({ day, judge_version: judge.judge_version, engine }));
  fs.writeFileSync(
    path.join(docs, 'labels.json'),
    JSON.stringify({ day, labels: {}, day_tag: null, top3: [], done_at: null }),
  );
  fs.writeFileSync(
    path.join(docs, 'index-entry.json'),
    JSON.stringify({ days: { [day]: { split: meta.split, count: meta.count, prepared_at: meta.prepared_at } } }),
  );
  const kb = (f) => (fs.statSync(path.join(docs, f)).size / 1024).toFixed(0);
  console.log(
    `${day} (${meta.split}): ${stories.length} stories (${shown.length} cards, ${overflow.length} of ${listAll.length} in the headline list, ${below.length} below the bar, ${dropped.length} dropped)`,
  );
  console.log(
    `  the batch is in the ${store.backend} store; page documents in ${docs} (day ${kb('day.json')} KB, engine ${kb('engine.json')} KB)`,
  );
}

async function importLabels(docFile) {
  const raw = read(docFile);
  const doc = raw.data ?? raw; // an ArtifactData read saves { ..., data } or the bare document
  const batch = (await store.getLabelDay(doc.day))?.batch;
  if (!batch) throw new Error(`${doc.day}: no batch in the ${store.backend} store (prepare the day first)`);
  const stories = new Map(batch.stories.map((s) => [s.sid, s]));
  const rows = Object.entries(doc.labels ?? {})
    .filter(([, l]) => l?.label)
    .map(([sid, l]) => {
      const s = stories.get(sid);
      if (!s) throw new Error(`${doc.day}: label for ${sid}, which isn't in the batch`);
      return {
        day: doc.day,
        split: batch.split,
        sid,
        kind: s.kind,
        label: l.label,
        reasons: l.reasons ?? [],
        note: l.note ?? '',
        title: s.title,
        urls: s.urls,
        not_same: (l.not_same ?? []).map((i) => s.members[i]?.url).filter(Boolean),
        dup_of: l.dup_of ?? null,
        link: s.url,
        where: s.where,
        blocked: Boolean(l.blocked),
        at: l.at ?? null,
      };
    });
  const day = {
    day: doc.day,
    split: batch.split,
    day_tag: doc.day_tag ?? null,
    top3: (doc.top3 ?? []).map((sid) => ({ sid, title: stories.get(sid)?.title ?? null })),
    labeled: rows.length,
    of: batch.count,
    done_at: doc.done_at ?? null,
  };
  await store.replaceLabels(doc.day, rows);
  await store.putLabelDay({ day: doc.day, split: batch.split, data: day });
  const n = (k) => rows.filter((r) => r.label === k).length;
  const blocked = rows.filter((r) => r.blocked).length;
  console.log(
    `${doc.day}: ${rows.length} of ${batch.count} labeled (must ${n('must')}, want ${n('want')}, meh ${n('meh')}, no ${n('no')})${blocked ? `; ${blocked} links you couldn't open` : ''}${day.day_tag ? `; ${day.day_tag} day` : ''}${doc.done_at ? '; finished' : ''}`,
  );
}

const [cmd, arg] = process.argv.slice(2);
const COMMANDS = { prepare, import: importLabels };
if (!COMMANDS[cmd] || !arg) {
  console.error('usage: node tools/label.mjs prepare <run dir> | import <labels doc json>');
  process.exitCode = 1;
} else
  // exitCode rather than a throw: exiting with open fetch connections trips a libuv assertion on Windows.
  await COMMANDS[cmd](arg).catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
