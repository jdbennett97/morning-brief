import { test } from 'node:test';
import assert from 'node:assert/strict';
import ainews from '../../engine/sources/ainews.mjs';
import { JUDGE } from '../../engine/config.mjs';
import { makeItem } from '../../engine/lib/item.mjs';
import { parseProfile } from '../../engine/lib/profile.mjs';
import extractStage, { issueParts } from '../../engine/stages/extract.mjs';
import groupStage, {
  checkGrouping,
  recentShown,
  suspectMerges,
  unitLines,
  urlWords,
} from '../../engine/stages/group.mjs';
import judgeStage, { checkJudged, seededShuffle, storyBlock } from '../../engine/stages/judge.mjs';
import { normalize } from '../../engine/stages/normalize.mjs';
import { fakeLlm, fixture, runAdapter } from '../helpers.mjs';

const PROFILE = parseProfile(
  'Strong interest in: large language models, AI agents.\nSome interest in: semiconductors.\nAvoid: crypto price moves.\nTone: prefer primary sources.',
);

// ---- AINews extraction --------------------------------------------------------------------

test('extract: events name links by number; unknown numbers are ignored; one lead; an event without links points at the issue', async () => {
  const fetched = await runAdapter(ainews, {
    stream: 'ainews',
    now: '2026-09-25T18:34:00Z',
    bodies: { ainews: fixture('ainews', 'ainews.xml') },
  });
  const issue = fetched.items[0];
  assert.match(issue.extra.text, /\[2\]/, 'links are marked [n] in the issue text');
  const llm = fakeLlm(() => ({
    events: [
      { title: 'OpenAI ships a thing', summary: 'It shipped.', links: [2, 99, 2, 1], prominence: 'lead' },
      { title: 'A second event', summary: 'Also.', links: [], prominence: 'lead' },
    ],
  }));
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
  const fetched = await runAdapter(ainews, {
    stream: 'ainews',
    now: '2026-09-25T18:34:00Z',
    bodies: { ainews: fixture('ainews', 'ainews.xml') },
  });
  const out = await extractStage.run(
    { llm: fakeLlm(() => ({ error: 'HTTP 503: overloaded' })) },
    { fetch: { items: fetched.items } },
  );
  assert.equal(out.items.filter((i) => i.source === 'ainews').length, 0);
  assert.match(out.notices[0].text, /AINews extraction failed/);
});

test('extract: a long issue is cut at its section headings, one call per part; an event two parts both cite is one; image links are dropped', async () => {
  const text = ['intro', `## A\n${'a'.repeat(7000)} [2] [3]`, `## B\n${'b'.repeat(7000)} [2] [4]`].join('\n');
  assert.equal(issueParts(text, 12_000).length, 2);
  assert.equal(issueParts(`${text}\n## C\nshort`, 12_000).length, 2, 'a short tail joins the part before');
  const issue = makeItem({
    id: 'ainews:x',
    source: 'ainews',
    family: 'social',
    title: '[AINews] X',
    url: 'https://www.latent.space/p/x',
    published_at: '2026-09-25T00:00:00Z',
    extra: {
      needs_extraction: true,
      text,
      links: ['https://a.com/1', 'https://b.com/2', 'https://i.redd.it/img.jpg', 'https://d.com/4'],
    },
  });
  const llm = fakeLlm((req) =>
    /part 1 of 2/.test(req.user)
      ? { events: [{ title: 'Lab releases Model X', summary: 's', links: [2, 3], prominence: 'lead' }] }
      : {
          events: [
            { title: 'Model X tops a benchmark', summary: 's', links: [2, 4], prominence: 'lead' },
            { title: 'Other thing', summary: 's', links: [4], prominence: 'mentioned' },
          ],
        },
  );
  const out = await extractStage.run({ llm }, { fetch: { items: [issue] } });
  assert.equal(llm.requests.length, 2);
  assert.deepEqual(
    out.items.map((i) => [i.title, i.url, i.aliases, i.engagement.prominence]),
    [
      ['Lab releases Model X', 'https://b.com/2', ['https://d.com/4'], 'lead'],
      ['Other thing', 'https://d.com/4', [], 'mentioned'],
    ],
  );
  assert.deepEqual(out.issues[0], { issue: 'ainews:x', parts: 2, events: 2, error: null });
});

