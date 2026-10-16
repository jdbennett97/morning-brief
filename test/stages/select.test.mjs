import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SELECT } from '../../engine/config.mjs';
import { runStatus } from '../../engine/lib/status.mjs';
import { belowCut, parseVersion, placeStory, select, versionBump } from '../../engine/stages/select.mjs';

// Minimal assembled stories and judge rows (the fields select reads).
const story = (id, f = {}) => ({
  story_id: id,
  headline: f.headline ?? `Story ${id}`,
  vendor: f.vendor ?? null,
  model_ids: f.model_ids ?? f.official_model_ids ?? [],
  official_model_ids: f.official_model_ids ?? [],
  evidence: { band: f.band ?? 'low', evidence_score: f.score ?? 0 },
  official: { artifacts: f.artifacts ?? [], independent_confirmations: f.conf ?? 0, tier1_vendor: f.tier1 ?? false },
  memory: { status: f.memory ?? 'new' },
  keys: f.keys ?? [],
  model_dates: f.model_dates ?? [],
});
const jr = (f = {}) => ({
  importance: 2,
  relevance: 3,
  matched_interest: 'strong: large language models',
  event_type: 'research',
  release_class: 'not_a_release',
  followup_status: 'not_followup',
  followup_kind: 'none',
  source_quality: 'original_reporting',
  importance_reason: 'why',
  ...f,
});
const run = (pairs, opts = {}) =>
  select(
    pairs.map(([s]) => s),
    { judged: Object.fromEntries(pairs.map(([s, j]) => [s.story_id, j])), failed: false },
    { counts: { items: 250, streamsOk: 9, streamsExpected: 9 }, ...opts },
  );
const art = (kind, vendor = 'google') => ({ kind, vendor, ref: `${kind}-ref` });

test('gate: a quiet weekend gives <= 3 cleared and the quiet line', () => {
  const pairs = Array.from({ length: 20 }, (_, i) => [story(`s${i}`), jr({ importance: i % 2 ? 1 : 2 })]);
  pairs.push([story('ok'), jr({ importance: 4, relevance: 4 })]);
  const out = run(pairs);
  assert.ok(out.counts.cleared <= 3);
  assert.equal(out.day_type, 'quiet');
  assert.equal(out.banner, 'Quiet day: 1 of 21 stories cleared the bar.');
  assert.equal(out.summary_line, 'Scanned 250 items from 9 of 9 streams · 21 stories · 1 cleared the bar');
});

test('gate: an I2/R5 primary-source paper stays below the bar', () => {
  const p = placeStory(
    story('paper'),
    jr({ importance: 2, relevance: 5, source_quality: 'primary', event_type: 'research' }),
    [],
  );
  assert.deepEqual([p.placement, p.below_reason], ['below', 'bar']);
});

test('gate: a Google post cross-posted in 3 RSS feeds, judged I2/R3, stays below (RSS is not a confirmation)', () => {
  const s = story('g', {
    vendor: 'google',
    tier1: true,
    artifacts: [art('lab_post'), art('lab_post'), art('lab_post')],
    conf: 0,
    official_model_ids: ['gemini-3-9'],
  });
  const p = placeStory(
    s,
    jr({ importance: 2, relevance: 3, event_type: 'model_release', release_class: 'notable_model' }),
    ['gemini-3-8'],
  );
  assert.equal(p.placement, 'below');
});

test('gate: a mislabeled release with 2 independent confirmations and a version bump becomes Big through the guard', () => {
  const s = story('rel', {
    vendor: 'google',
    tier1: true,
    artifacts: [art('openrouter_new'), art('changelog')],
    conf: 2,
    official_model_ids: ['gemini-3-9-flash'],
  });
  const p = placeStory(
    s,
    jr({ importance: 3, relevance: 5, event_type: 'model_release', release_class: 'notable_model' }),
    ['gemini-3-8-flash', 'gemini-3-8-pro'],
  );
  assert.equal(p.placement, 'big');
  assert.deepEqual(p.rules, ['guard_fired']);
});

