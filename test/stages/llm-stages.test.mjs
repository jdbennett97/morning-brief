import { test } from 'node:test';
import assert from 'node:assert/strict';
import ainews from '../../engine/sources/ainews.mjs';
import { makeItem } from '../../engine/lib/item.mjs';
import { parseProfile } from '../../engine/lib/profile.mjs';
import extractStage from '../../engine/stages/extract.mjs';
import groupStage, { checkGrouping, recentShown, unitLines } from '../../engine/stages/group.mjs';
import judgeStage, { checkJudged, seededShuffle } from '../../engine/stages/judge.mjs';
import { normalize } from '../../engine/stages/normalize.mjs';
import { fakeLlm, fixture, runAdapter } from '../helpers.mjs';

const PROFILE = parseProfile('Strong interest in: large language models, AI agents.\nSome interest in: semiconductors.\nAvoid: crypto price moves.\nTone: prefer primary sources.');

// ---- AINews extraction --------------------------------------------------------------------

test('extract: events name links by number; unknown numbers are ignored; one lead; an event without links points at the issue', async () => {
  const fetched = await runAdapter(ainews, { stream: 'ainews', now: '2026-09-25T18:34:00Z', bodies: { ainews: fixture('ainews', 'ainews.xml') } });
  const issue = fetched.items[0];
  assert.match(issue.extra.text, /\[2\]/, 'links are marked [n] in the issue text');
  const llm = fakeLlm(() => ({ events: [
    { title: 'OpenAI ships a thing', summary: 'It shipped.', links: [2, 99, 2, 1], prominence: 'lead' },
    { title: 'A second event', summary: 'Also.', links: [], prominence: 'lead' },
  ] }));
  const out = await extractStage.run({ llm }, { fetch: { items: fetched.items } });
  const events = out.items.filter((i) => i.id.startsWith(`${issue.id}:`));
  assert.equal(events.length, 2);
  assert.equal(events[0].url, issue.extra.links[1]);
  assert.deepEqual(events[0].aliases, [issue.extra.links[0]]);
  assert.deepEqual([events[0].engagement.prominence, events[1].engagement.prominence], ['lead', 'featured']);
  assert.equal(events[1].url, issue.url);
  assert.equal(events[1].extra.shared_page, true, "the issue URL is shared by all its events, so it isn't a key");
  assert.ok(!out.items.some((i) => i.id === issue.id), 'the issue itself is replaced by its events');
});

test('extract: a failed call leaves a notice and no events', async () => {
  const fetched = await runAdapter(ainews, { stream: 'ainews', now: '2026-09-25T18:34:00Z', bodies: { ainews: fixture('ainews', 'ainews.xml') } });
  const out = await extractStage.run({ llm: fakeLlm(() => ({ error: 'HTTP 503: overloaded' })) }, { fetch: { items: fetched.items } });
  assert.equal(out.items.filter((i) => i.source === 'ainews').length, 0);
  assert.match(out.notices[0].text, /AINews extraction failed/);
});

// ---- group and screen ---------------------------------------------------------------------

let seq = 0;
const item = (f) => makeItem({ id: `x:${++seq}`, source: 'hn', family: 'community', title: 'T', url: `https://site${seq}.com/p`, engagement: { points: 30 }, ...f });
const units = (items) => normalize(items).units;

test('group: duplicates keep their first placement, unknown ids are ignored, missing units become singletons', () => {
  const us = units([item({ title: 'a' }), item({ title: 'b' }), item({ title: 'c' })]);
  const [a, b, c] = us.map((u) => u.uid);
  const r = checkGrouping({ stories: [{ units: [a, b, 'u999'], headline: 'AB' }, { units: [b], headline: 'B again' }], dropped: [] }, us);
  assert.deepEqual(r.stories.map((s) => s.unit_ids), [[a, b], [c]]);
  assert.deepEqual([r.stats.duplicates, r.stats.unknown, r.stats.missing], [1, 1, 1]);
});