// ---- group and screen ---------------------------------------------------------------------

let seq = 0;
const item = (f) =>
  makeItem({
    id: `x:${++seq}`,
    source: 'hn',
    family: 'community',
    title: 'T',
    url: `https://site${seq}.com/p`,
    engagement: { points: 30 },
    ...f,
  });
const units = (items) => normalize(items).units;

test('group: duplicates keep their first placement, unknown ids are ignored, unmentioned units are their own stories', () => {
  const us = units([item({ title: 'a' }), item({ title: 'b' }), item({ title: 'c' })]);
  const [a, b, c] = us.map((u) => u.uid);
  const r = checkGrouping(
    {
      stories: [
        { units: [a, b, 'u999'], headline: 'AB' },
        { units: [b], headline: 'B again' },
      ],
    },
    us,
  );
  assert.deepEqual(
    r.stories.map((s) => s.unit_ids),
    [[a, b], [c]],
  );
  assert.deepEqual([r.stats.duplicates, r.stats.unknown, r.stats.singles], [1, 1, 1]);
  assert.equal(r.stories[1].headline, 'c', 'a single keeps its title as the headline');
});

test('group: official, research and popular units are never dropped; continues must be a RECENT id', () => {
  const us = units([
    item({
      source: 'openrouter',
      family: 'official',
      official_kind: 'model_catalog',
      vendor: 'openai',
      title: 'GPT',
      url: 'https://openrouter.ai/openai/x',
    }),
    item({ source: 'hn', title: 'hot', engagement: { points: 500 } }),
    item({ source: 'hn', title: 'deal' }),
  ]);
  const uid = (title) => us.find((u) => u.title === title).uid;
  const bands = { [uid('hot')]: 'high' };
  const r = checkGrouping(
    {
      stories: [{ units: [], headline: '' }, ...us.map((u) => ({ units: [u.uid], headline: u.title, drop: 'promo' }))],
    },
    us,
    { bands },
  );
  assert.equal(r.stats.restored, 2);
  assert.deepEqual(r.dropped, [
    { uid: uid('deal'), reason: 'promo', story: 1 + us.findIndex((u) => u.title === 'deal') },
  ]);
  const c = checkGrouping(
    {
      stories: [
        { units: [uid('deal')], headline: 'x', continues: 's_old' },
        { units: [uid('GPT'), uid('hot')], headline: 'y', continues: 's_known' },
      ],
    },
    us,
    { recentIds: new Set(['s_known']) },
  );
  assert.deepEqual(
    c.stories.map((s) => s.continues),
    [null, 's_known'],
  );
});

test('group: screening is per story: a dropped story goes whole, and one popular unit keeps the whole story together', () => {
  const us = units([
    item({ title: 'VR glasses launch' }),
    item({ title: 'VR glasses hands-on', engagement: { points: 400 } }),
    item({ title: 'Fridge update A' }),
    item({ title: 'Fridge update B' }),
  ]);
  const [vr1, vr2, f1, f2] = us.map((u) => u.uid);
  const r = checkGrouping(
    {
      stories: [
        { units: [vr1, vr2], headline: 'VR glasses', drop: 'not_ai' },
        { units: [f1, f2], headline: 'Fridges', drop: 'not_ai' },
      ],
    },
    us,
    { bands: { [vr2]: 'high' } },
  );
  assert.deepEqual(
    r.stories.map((s) => [s.unit_ids, s.origin]),
    [[[vr1, vr2], 'restored']],
    'restored as one story, not two singletons',
  );
  assert.deepEqual(r.dropped, [
    { uid: f1, reason: 'not_ai', story: 1 },
    { uid: f2, reason: 'not_ai', story: 1 },
  ]);
  assert.equal(r.stats.restored, 2);
});