test('gate: Qwen3.8 Max Prime (a variant) stays below Big news', () => {
  const s = story('prime', {
    vendor: 'qwen',
    tier1: true,
    artifacts: [art('openrouter_new', 'qwen'), art('hf_org_new', 'qwen')],
    conf: 2,
    official_model_ids: ['qwen3-8-max-prime'],
  });
  const p = placeStory(
    s,
    jr({ importance: 3, relevance: 5, event_type: 'model_release', release_class: 'variant_or_relisting' }),
    ['qwen3-8-max'],
  );
  assert.equal(p.I, 2);
  assert.notEqual(p.placement, 'big');
  assert.equal(versionBump(s, ['qwen3-8-max']), false, 'a Prime SKU is a variant, not a version bump');
});

test("gate: a top lab's own listing of a new version number is Big even when the judge calls it a variant (a tier in the headline)", () => {
  const s = story('muse', {
    vendor: 'meta',
    tier1: true,
    artifacts: [art('openrouter_new', 'meta'), art('openrouter_new', 'meta')],
    conf: 1,
    official_model_ids: ['muse-spark-1-3', 'muse-spark-1-3-contributor'],
  });
  const p = placeStory(
    s,
    jr({ importance: 2, relevance: 4, event_type: 'model_release', release_class: 'variant_or_relisting' }),
    ['muse-spark-1-2'],
  );
  assert.equal(p.placement, 'big');
  assert.deepEqual(p.rules, ['guard_fired']);
  // No version bump: the same version's new tier stays a capped variant.
  const tier = placeStory(
    story('tier', {
      vendor: 'meta',
      tier1: true,
      artifacts: [art('openrouter_new', 'meta')],
      conf: 1,
      official_model_ids: ['muse-spark-1-3-contributor'],
    }),
    jr({ importance: 3, relevance: 4, event_type: 'model_release', release_class: 'variant_or_relisting' }),
    ['muse-spark-1-3'],
  );
  assert.deepEqual([tier.I, tier.rules], [2, ['variant_cap']]);
});

test('gate: a 3-day follow-up sequence gives Big, then Worth (update), then repeat', () => {
  const rel = {
    vendor: 'anthropic',
    tier1: true,
    artifacts: [art('changelog', 'anthropic'), art('openrouter_new', 'anthropic')],
    conf: 2,
  };
  const day1 = placeStory(
    story('s', rel),
    jr({ importance: 5, relevance: 5, event_type: 'model_release', release_class: 'new_version' }),
    [],
  );
  assert.equal(day1.placement, 'big');
  const day2 = placeStory(
    story('s', { ...rel, memory: 'followup_candidate' }),
    jr({
      importance: 5,
      relevance: 5,
      event_type: 'benchmark_eval',
      release_class: 'new_version',
      followup_status: 'substantive_update',
      followup_kind: 'measurement',
    }),
    [],
  );
  assert.deepEqual(
    [day2.placement, day2.I, day2.followup],
    ['worth', 4, 'substantive_update'],
    'a follow-up cannot be Big again',
  );
  const day3 = placeStory(
    story('s', { ...rel, memory: 'followup_candidate' }),
    jr({ importance: 4, relevance: 5, followup_status: 'repeat' }),
    [],
  );
  assert.deepEqual([day3.placement, day3.below_reason], ['below', 'repeat']);
});

test('gate: a 900-point hot take stays below', () => {
  const p = placeStory(
    story('take', { band: 'high', score: 5 }),
    jr({ importance: 3, relevance: 5, source_quality: 'hot_take', event_type: 'opinion_analysis' }),
    [],
  );
  assert.deepEqual([p.placement, p.below_reason], ['below', 'quality']);
});

test('gate: an I4/R2 story goes to overflow', () => {
  const out = run([[story('off'), jr({ importance: 4, relevance: 2, matched_interest: 'none' })]]);
  assert.deepEqual(out.tiers.overflow, ['off']);
  assert.equal(out.counts.cleared, 1);
});

test("the release rule needs a top lab and the lab's own channel; OpenRouter alone is not enough", () => {
  const j = jr({ importance: 3, relevance: 5, event_type: 'model_release', release_class: 'new_version' });
  assert.equal(
    placeStory(story('a', { vendor: 'openai', tier1: true, artifacts: [art('changelog', 'openai')] }), j, []).placement,
    'big',
  );
  assert.notEqual(
    placeStory(story('b', { vendor: 'openai', tier1: true, artifacts: [art('openrouter_new', 'openai')] }), j, [])
      .placement,
    'big',
  );
  assert.notEqual(
    placeStory(story('c', { vendor: 'acme', tier1: false, artifacts: [art('changelog', 'acme')] }), j, []).placement,
    'big',
  );
});