test('group: official, research and popular units are never dropped; continues must be a RECENT id', () => {
  const us = units([
    item({ source: 'openrouter', family: 'official', official_kind: 'model_catalog', vendor: 'openai', title: 'GPT', url: 'https://openrouter.ai/openai/x' }),
    item({ source: 'hn', title: 'hot', engagement: { points: 500 } }),
    item({ source: 'hn', title: 'deal' }),
  ]);
  const uid = (title) => us.find((u) => u.title === title).uid;
  const bands = { [uid('hot')]: 'high' };
  const r = checkGrouping({ stories: [{ units: [], headline: '' }], dropped: us.map((u) => ({ uid: u.uid, reason: 'promo' })) }, us, { bands });
  assert.equal(r.stats.restored, 2);
  assert.deepEqual(r.dropped, [{ uid: uid('deal'), reason: 'promo' }]);
  const c = checkGrouping({ stories: [{ units: [uid('deal')], headline: 'x', continues: 's_old' }, { units: [uid('GPT'), uid('hot')], headline: 'y', continues: 's_known' }], dropped: [] }, us, { recentIds: new Set(['s_known']) });
  assert.deepEqual(c.stories.map((s) => s.continues), [null, 's_known']);
});

test('group: a story with more than 40 units is split back into its units', () => {
  const us = units(Array.from({ length: 41 }, (_, i) => item({ title: `t${i}` })));
  const r = checkGrouping({ stories: [{ units: us.map((u) => u.uid), headline: 'everything' }], dropped: [] }, us);
  assert.equal(r.stories.length, 41);
  assert.equal(r.stats.split, 1);
});

test('group stage: a failed call makes every unit its own story and degrades the run; too many missing units retry once', async () => {
  const items = [item({ title: 'a' }), item({ title: 'b' }), item({ title: 'c' })];
  const n = normalize(items);
  const ctx = { edition: '2026-09-25', state: { stories: {} } };
  const failed = await groupStage.run({ ...ctx, llm: fakeLlm(() => ({ error: 'HTTP 400: API key not valid.' })) }, { normalize: n });
  assert.equal(failed.stories.length, 3);
  assert.equal(failed.flags[0].code, 'group_fallback');
  let calls = 0;
  const retried = await groupStage.run({ ...ctx, llm: fakeLlm(() => (++calls === 1 ? { stories: [{ units: [n.units[0].uid], headline: 'a' }], dropped: [] } : { stories: n.units.map((u) => ({ units: [u.uid], headline: u.title })), dropped: [] })) }, { normalize: n });
  assert.equal(calls, 2);
  assert.equal(retried.stats.attempts, 2);
  assert.equal(retried.flags.length, 1, 'keeping 100% of units trips the keep-rate check');
  assert.equal(retried.flags[0].code, 'keep_rate');
});

test('group: RECENT lists stories shown before this edition within 14 days; official units come first in UNITS', () => {
  const memory = { s_a: { shown: [{ date: '2026-09-20', headline: 'A' }] }, s_b: { shown: [{ date: '2026-09-01', headline: 'B' }] }, s_c: { shown: [{ date: '2026-09-25', headline: 'today' }] } };
  assert.deepEqual(recentShown(memory, '2026-09-25').map((r) => r.id), ['s_a']);
  const n = normalize([item({ title: 'news' }), item({ source: 'labwatch', family: 'official', official_kind: 'lab_post', vendor: 'openai', title: 'Lab post', url: 'https://openai.com/index/x' })]);
  const lines = unitLines(n.units, new Map(n.items.map((i) => [i.id, i])));
  assert.match(lines[0], /\| \[official\] \| openai\.com \| Lab post \|\|/);
});

// ---- judge ----------------------------------------------------------------------------------

const story = (id) => ({
  story_id: id, headline: `Headline ${id}`, lab_watch: [], memory: { status: 'new' },
  members: [{ id: `m-${id}`, kind: 'news', domain: 'example.com', title: `Title ${id}`, snippet: 'Snippet.' }],
});
const answer = (sids, f = {}) => ({ stories: sids.map((sid) => ({ story_id: sid, event_type: 'research', release_class: 'not_a_release', followup_status: 'not_followup', followup_kind: 'none', followup_new_info: '', source_quality: 'primary', best_member_id: 'm1', importance_reason: 'r', importance: '3', matched_interest: 'strong: AI agents', topic: 'agents', relevance_reason: 'r', relevance: '4', ...f })) });
const sidsIn = (user) => [...user.matchAll(/^\[(S\d+)\]/gm)].map((m) => m[1]);
const jctx = (llm) => ({ edition: '2026-09-25', now: new Date('2026-09-25T13:05:00Z'), since: new Date('2026-09-24T01:05:00Z'), llm, profile: PROFILE });