test('group: a story with more than 40 units is split back into its units', () => {
  const us = units(Array.from({ length: 41 }, (_, i) => item({ title: `t${i}` })));
  const r = checkGrouping({ stories: [{ units: us.map((u) => u.uid), headline: 'everything' }] }, us);
  assert.equal(r.stories.length, 41);
  assert.equal(r.stats.split, 1);
});

test('group stage: a failed call makes every unit its own story and degrades the run; the model keeping every droppable unit trips the keep-rate check', async () => {
  const items = Array.from({ length: 24 }, (_, i) => item({ title: `t${i}` }));
  const n = normalize(items);
  const ctx = { edition: '2026-09-25', state: { stories: {} } };
  const failed = await groupStage.run(
    { ...ctx, llm: fakeLlm(() => ({ error: 'HTTP 400: API key not valid.' })) },
    { normalize: n },
  );
  assert.equal(failed.stories.length, 24);
  assert.equal(failed.flags[0].code, 'group_fallback');
  const kept = await groupStage.run({ ...ctx, llm: fakeLlm(() => ({ stories: [] })) }, { normalize: n });
  assert.equal(kept.stories.length, 24);
  assert.deepEqual(
    kept.flags.map((x) => x.code),
    ['keep_rate'],
    'keeping 100% of units is outside 40-90%',
  );
  assert.equal(kept.stats.llm_keep_rate, 1);
  // Official units can't be dropped, so a run of release streams alone is not checked (always 100%).
  const official = normalize(
    Array.from({ length: 24 }, (_, i) =>
      item({
        source: 'openrouter',
        family: 'official',
        official_kind: 'model_catalog',
        vendor: 'openai',
        title: `m${i}`,
        url: `https://openrouter.ai/openai/m-${i}`,
      }),
    ),
  );
  const rel = await groupStage.run({ ...ctx, llm: fakeLlm(() => ({ stories: [] })) }, { normalize: official });
  assert.deepEqual(rel.flags, []);
  assert.equal(rel.stats.droppable, 0);
});