test('popularity bumps 3 to 4 on a high band and 4 to 5 only when exceptional; low popularity never lowers a score', () => {
  assert.equal(placeStory(story('a', { band: 'high' }), jr({ importance: 3, relevance: 3 }), []).I, 4);
  assert.equal(placeStory(story('b', { band: 'exceptional' }), jr({ importance: 4, relevance: 3 }), []).I, 5);
  assert.equal(
    placeStory(story('c', { band: 'exceptional' }), jr({ importance: 2, relevance: 5 }), []).I,
    2,
    'popularity cannot make junk important',
  );
  assert.equal(placeStory(story('d', { band: 'low' }), jr({ importance: 4, relevance: 4 }), []).I, 4);
});

test('Big news is never capped; Worth fills the rest of the 8-card budget (at least 3); extras overflow', () => {
  const pairs = [];
  for (let i = 0; i < 6; i++) pairs.push([story(`big${i}`), jr({ importance: 5, relevance: 5 })]);
  for (let i = 0; i < 6; i++) pairs.push([story(`w${i}`, { score: i }), jr({ importance: 4, relevance: 4 })]);
  const out = run(pairs);
  assert.equal(out.tiers.big.length, 6);
  assert.equal(out.tiers.worth.length, 3, 'cap = max(3, 8 - 6)');
  assert.equal(out.tiers.overflow.length, 3);
  assert.equal(out.day_type, 'busy');
  assert.match(out.banner, /^Busy day: 12 stories cleared the bar\. Showing the top 9; 3 more are listed below\.$/);
  assert.ok(
    out.flags.some((f) => f.code === 'many_big'),
    'more than 4 Big stories is flagged',
  );
});

test('the Worth reading lane takes popular on-topic analysis and tools, only in leftover slots', () => {
  const lane = [
    story('essay', { band: 'high', score: 6 }),
    jr({ importance: 2, relevance: 5, event_type: 'opinion_analysis', source_quality: 'analysis' }),
  ];
  assert.deepEqual(run([lane]).tiers.lane, ['essay']);
  const notPopular = [
    story('essay2', { band: 'medium' }),
    jr({ importance: 2, relevance: 5, event_type: 'opinion_analysis', source_quality: 'analysis' }),
  ];
  assert.deepEqual(run([notPopular]).tiers.lane, []);
});

test('zero cleared: the closest call is named with its scores and reason', () => {
  const out = run([
    [
      story('a', { headline: 'A small paper' }),
      jr({ importance: 2, relevance: 4, importance_reason: 'an incremental result' }),
    ],
    [story('b'), jr({ importance: 1, relevance: 1, matched_interest: 'avoid: crypto price moves' })],
  ]);
  assert.equal(
    out.banner,
    'Nothing cleared the bar today. Closest call: "A small paper" (I2·R4: an incremental result).',
  );
});

test('gate 6: no story at importance >= 3 despite a high band is a flatline, and the edition is degraded', () => {
  const out = run([
    [story('a', { band: 'high' }), jr({ importance: 2 })],
    [story('b'), jr({ importance: 1 })],
  ]);
  assert.ok(out.flags.some((f) => f.code === 'flatline' && f.level === 'degraded'));
  const fetch = {
    items: [{}],
    health: [
      { source: 'hn', ok: true },
      { source: 'openrouter', ok: true },
    ],
  };
  assert.equal(runStatus({ fetch, select: out }).status, 'degraded');
});

test('a failed judge lists only code-confirmed releases, unranked, and never falls back to feed order', () => {
  const rel = story('rel', {
    vendor: 'openai',
    tier1: true,
    artifacts: [art('openrouter_new', 'openai'), art('changelog', 'openai')],
    conf: 2,
    official_model_ids: ['gpt-6-5'],
  });
  const out = select(
    [rel, story('news')],
    { judged: {}, failed: true, error: 'HTTP 400: API key not valid' },
    { knownIds: ['gpt-6'] },
  );
  assert.deepEqual(out.tiers.unranked, ['rel']);
  assert.deepEqual(out.cards, []);
  assert.equal(
    out.banner,
    'Ranking failed today (HTTP 400: API key not valid). Confirmed model releases are listed below, unranked.',
  );
  const none = select([story('news')], { judged: {}, failed: true, error: 'x' });
  assert.match(none.banner, /Nothing is shown rather than unranked headlines\.$/);
});

