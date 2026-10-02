#!/usr/bin/env node
// The engine against your labels (data/labels/README.md) and the grouping gold set.
//
//   node tools/eval.mjs <run dir> [<run dir> ...]   labels vs the run's picks (gates L2-L5), misses and junk by likely cause
//   node tools/eval.mjs grouping <run dir> [...]    grouping vs data/labels/gold-groups.json (gate 1)
//
// Labels map onto a run's stories through shared member URLs, so a run with different grouping
// or prompts is scored on the same labels; a story that mixes labeled stories takes the highest
// label. Every labels run appends its numbers to data/labels/eval-history.jsonl.

import fs from 'node:fs';
import path from 'node:path';
import { canon } from '../engine/lib/canon.mjs';
import { hostOf } from '../engine/lib/item.mjs';
import { outletTier } from '../engine/lib/outlets.mjs';

const LABELS = path.join('data', 'labels');
const RANK = { no: 0, meh: 1, want: 2, must: 3 };
const CLEARED = new Set(['big', 'worth', 'lane', 'overflow', 'unranked']);
const CARD = new Set(['big', 'worth', 'lane']);
const isCard = (p) => CARD.has(p.placement) && !p.overflowed; // Worth past the card cap is a headline in the overflow list
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) : []);
const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : 'n/a');
const short = (s, n = 90) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Why the engine and your label disagree, from your reason chips first, then the engine's own numbers. */
function cause(miss, p, label) {
  const r = label.reasons ?? [];
  if (!miss) {
    if (label.blocked) return "a link you couldn't open (outlet)";
    if (r.includes('old_news')) return 'old news (memory / stale-release rule)';
    if (r.includes('not_topic')) return 'relevance (profile)';
    if (r.includes('not_important')) return 'importance (judge)';
    if (r.includes('low_quality') || r.includes('promo')) return 'source quality';
    if (r.includes('not_ai')) return 'screening';
    return 'judge scored too high';
  }
  if (p.placement === 'dropped') return 'screening dropped it';
  if (p.below_reason === 'quality') return 'source quality rule';
  if (p.below_reason === 'repeat' || p.below_reason === 'listed_before') return 'memory';
  if (p.R != null && p.R <= 2) return 'relevance (profile)';
  if (p.I != null && p.I <= 2) return 'importance (judge)';
  return 'the bar (I3 needs R4)';
}