test('group stage: a content-filter refusal is retried once without the units about sexual content, which stand alone', async () => {
  const items = Array.from({ length: 24 }, (_, i) => item({ title: `t${i}` }));
  items.push(item({ title: 'States sue over sexualized deepfakes made with an image model' }));
  const n = normalize(items);
  const uid = (title) => n.units.find((u) => u.title === title).uid;
  const sensitive = uid(items[24].title);
  const answer = {
    stories: [
      { units: [uid('t0'), uid('t1')], headline: 'T0 and T1', orgs: [], models: [], continues: '', drop: '' },
      {
        units: ['t2', 't3', 't4', 't5', 't6'].map(uid),
        headline: 'Not AI',
        orgs: [],
        models: [],
        continues: '',
        drop: 'not_ai',
      },
    ],
  };
  const ctx = { edition: '2026-09-25', state: { stories: {} } };
  const llm = fakeLlm((req) => (req.user.includes('sexualized') ? { error: 'finish_content_filter' } : answer));
  const out = await groupStage.run({ ...ctx, llm }, { normalize: n });
  assert.equal(llm.requests.length, 2);
  assert.ok(!llm.requests[1].user.includes('sexualized'), 'the retry leaves the unit out');
  assert.match(llm.requests[1].user, /UNITS \(24,/);
  assert.deepEqual(
    out.stories.find((s) => s.unit_ids.includes(uid('t0'))).unit_ids,
    [uid('t0'), uid('t1')],
    'the rest still groups',
  );
  const alone = out.stories.find((s) => s.unit_ids.includes(sensitive));
  assert.deepEqual([alone.unit_ids.length, alone.origin], [1, 'set_aside'], 'kept, as its own story');
  assert.deepEqual(out.flags, [], 'not degraded');
  assert.equal(out.notices.find((x) => x.code === 'group_filter_retry')?.level, 'warn');
  assert.match(out.notices[0].text, /without 1 item about sexual content/);
  assert.deepEqual([out.stats.set_aside, out.stats.droppable], [1, 24]);

  // Refused again: every unit is its own story, as with any failed call.
  const twice = fakeLlm(() => ({
    error: 'HTTP 400: The response was filtered due to the prompt triggering Azure OpenAI’s content management policy.',
  }));
  const failed = await groupStage.run({ ...ctx, llm: twice }, { normalize: n });
  assert.equal(twice.requests.length, 2);
  assert.equal(failed.stories.length, 25);
  assert.equal(failed.flags[0].code, 'group_fallback');
  assert.match(failed.flags[0].text, /again without 1 item:/);

  // No retry for other failures, or when no unit matches.
  for (const [error, its] of [
    ['timeout after 360 s', items],
    ['finish_content_filter', items.slice(0, 24)],
  ]) {
    const once = fakeLlm(() => ({ error }));
    const r = await groupStage.run({ ...ctx, llm: once }, { normalize: normalize(its) });
    assert.equal(once.requests.length, 1, error);
    assert.equal(r.flags[0].code, 'group_fallback');
  }
});

test('group: RECENT lists stories shown before this edition within 14 days; official units come first in UNITS', () => {
  const memory = {
    s_a: { shown: [{ date: '2026-09-20', headline: 'A' }] },
    s_b: { shown: [{ date: '2026-09-01', headline: 'B' }] },
    s_c: { shown: [{ date: '2026-09-25', headline: 'today' }] },
  };
  assert.deepEqual(
    recentShown(memory, '2026-09-25').map((r) => r.id),
    ['s_a'],
  );
  const n = normalize([
    item({ title: 'news' }),
    item({
      source: 'labwatch',
      family: 'official',
      official_kind: 'lab_post',
      vendor: 'openai',
      title: 'Lab post',
      url: 'https://openai.com/index/x',
    }),
  ]);
  const lines = unitLines(n.units, new Map(n.items.map((i) => [i.id, i])));
  assert.match(lines[0], /\| \[official\] \| openai\.com \| Lab post \|\|/);
});

test('group: a unit with no snippet shows its URL path words, and the AI-terms restore guard reads them', () => {
  const url =
    'https://www.tomshardware.com/tech-industry/artificial-intelligence/used-books-sent-to-the-us-for-ai-scanning-12345';
  assert.equal(urlWords(url), 'tech industry artificial intelligence used books sent to the us for ai scanning');
  const n = normalize([item({ title: 'Japanese used bookstores see 5x sales surge', url })]);
  assert.match(
    unitLines(n.units, new Map(n.items.map((i) => [i.id, i])))[0],
    /\|\| \(url: tech industry artificial intelligence/,
  );
  const r = checkGrouping({ stories: [{ units: [n.units[0].uid], headline: 'h', drop: 'not_ai' }] }, n.units);
  assert.equal(r.stats.restored, 1);
});

test('group: merges worth a check are a community post from a site that is not a platform, outlet or lab, and a modality next to units without one', () => {
  const unitsById = new Map([
    [
      'u1',
      { uid: 'u1', families: ['official'], url: 'https://www.anthropic.com/news/x', title: 'Introducing Claude X' },
    ],
    [
      'u2',
      {
        uid: 'u2',
        families: ['community'],
        url: 'https://launchvideo.io',
        title: 'Claude X is good at explainer videos',
      },
    ],
    ['u3', { uid: 'u3', families: ['community'], url: 'https://news.ycombinator.com/item?id=1', title: 'Claude X' }],
    [
      'u4',
      {
        uid: 'u4',
        families: ['social'],
        url: 'https://x.com/a/status/1',
        title: 'Gemini 3.8 Flash TTS is generally available',
      },
    ],
    [
      'u5',
      {
        uid: 'u5',
        families: ['social'],
        url: 'https://x.com/b/status/2',
        title: 'Gemini 3.8 Flash scores 41 on an index',
      },
    ],
  ]);
  const stories = [
    { gid: 'g1', unit_ids: ['u1', 'u2', 'u3'], origin: 'llm', headline: 'h1' },
    { gid: 'g2', unit_ids: ['u4', 'u5'], origin: 'llm', headline: 'h2' },
  ];
  const out = suspectMerges(stories, unitsById, { isVendorDomain: (h) => h === 'anthropic.com' });
  assert.deepEqual(
    out.map((x) => [x.gid, x.uid]),
    [
      ['g1', 'u2'],
      ['g2', 'u4'],
    ],
  );
});

// ---- judge ----------------------------------------------------------------------------------

const story = (id) => ({
  story_id: id,
  headline: `Headline ${id}`,
  lab_watch: [],
  memory: { status: 'new' },
  members: [{ id: `m-${id}`, kind: 'news', domain: 'example.com', title: `Title ${id}`, snippet: 'Snippet.' }],
});
const answer = (sids, f = {}) => ({
  stories: sids.map((sid) => ({
    story_id: sid,
    event_type: 'research',
    release_class: 'not_a_release',
    followup_status: 'not_followup',
    followup_kind: 'none',
    followup_new_info: '',
    source_quality: 'primary',
    best_member_id: 'm1',
    importance_reason: 'r',
    importance: '3',
    matched_interest: 'strong: AI agents',
    topic: 'agents',
    relevance_reason: 'r',
    relevance: '4',
    ...f,
  })),
});
const sidsIn = (user) => [...user.matchAll(/^\[(S\d+)\]/gm)].map((m) => m[1]);
const jctx = (llm) => ({
  edition: '2026-09-25',
  now: new Date('2026-09-25T13:05:00Z'),
  since: new Date('2026-09-24T01:05:00Z'),
  llm,
  profile: PROFILE,
});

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
  const llm = fakeLlm((req) => {
    const ids = sidsIn(req.user);
    n++;
    return n <= 2 ? answer(ids.slice(1)) : answer(ids);
  }); // the first two calls each drop one story
  const out = await judgeStage.run(jctx(llm), { assemble: { stories: ['a', 'b', 'c', 'd'].map(story) } });
  assert.equal(Object.keys(out.judged).length, 4);
  assert.equal(llm.requests.length, 3, '2 chunks + 1 retry for the missing ids');
  const split = fakeLlm((req) => (sidsIn(req.user).length > 1 ? { error: 'max_tokens' } : answer(sidsIn(req.user))));
  const s = await judgeStage.run(jctx(split), { assemble: { stories: ['a', 'b', 'c', 'd'].map(story) } });
  assert.equal(Object.keys(s.judged).length, 4);
});