test('release stories sharing a vendor and a model merge after select (no duplicate Big cards)', () => {
  const a = story('launch', {
    vendor: 'anthropic',
    tier1: true,
    artifacts: [art('changelog', 'anthropic')],
    model_ids: ['claude-opus-5-5'],
  });
  const b = story('coverage', {
    vendor: 'anthropic',
    tier1: true,
    artifacts: [art('lab_post', 'anthropic')],
    model_ids: ['claude-opus-5-5'],
  });
  const j = jr({ importance: 5, relevance: 5, event_type: 'model_release', release_class: 'new_version' });
  const out = run([
    [a, j],
    [b, j],
  ]);
  assert.equal(out.tiers.big.length, 1);
  assert.equal(out.placements[out.tiers.big[0] === 'launch' ? 'coverage' : 'launch'].placement, 'merged');
});

test('parseVersion and versionBump', () => {
  assert.deepEqual(parseVersion('claude-opus-5-5'), { line: 'claude-opus', version: [5, 5], variant: false });
  assert.deepEqual(parseVersion('qwen3-8-max-prime'), { line: 'qwen', version: [3, 8], variant: true });
  assert.deepEqual(parseVersion('gpt-6-sol-20260922'), { line: 'gpt', version: [6], variant: false });
  const s = { official_model_ids: ['claude-opus-5-5'] };
  assert.equal(versionBump(s, ['claude-opus-5', 'claude-sonnet-5']), true);
  assert.equal(
    versionBump(s, ['claude-opus-5-5', 'claude-opus-5']),
    true,
    "its own id (already in today's seen-set) does not count against it",
  );
  assert.equal(
    versionBump(s, ['claude-opus-5-5-fast', 'claude-opus-5']),
    false,
    'the same version already known under another name is not a bump',
  );
  assert.equal(
    versionBump({ official_model_ids: ['brand-new-1'] }, []),
    false,
    'a line never seen before is not a bump',
  );
});

// ---- M0c review fixes -----------------------------------------------------------------------

const md = (id, at, known = true) => ({ id, at, known });
const CUT = '2026-09-23T06:34:00Z'; // the window start minus a day
const release = (f = {}) =>
  jr({ importance: 5, relevance: 5, event_type: 'model_release', release_class: 'new_version', ...f });

test('stale releases: coverage naming only models listed before the window is not Big news and gets no popularity bump', () => {
  const s = story('cov', { band: 'high', model_dates: [md('claude-opus-5-5', '2026-09-22T16:32:00Z')] });
  const p = placeStory(s, release(), [], { staleBefore: CUT });
  assert.deepEqual([p.placement, p.I, p.rules], ['worth', 4, ['stale_release']]);
  assert.equal(
    placeStory(s, release({ importance: 3 }), [], { staleBefore: CUT }).I,
    3,
    'no bump from I3 on a high band',
  );
  assert.equal(
    placeStory(story('old', { model_dates: [md('old-model-1', null)] }), release(), [], { staleBefore: CUT }).I,
    4,
    'known from an earlier run',
  );
  // Not stale: a model nothing lists yet, an official artifact today, or an event that isn't a release.
  const fresh = story('new', {
    model_dates: [md('claude-opus-5-5', '2026-09-22T16:32:00Z'), md('claude-opus-5-6', null, false)],
  });
  assert.equal(placeStory(fresh, release(), [], { staleBefore: CUT }).placement, 'big');
  const withArt = story('art', {
    artifacts: [art('changelog', 'anthropic')],
    model_dates: [md('claude-opus-5-5', '2026-09-22T16:32:00Z')],
  });
  assert.ok(
    !placeStory(withArt, release(), [], { staleBefore: CUT }).rules.includes('stale_release'),
    'a changelog entry today is fresh evidence',
  );
  const feature = story('live', {
    vendor: 'google',
    tier1: true,
    artifacts: [art('lab_post', 'google')],
    model_dates: [md('gemini-3-8-live', '2026-09-15T00:00:00Z')],
  });
  assert.deepEqual(
    placeStory(feature, release(), [], { staleBefore: CUT }).rules,
    ['stale_release'],
    'a lab post about a model named last week is not a release',
  );
  assert.ok(
    !placeStory(s, jr({ importance: 4, relevance: 5, event_type: 'safety_incident' }), [], {
      staleBefore: CUT,
    }).rules.includes('stale_release'),
  );
});