function evalRun(runDir) {
  const fetch = read(path.join(runDir, '01-fetch.json'));
  const day = fetch.edition;
  const labels = readJsonl(path.join(LABELS, 'labels.jsonl')).filter((l) => l.day === day);
  const dayRow = readJsonl(path.join(LABELS, 'days.jsonl')).find((d) => d.day === day);
  if (!labels.length) { console.log(`${day}: no labels yet (${runDir})`); return null; }
  const assemble = read(path.join(runDir, '05-assemble.json'));
  const sel = read(path.join(runDir, '07-select.json'));
  const judge = read(path.join(runDir, '06-judge.json'));
  const normalize = read(path.join(runDir, '03-normalize.json'));
  const group = read(path.join(runDir, '04-group.json'));

  const byUrl = new Map();
  // A member you marked "not the same story" doesn't carry the story's label.
  for (const l of labels) { const off = new Set((l.not_same ?? []).map(canon)); for (const u of l.urls) if (!off.has(u)) (byUrl.get(u) ?? byUrl.set(u, []).get(u)).push(l); }
  const labelOf = (urls) => {
    const hits = [...new Set(urls.flatMap((u) => byUrl.get(u) ?? []))];
    return hits.sort((a, b) => RANK[b.label] - RANK[a.label])[0] ?? null;
  };
  // The run's stories, plus the units screening dropped (as stories that never cleared).
  const itemsById = new Map(normalize.items.map((i) => [i.id, i]));
  const rows = [
    ...assemble.stories.map((s) => ({ id: s.story_id, headline: s.headline, urls: s.member_urls, p: sel.placements[s.story_id], j: judge.judged[s.story_id] })),
    ...group.dropped.map((d) => {
      const u = normalize.units.find((x) => x.uid === d.uid);
      const urls = u.item_ids.map((id) => itemsById.get(id)).flatMap((i) => [i.url, i.discussion_url]).filter(Boolean).map(canon).filter(Boolean);
      return { id: `d_${d.uid}`, headline: u.title, urls, p: { placement: 'dropped', I: null, R: null }, j: null };
    }),
  ].map((r) => ({ ...r, label: labelOf(r.urls) }));

  const labeled = rows.filter((r) => r.label);
  const want = labeled.filter((r) => RANK[r.label.label] >= RANK.want);
  const cards = rows.filter((r) => isCard(r.p));
  const big = rows.filter((r) => r.p.placement === 'big');
  const unlabeledShown = rows.filter((r) => !r.label && CLEARED.has(r.p.placement));
  const misses = want.filter((r) => !CLEARED.has(r.p.placement));
  const listed = new Set(sel.tiers.list ?? sel.tiers.overflow); // the headline list under the cards (D8); runs made before it: overflow
  const inList = (r) => listed.has(r.id);
  const junk = labeled.filter((r) => isCard(r.p) && RANK[r.label.label] <= RANK.meh);
  const m = {
    labeled: labeled.length, stories: rows.length, must_want: want.length,
    big: big.length, big_no_or_meh: big.filter((r) => r.label && RANK[r.label.label] <= RANK.meh).length, big_want: big.filter((r) => r.label?.label === 'want').length,
    must_want_cleared: want.filter((r) => CLEARED.has(r.p.placement)).length, must_want_carded: want.filter((r) => isCard(r.p)).length,
    cards: cards.length, cards_labeled: cards.filter((r) => r.label).length, cards_no: cards.filter((r) => r.label?.label === 'no').length,
    list: listed.size, must_want_listed: want.filter(inList).length, list_meh_no: labeled.filter((r) => inList(r) && RANK[r.label.label] <= RANK.meh).length,
    list_unlabeled: rows.filter((r) => inList(r) && !r.label).length,
    unlabeled_shown: unlabeledShown.length,
  };
  const quiet = dayRow?.day_tag === 'quiet';
  const l5 = quiet ? { cards_allowed: m.must_want + 1, low_cards: cards.filter((r) => r.p.placement !== 'lane' && r.p.I <= 2).length } : null;

  console.log(`\n${day} (${labels[0].split}) · ${runDir}\n  judge ${judge.judge_version} · ${m.labeled} of ${m.stories} stories carry a label${dayRow?.day_tag ? ` · a ${dayRow.day_tag} day` : ''}`);
  console.log(`  L2 Big news: ${m.big} Big, ${m.big_no_or_meh} labeled meh/no (must be 0), ${m.big_want} labeled want`);
  console.log(`  L3 your must/want stories: ${m.must_want}; cleared ${pct(m.must_want_cleared, m.must_want)} (goal 90%), as cards ${pct(m.must_want_carded, m.must_want)} (goal 80%)`);
  console.log(`  L4 cards: ${m.cards}, labeled no ${pct(m.cards_no, m.cards_labeled)} of the ${m.cards_labeled} labeled (goal <= 15%)`);
  console.log(`  Shown as cards or in the headline list (${m.list}): ${pct(m.must_want_carded + m.must_want_listed, m.must_want)} of your must/want; ${m.list_meh_no} list stories labeled meh/no, ${m.list_unlabeled} unlabeled`);
  if (l5) console.log(`  L5 quiet day: ${m.cards} cards vs at most ${l5.cards_allowed}; ${l5.low_cards} cards at importance <= 2 outside the lane (must be 0)`);
  // How well the judge's importance + relevance ranks your must/want above your meh/no (0.5 = chance).
  const aucOf = (xs) => { const pos = xs.filter((x) => x.y), neg = xs.filter((x) => !x.y); if (!pos.length || !neg.length) return null; let s = 0; for (const p of pos) for (const n of neg) s += p.s > n.s ? 1 : p.s === n.s ? 0.5 : 0; return Number((s / (pos.length * neg.length)).toFixed(2)); };
  const yOf = (r) => (RANK[r.label.label] >= RANK.want ? 1 : 0);
  m.judge_auc = aucOf(labeled.filter((r) => r.j).map((r) => ({ y: yOf(r), s: r.j.importance + r.j.relevance })));
  console.log(`  Judge I+R AUC ${m.judge_auc} (your must/want above meh/no; 0.5 = chance)`);
  const line = (r) => `    ${r.label.label.padEnd(4)} ${String(r.p.overflowed ? 'overflow' : r.p.placement === 'below' && inList(r) ? 'list' : r.p.placement).padEnd(8)} ${r.p.I != null ? `I${r.p.I}·R${r.p.R}` : '     '}  ${short(r.headline)}`;
  if (misses.length) {
    console.log(`  Missed (your must/want below the bar): ${misses.length}`);
    for (const r of misses.sort((a, b) => RANK[b.label.label] - RANK[a.label.label])) console.log(`${line(r)}\n        why: ${cause(true, r.p, r.label)}${r.j ? ` · judge: ${short(r.j.importance_reason ?? '', 110)}` : ''}${r.label.note ? ` · you: ${r.label.note}` : ''}`);
  }
  if (junk.length) {
    console.log(`  Shown but you said meh/no: ${junk.length}`);
    for (const r of junk) console.log(`${line(r)}\n        why: ${cause(false, r.p, r.label)}${r.j ? ` · judge: ${short(r.j.importance_reason ?? '', 110)}` : ''}${r.label.note ? ` · you: ${r.label.note}` : ''}`);
  }
  const blocked = labels.filter((l) => l.blocked);
  if (blocked.length) {
    const hosts = Object.entries(blocked.reduce((t, l) => { const h = hostOf(l.link) ?? '?'; t[h] = (t[h] ?? 0) + 1; return t; }, {})).sort((a, b) => b[1] - a[1]);
    console.log(`  Links you couldn't open: ${blocked.length} (${hosts.map(([h, c]) => `${h}${c > 1 ? ` x${c}` : ''}${['paywall', 'yours'].includes(outletTier(h)) ? '' : ' (not in the OUTLETS paywall list)'}`).join(', ')})`);
  }
  if (unlabeledShown.length) console.log(`  ${unlabeledShown.length} shown stories have no label yet (a top-up batch would cover them)`);
  fs.appendFileSync(path.join(LABELS, 'eval-history.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), day, run: runDir.replace(/\\/g, '/'), judge_version: judge.judge_version, ...m, l5 })}\n`);
  return m;
}

function evalGrouping(runDir) {
  const gold = read(path.join(LABELS, 'gold-groups.json'));
  const day = read(path.join(runDir, '01-fetch.json')).edition;
  const g = gold[day];
  if (!g) { console.log(`${day}: no gold set`); return null; }
  const normalize = read(path.join(runDir, '03-normalize.json'));
  const group = read(path.join(runDir, '04-group.json'));
  // Gold units -> this run's units, by a shared canonical URL or item id.
  const runOf = {};
  for (const [gid, gu] of Object.entries(g.units)) {
    const urls = new Set(gu.urls);
    const items = new Set(gu.items);
    runOf[gid] = normalize.units.filter((u) => u.keys.some((k) => k.startsWith('url:') && urls.has(k.slice(4))) || u.item_ids.some((i) => items.has(i))).map((u) => u.uid);
  }
  // Units screened out as one story (dropped[].story, since grouping screens per story) are a
  // merge like a kept story: for recall, precision and the must-nots alike.
  const screened = Object.values(Object.groupBy(group.dropped.filter((d) => d.story != null), (d) => d.story)).map((ds) => ({ unit_ids: ds.map((d) => d.uid), headline: '(screened out)', screened: true }));
  const all = [...group.stories, ...screened];
  const storyOf = new Map();
  all.forEach((s, n) => s.unit_ids.forEach((uid) => storyOf.set(uid, n)));
  const together = (a, b) => runOf[a].some((x) => runOf[b].some((y) => storyOf.get(x) != null && storyOf.get(x) === storyOf.get(y)));
  // Gold groups (transitive), for scoring every pair the run merged.
  const parent = Object.fromEntries(Object.keys(g.units).map((u) => [u, u]));
  const find = (u) => (parent[u] === u ? u : (parent[u] = find(parent[u])));
  for (const [a, b] of g.same) parent[find(a)] = find(b);
  const goldOf = new Map(Object.entries(runOf).flatMap(([gid, uids]) => uids.map((uid) => [uid, gid])));
  // A merged pair is scored only when both units are in the gold set; pairs with a unit the gold
  // set doesn't cover (9/24: most of the 14-unit Meta Connect story, one story by D7) are counted
  // apart, with the stories they come from.
  let pairs = 0;
  let right = 0;
  const unscored = [];
  for (const s of all) {
    let n = 0;
    for (let i = 0; i < s.unit_ids.length; i++) {
      for (let j = i + 1; j < s.unit_ids.length; j++) {
        const a = goldOf.get(s.unit_ids[i]);
        const b = goldOf.get(s.unit_ids[j]);
        if (!a || !b) { n++; continue; }
        pairs++;
        if (find(a) === find(b)) right++;
      }
    }
    if (n) unscored.push({ n, units: s.unit_ids.length, headline: s.headline });
  }
  unscored.sort((a, b) => b.n - a.n);
  const found = g.same.filter(([a, b]) => together(a, b));
  const foundScreened = found.filter(([a, b]) => runOf[a].some((x) => all[storyOf.get(x)]?.screened)).length;
  const violations = g.different.filter(([a, b]) => together(a, b));
  const unmapped = Object.entries(runOf).filter(([, u]) => !u.length).map(([gid]) => gid);
  const nUnscored = unscored.reduce((t, x) => t + x.n, 0);
  console.log(`${day} · ${runDir}: precision ${pairs ? (right / pairs).toFixed(2) : 'n/a'} (${right}/${pairs} scored merged pairs right), recall ${(found.length / g.same.length).toFixed(2)} (${found.length}/${g.same.length}${foundScreened ? `, ${foundScreened} inside screened-out stories` : ''}), must-not violations ${violations.length}${violations.length ? ` [${violations.map((p) => p.join('~')).join(' ')}]` : ''}${unmapped.length ? `; gold units not found in this run: ${unmapped.join(' ')}` : ''}`);
  if (nUnscored) console.log(`  ${nUnscored} merged pairs outside the gold set, from ${unscored.length} stories; largest: ${unscored.slice(0, 3).map((x) => `"${short(x.headline, 60)}" (${x.units} units)`).join(', ')}`);
  return { right, pairs, found: found.length, same: g.same.length, violations: violations.length };
}

const args = process.argv.slice(2);
if (args[0] === 'grouping' && args.length > 1) {
  const r = args.slice(1).map(evalGrouping).filter(Boolean);
  if (r.length > 1) {
    const s = (k) => r.reduce((t, x) => t + x[k], 0);
    console.log(`overall: precision ${(s('right') / s('pairs')).toFixed(3)}, recall ${(s('found') / s('same')).toFixed(3)}, must-not violations ${s('violations')} (gate 1: >= 0.95, >= 0.85, 0)`);
  }
} else if (args.length) args.forEach(evalRun);
else { console.error('usage: node tools/eval.mjs <run dir> ... | grouping <run dir> ...'); process.exitCode = 1; }