test('judge: when the judge model fails the backup judges (degraded); when both fail the judge has failed', async () => {
  const backup = fakeLlm((req) =>
    req.role === 'judge' ? { error: 'HTTP 503: overloaded' } : answer(sidsIn(req.user)),
  );
  const b = await judgeStage.run(jctx(backup), { assemble: { stories: ['a', 'b'].map(story) } });
  assert.equal(b.backup_used, true);
  assert.equal(b.flags[0].code, 'judge_backup');
  assert.equal(Object.keys(b.judged).length, 2);
  const dead = await judgeStage.run(jctx(fakeLlm(() => ({ error: 'HTTP 400: API key not valid.' }))), {
    assemble: { stories: ['a', 'b'].map(story) },
  });
  assert.equal(dead.failed, true);
  assert.equal(dead.flags[0].level, 'failed');
  assert.match(dead.error, /API key not valid/);
});

test('judge: --backup-judge ranks with the backup model only, never calling the judge model', async () => {
  const llm = fakeLlm((req) => answer(sidsIn(req.user)));
  const out = await judgeStage.run(
    { ...jctx(llm), backupJudge: true },
    { assemble: { stories: ['a', 'b', 'c'].map(story) } },
  );
  assert.deepEqual([...new Set(llm.requests.map((r) => r.role))], ['backup']);
  assert.equal(Object.keys(out.judged).length, 3);
  assert.deepEqual(
    out.flags.map((f) => f.text),
    ['Ranked by the backup model today'],
  );
  assert.equal(out.error, null);
});

test('checkJudged rejects unknown ids, duplicates and invalid scores; unknown interests become none', () => {
  const blocks = new Map([
    ['S01', { members: [{ id: 'x' }] }],
    ['S02', { members: [{ id: 'y' }] }],
  ]);
  const a = answer(['S01', 'S01', 'S09']);
  a.stories.push({ ...answer(['S02']).stories[0], importance: '9' });
  a.stories[0].matched_interest = 'strong: something else';
  const r = checkJudged(a, blocks, PROFILE.interests);
  assert.deepEqual([...r.results.keys()], ['S01']);
  assert.equal(r.bad, 3);
  assert.deepEqual(r.missing, ['S02']);
  assert.equal(r.results.get('S01').matched_interest, 'none');
});