test('release rule: a lab post alone confirms a release only if it names a model first seen in this window', () => {
  const j = release({ importance: 3 });
  const feature = story('live', {
    vendor: 'google',
    tier1: true,
    artifacts: [art('lab_post', 'google')],
    model_dates: [md('gemini-3-8-live', '2026-09-15T00:00:00Z')],
  });
  assert.equal(
    placeStory(feature, j, [], { staleBefore: CUT }).placement,
    'worth',
    'a feature for a model announced last week',
  );
  const launch = story('pro', {
    vendor: 'google',
    tier1: true,
    artifacts: [art('lab_post', 'google')],
    model_dates: [md('gemini-3-9-pro', '2026-09-24T16:00:00Z')],
  });
  assert.deepEqual(placeStory(launch, j, [], { staleBefore: CUT }).rules, ['release_rule']);
});

test('a top lab with no changelog feed: its own OpenRouter listing plus a version bump confirms the release', () => {
  const s = story('muse', {
    vendor: 'meta',
    tier1: true,
    artifacts: [art('openrouter_new', 'meta')],
    conf: 1,
    official_model_ids: ['muse-spark-1-3'],
  });
  assert.deepEqual(placeStory(s, release({ importance: 3 }), ['muse-spark-1-2', 'muse-spark-1-3']).rules, [
    'release_rule',
  ]);
  assert.deepEqual(
    placeStory(s, release({ importance: 3, release_class: 'notable_model' }), ['muse-spark-1-2']).rules,
    ['guard_fired'],
    'the guard catches a mislabeled one',
  );
  const openai = story('oa', {
    vendor: 'openai',
    tier1: true,
    artifacts: [art('openrouter_new', 'openai')],
    conf: 1,
    official_model_ids: ['gpt-6-5'],
  });
  assert.equal(
    placeStory(openai, release({ importance: 3 }), ['gpt-6']).placement,
    'worth',
    'OpenAI has a changelog: a listing alone is not its confirmation',
  );
});

test('open-weights rule: needs a repo with weights that is not a derivative, and a top lab or the judge at 4+', () => {
  const j = (importance) =>
    jr({ importance, relevance: 4, event_type: 'model_release', release_class: 'major_open_weights' });
  const hf = (f = {}) => ({
    kind: 'hf_org_new',
    vendor: 'inclusionai',
    ref: 'r',
    weights: true,
    derived_from: null,
    ...f,
  });
  assert.equal(
    placeStory(story('docs', { vendor: 'inclusionai', artifacts: [hf({ weights: false })] }), j(4), []).placement,
    'worth',
    'a docs repo has no weights',
  );
  assert.equal(
    placeStory(story('low', { vendor: 'inclusionai', artifacts: [hf()] }), j(3), []).placement,
    'worth',
    'outside the top labs the judge must say 4+',
  );
  assert.equal(placeStory(story('ok', { vendor: 'inclusionai', artifacts: [hf()] }), j(4), []).placement, 'big');
  assert.equal(
    placeStory(story('top', { vendor: 'qwen', tier1: true, artifacts: [hf({ vendor: 'qwen' })] }), j(3), []).placement,
    'big',
  );
  const ft = placeStory(
    story('ft', { vendor: 'inclusionai', artifacts: [hf({ derived_from: 'finetune of Qwen/Qwen3.8-27B' })] }),
    jr({ importance: 3, relevance: 5, event_type: 'model_release', release_class: 'notable_model' }),
    [],
  );
  assert.deepEqual([ft.I, ft.rules], [2, ['derivative_cap']]);
});