test('judge: 2 parallel chunks; scores parsed to numbers; every story judged once; the profile enum is in the schema', async () => {
  const llm = fakeLlm((req) => answer(sidsIn(req.user)));
  const out = await judgeStage.run(jctx(llm), { assemble: { stories: ['a', 'b', 'c', 'd', 'e'].map(story) } });
  assert.equal(llm.requests.length, 2);
  assert.deepEqual(llm.requests[0].schema.properties.stories.items.properties.matched_interest.enum, PROFILE.interests);
  assert.deepEqual(Object.keys(out.judged).sort(), ['a', 'b', 'c', 'd', 'e']);
  assert.equal(out.judged.a.importance, 3);
  assert.equal(out.judged.a.best_member_id, 'm-a');
  assert.equal(out.failed, false);
});

test('judge: missing ids are retried once; a truncated chunk is split in half', async () => {
  let n = 0;
  const llm = fakeLlm((req) => { const ids = sidsIn(req.user); n++; return n <= 2 ? answer(ids.slice(1)) : answer(ids); }); // the first two calls each drop one story
  const out = await judgeStage.run(jctx(llm), { assemble: { stories: ['a', 'b', 'c', 'd'].map(story) } });
  assert.equal(Object.keys(out.judged).length, 4);
  assert.equal(llm.requests.length, 3, '2 chunks + 1 retry for the missing ids');
  const split = fakeLlm((req) => (sidsIn(req.user).length > 1 ? { error: 'max_tokens' } : answer(sidsIn(req.user))));
  const s = await judgeStage.run(jctx(split), { assemble: { stories: ['a', 'b', 'c', 'd'].map(story) } });
  assert.equal(Object.keys(s.judged).length, 4);
});

test('judge: when the judge model fails the backup judges (degraded); when both fail the judge has failed', async () => {
  const backup = fakeLlm((req) => (req.role === 'judge' ? { error: 'HTTP 503: overloaded' } : answer(sidsIn(req.user))));
  const b = await judgeStage.run(jctx(backup), { assemble: { stories: ['a', 'b'].map(story) } });
  assert.equal(b.backup_used, true);
  assert.equal(b.flags[0].code, 'judge_backup');
  assert.equal(Object.keys(b.judged).length, 2);
  const dead = await judgeStage.run(jctx(fakeLlm(() => ({ error: 'HTTP 400: API key not valid.' }))), { assemble: { stories: ['a', 'b'].map(story) } });
  assert.equal(dead.failed, true);
  assert.equal(dead.flags[0].level, 'failed');
  assert.match(dead.error, /API key not valid/);
});

test('checkJudged rejects unknown ids, duplicates and invalid scores; unknown interests become none', () => {
  const blocks = new Map([['S01', { members: [{ id: 'x' }] }], ['S02', { members: [{ id: 'y' }] }]]);
  const a = answer(['S01', 'S01', 'S09']);
  a.stories.push({ ...answer(['S02']).stories[0], importance: '9' });
  a.stories[0].matched_interest = 'strong: something else';
  const r = checkJudged(a, blocks, PROFILE.interests);
  assert.deepEqual([...r.results.keys()], ['S01']);
  assert.equal(r.bad, 3);
  assert.deepEqual(r.missing, ['S02']);
  assert.equal(r.results.get('S01').matched_interest, 'none');
});

test('seededShuffle is deterministic per seed', () => {
  const list = Array.from({ length: 20 }, (_, i) => i);
  assert.deepEqual(seededShuffle(list, '2026-09-25'), seededShuffle(list, '2026-09-25'));
  assert.notDeepEqual(seededShuffle(list, '2026-09-25'), seededShuffle(list, '2026-09-26'));
});