test('judge: ids still missing after the retry go to the backup, which reports its share; stories nobody scored are flagged', async () => {
  let n = 0;
  const llm = fakeLlm((req) => {
    const ids = sidsIn(req.user);
    if (req.role !== 'judge') return answer(ids);
    n++;
    return n <= 2 ? answer(ids.slice(1)) : { error: 'HTTP 503: overloaded' }; // each chunk drops one story; the retry fails
  });
  const out = await judgeStage.run(jctx(llm), { assemble: { stories: ['a', 'b', 'c', 'd'].map(story) } });
  assert.equal(Object.keys(out.judged).length, 4);
  assert.deepEqual(
    out.flags.map((f) => f.text),
    ['2 of 4 stories ranked by the backup model today'],
  );
  assert.equal(Object.values(out.judged).filter((j) => j.judged_by === 'backup').length, 2);
  assert.equal(
    llm.requests.find((r) => r.role === 'backup').retryNetwork,
    false,
    'the judge splits dropped calls instead of retrying them',
  );
  const lost = fakeLlm((req) => (req.role === 'judge' ? answer(sidsIn(req.user).slice(1)) : { error: 'HTTP 500' }));
  const p = await judgeStage.run(jctx(lost), { assemble: { stories: ['a', 'b', 'c', 'd'].map(story) } });
  assert.equal(p.failed, false);
  assert.deepEqual(
    p.flags.map((f) => [f.code, f.text]),
    [['judge_partial', '1 of 4 stories could not be ranked today']],
  );
  assert.equal(p.unjudged.length, 1);
});

test('judge: a judge model that runs out of time still leaves the backup its own time budget', async () => {
  const saved = JUDGE.budgetMs;
  JUDGE.budgetMs = 20;
  try {
    const llm = fakeLlm(async (req) => {
      if (req.role === 'judge') {
        await new Promise((r) => setTimeout(r, 40));
        return { error: 'network: fetch failed (ECONNRESET)' };
      }
      return answer(sidsIn(req.user));
    });
    const out = await judgeStage.run(jctx(llm), { assemble: { stories: ['a', 'b', 'c', 'd'].map(story) } });
    assert.equal(
      llm.requests.filter((r) => r.role === 'judge').length,
      2,
      'no splits once the judge model is out of time',
    );
    assert.equal(Object.keys(out.judged).length, 4);
    assert.equal(out.failed, false);
  } finally {
    JUDGE.budgetMs = saved;
  }
});

test("judge: a story block shows when each named model was first listed, each member's date and an X post's account", () => {
  const s = {
    ...story('a'),
    model_dates: [
      { id: 'claude-opus-5-5', at: '2026-09-22T16:32:00Z', known: true },
      { id: 'claude-opus-5-6', at: null, known: false },
    ],
    members: [
      {
        id: 'x1',
        kind: 'discussion',
        domain: 'x.com',
        url: 'https://x.com/AnthropicAI/status/1838000000000000000',
        date: '2026-09-23T10:00:00Z',
        title: 'T',
      },
    ],
  };
  const { text } = storyBlock(s, 'S01', '2026-09-24T06:34:00Z');
  assert.match(
    text,
    /^models: claude-opus-5-5 \(listed 09-22, before this window\); claude-opus-5-6 \(not listed anywhere before\)$/m,
  );
  assert.match(text, / - m1 \[discussion\] x\.com\/AnthropicAI 09-23: "T"/);
});

test('seededShuffle is deterministic per seed', () => {
  const list = Array.from({ length: 20 }, (_, i) => i);
  assert.deepEqual(seededShuffle(list, '2026-09-25'), seededShuffle(list, '2026-09-25'));
  assert.notDeepEqual(seededShuffle(list, '2026-09-25'), seededShuffle(list, '2026-09-26'));
});