test('overflow headlines listed on an earlier day are left out before the counts and the banner', () => {
  const pairs = Array.from({ length: 4 }, (_, i) => [
    story(`w${i}`, { score: 10 - i, keys: [`url:https://a.com/${i}`] }),
    jr({ importance: 4, relevance: 4 }),
  ]);
  pairs.push([story('big'), release()]);
  const out = run(pairs, { conf: { ...SELECT, cardBudget: 3 }, listedKeys: new Set(['url:https://a.com/3']) });
  assert.deepEqual(out.tiers.overflow, []);
  assert.equal(out.placements.w3.below_reason, 'listed_before');
  assert.deepEqual([out.counts.cleared, out.counts.overflow, out.day_type, out.banner], [4, 0, 'normal', null]);
});

test('headline list: overflow first, then the best stories below the bar by I+R down to 6; repeats, hot takes, non-AI and listed stories stay out', () => {
  const pairs = [
    ...Array.from({ length: 4 }, (_, i) => [story(`w${i}`, { score: 10 - i }), jr({ importance: 4, relevance: 4 })]), // 3 cards, w3 overflows
    [story('off'), jr({ importance: 4, relevance: 2, matched_interest: 'none' })], // important, off-profile: overflow
    [story('b3'), jr({ importance: 2, relevance: 4 })],
    [story('b1'), jr({ importance: 2, relevance: 5 })],
    [story('b2'), jr({ importance: 3, relevance: 3 })], // I+R 6 like b3; higher importance first
    [story('low'), jr({ importance: 2, relevance: 3 })], // 5: under the floor
    [story('rep', { memory: 'followup_candidate' }), jr({ importance: 4, relevance: 5, followup_status: 'repeat' })],
    [story('take'), jr({ importance: 3, relevance: 5, source_quality: 'hot_take' })],
    [story('nonai'), jr({ importance: 2, relevance: 5, event_type: 'not_ai' })],
    [story('old', { keys: ['url:https://old.com/x'] }), jr({ importance: 2, relevance: 5 })],
  ];
  const conf = { ...SELECT, cardBudget: 3 };
  const out = run(pairs, { conf, listedKeys: new Set(['url:https://old.com/x']) });
  assert.deepEqual(out.cards, ['w0', 'w1', 'w2']);
  assert.deepEqual(out.tiers.list, ['w3', 'off', 'b1', 'b2', 'b3']);
  assert.equal(out.counts.list, 5);
  assert.equal(
    out.placements.old.below_reason,
    'listed_before',
    'an earlier day\'s list story is marked, so "didn\'t make the cut" skips it too',
  );
  assert.equal(out.banner, 'Busy day: 5 stories cleared the bar. Showing the top 3; 2 more are listed below.');
  const short = run(pairs, { conf: { ...conf, listMax: 1 } });
  assert.deepEqual(short.tiers.list, ['w3']);
  assert.match(short.banner, /Showing the top 3; 1 more/, 'counts only the cleared stories the list shows');
});

test('busy means more Worth stories than card slots: an off-profile I4 in the overflow list alone is not a busy day', () => {
  const out = run(
    [
      [story('b'), release()],
      [story('w1'), jr({ importance: 4, relevance: 4 })],
      [story('w2'), jr({ importance: 4, relevance: 4 })],
      [story('off'), jr({ importance: 4, relevance: 2, matched_interest: 'none' })],
    ],
    { conf: { ...SELECT, cardBudget: 3 } },
  );
  assert.deepEqual([out.counts.cleared, out.tiers.overflow, out.day_type, out.banner], [4, ['off'], 'normal', null]);
});

test('sanity: when most AI stories are rated 3+, scoring is flagged as inflated (degraded)', () => {
  const pairs = Array.from({ length: 20 }, (_, i) => [
    story(`s${i}`),
    jr({ importance: i < 10 ? 3 : 2, relevance: 2, matched_interest: 'none' }),
  ]);
  const out = run(pairs);
  assert.equal(out.sanity.i3plus_share, 0.5);
  assert.ok(out.flags.some((f) => f.code === 'inflated' && f.level === 'degraded'));
  assert.ok(
    !run(pairs.map(([s, j], i) => [s, { ...j, importance: i < 5 ? 3 : 2 }])).flags.some((f) => f.code === 'inflated'),
  );
});

test('a story the judge left unscored is listed unranked if code alone confirms a release; the failure banner shows only the first error', () => {
  const rel = story('rel', {
    vendor: 'openai',
    tier1: true,
    artifacts: [art('openrouter_new', 'openai'), art('changelog', 'openai')],
    conf: 2,
    official_model_ids: ['gpt-6-5'],
  });
  assert.deepEqual(
    select([rel, story('x')], { judged: { x: jr() }, failed: false }, { knownIds: ['gpt-6'] }).tiers.unranked,
    ['rel'],
  );
  const err =
    'quota_exhausted (GenerateRequestsPerDayPerProjectPerModel-FreeTier: 20); daily quotas reset at midnight Pacific; backup: HTTP 400: API key not valid.';
  assert.equal(
    select([story('n')], { judged: {}, failed: true, error: err }).banner,
    'Ranking failed today (quota_exhausted (GenerateRequestsPerDayPerProjectPerModel-FreeTier: 20)). Nothing is shown rather than unranked headlines.',
  );
  const long = select([story('n')], { judged: {}, failed: true, error: `network: ${'word '.repeat(30)}` }).banner;
  assert.match(long, /^Ranking failed today \(network: word( word)*…\)\./, 'a long error is cut at a word');
});

test("release monitor: top-lab posts are listed without a notice; a Big release with no artifact gets one; artifact-less releases merge through their model's vendor", () => {
  const post = story('post', { vendor: 'google', tier1: true, artifacts: [art('lab_post', 'google')] });
  const out = run([
    [post, jr({ importance: 3, relevance: 3 })],
    [story('bare'), release()],
  ]);
  assert.deepEqual(
    out.release_monitor.map((r) => [r.story_id, r.kind]),
    [
      ['post', 'post'],
      ['bare', 'no_artifact'],
    ],
  );
  assert.deepEqual(
    out.notices.map((n) => n.code),
    ['big_no_artifact'],
  );
  const a = { ...story('a', { model_ids: ['claude-opus-5-5'] }), model_vendor: 'anthropic' };
  const b = { ...story('b', { model_ids: ['claude-opus-5-5'] }), model_vendor: 'anthropic' };
  const merged = run([
    [a, release()],
    [b, release()],
  ]);
  assert.equal(merged.tiers.big.length, 1);
});

test('a story you\'ve seen comes back only as a card: updates stay out of the headline list and "didn\'t make the cut" (10/07)', () => {
  const update = (id, I, R) => [
    story(id, { memory: 'followup_candidate' }),
    jr({ importance: I, relevance: R, followup_status: 'substantive_update', followup_kind: 'new_facts' }),
  ];
  const pairs = [
    ...Array.from({ length: 8 }, (_, i) => [story(`w${i}`), jr({ importance: 4, relevance: 5 })]), // fill the cards
    update('thin', 2, 5), // Mistral Large 4 on 10/07: an "update" at I2, below the bar
    update('past_cap', 3, 4), // OpenAI's math results on 10/07: Worth, but past the card cap
    update('card', 4, 5), // an update good enough for a card still gets one
    [story('new'), jr({ importance: 2, relevance: 5 })], // a new story below the bar is still listed
  ];
  const out = run(pairs, { conf: { ...SELECT, cardBudget: 9 } });
  assert.ok(out.cards.includes('card'));
  assert.deepEqual(
    out.tiers.list.filter((id) => ['thin', 'past_cap', 'card'].includes(id)),
    [],
  );
  assert.ok(out.tiers.list.includes('new'));
  assert.deepEqual(
    belowCut(out, Object.fromEntries(pairs.map(([s, j]) => [s.story_id, j]))).filter((id) => id === 'thin'),
    [],
  );
});

test('status: the run time cap has its own notice; other caps keep theirs; both degrade the edition', () => {
  const s = runStatus({}, [{ error: 'cap_time (no new call after 30 min)' }, { error: null }]);
  assert.equal(s.status, 'degraded');
  assert.deepEqual(
    s.reasons.map((r) => r.code),
    ['llm_time'],
  );
  assert.match(s.reasons[0].text, /AI provider was slow/);
  assert.deepEqual(
    runStatus({}, [{ error: 'cap_time (x)' }, { error: 'cap_cost ($1 per run)' }]).reasons.map((r) => r.code),
    ['llm_time', 'llm_cap'],
  );
});
