# Design

How Morning Brief works and why it is built this way. To run it, see [SETUP.md](SETUP.md). Code comments refer to these section numbers (`§3.6`) and to the milestone, gate and decision names in §1, §10 and §11 (`M0c`, `L1`, `D8`).

Numbers marked *measured* come from recorded days or production runs. "The reader" is the one person an instance of the brief is written for.

## 1. Goals and gates

| # | Goal | How the design meets it |
|---|---|---|
| G1 | Never miss a major model release or big research | Official release streams, a code rule that puts a confirmed new version from a top lab in Big news, and a monitor that flags any release it didn't |
| G2 | Follow topics and their popularity, not a list of sites | Streams are chosen by the kind of signal they carry; no publisher is followed for its own sake |
| G3 | Be honest on quiet days | A fixed bar in code, with no "fill to 8"; zero cards is a valid result |
| G4 | On crowded days, put the important stories first | Big news is uncapped, the rest is sorted by importance and capped at about 8 cards |
| G5 | Scores that hold from day to day | An anchored rubric, strict schemas, and placement decided by code |
| G6 | Never show the same story twice | Story memory; a strict rule for follow-ups |
| G7 | Never fail silently | A status, a stat line and a run report for every run; sanity checks on the AI's output |
| G8 | Arrive in the morning | A trigger that starts within seconds, with a backup |
| G9 | Cost almost nothing | Free sources, one cheap model, and hard caps in code |

**Gates.** Each part had to pass a measurable check before the next was built (results in §10).

| Gate | Pass condition |
|---|---|
| **L1** | On a backtest of September 2026, all 7 top-lab launches land in Big news and 3 look-alike listings stay out |
| **L2** | No Big story the reader rates as unwanted |
| **L3** | At least 90% of the stories the reader wants clear the bar, and 80% appear as cards |
| **L4** | At most 15% of cards are unwanted |
| **L5** | On a quiet day, no more than one card beyond what the reader wants |
| **L6** | Three reruns of a recorded day give the same Big news and at least 90% identical placements |
| **L7** | No repeats across consecutive days |

**Test data.** Recorded days are split into tuning days and held-out test days; prompts are never tuned on the test days. Backfilled days (`tools/backfill.mjs`) serve the grouping gold set and the release backtest.

## 2. The pipeline at a glance

```
 FETCH      8 streams, about 70 requests, $0                        about 290 items
   community: Hacker News     coverage: Techmeme      social: AINews
   research:  HF Daily Papers, alphaXiv
   official:  OpenRouter, Hugging Face lab orgs, lab changelogs and feeds
 EXTRACT    AI: split each AINews issue into separate events
 NORMALIZE  code: canonical URLs, merge items that share an exact key     about 260 units
 GROUP      AI: units about the same event become one story; drop non-AI and promotions
 ASSEMBLE   code: primary link, popularity band, match against memory     about 170 stories
 JUDGE      AI: importance 1-5 and relevance 1-5, each with a reason
 SELECT     code: release rules, the bar, the card budget                 about 8 cards, 15 headlines
 CARDS      AI: read each article, write the summary and why it matters
 REMEMBER   code: what was shown, so it isn't shown again
 WATCHLIST  optional: news and filings for chosen stock symbols (§3.11)
 REPORT     the edition for the site, and an HTML report of every decision
```

**Where the AI stops.** A model reads, groups, scores and writes. It doesn't decide what clears the bar, how many cards there are, or whether the day was quiet. Those are plain code, so they can be tested, replayed for free and explained after the fact.

## 3. Stage by stage

### 3.1 Fetch

One adapter per stream (`engine/sources/`), each isolated: a stream that fails or times out never stops the others.

- **Window.** The last 36 hours, or the time since the last published edition plus 2 hours if that is longer, up to 72. Memory (§3.9) removes the overlap between days, not the window.
- **Diff sources** (model catalogs, changelogs, sitemaps, feeds) are compared against saved seen-sets, because publisher dates can't be trusted: one model repo's creation date was a month before its release, and a catalog's date is when it listed the model.
- **First run.** With no seen-sets, only entries dated in the last 48 hours are emitted, so day one doesn't announce 460 "new" models.
- **Edited changelogs.** Entries are keyed by their text, so an edit looks like a new entry. An unseen entry dated more than 7 days ago is recorded as seen, not emitted.
- **At most 5 new entries per lab feed** per run; the rest wait for the next run instead of being marked seen.
- **Health.** A response that parses to zero entries counts as a failure, so changed markup is noticed. Each feed has a maximum staleness, which catches feeds that keep answering with old content.
- **Recording.** Every response is saved in the run folder, and `--replay` serves from it and fails on a miss, so any day can be rerun offline.

### 3.2 Normalize

1. **AINews extraction** (an AI call per part). Each issue is cut at its section headings into parts of about 12,000 characters; asked for a whole issue at once, the model covered about 30% of its links. Links are named by number, so every link kept really appears in the issue.
2. **Snippet cleanup.** Model cards lose their YAML and HTML; papers keep the full abstract.
3. **`canon(url)`** strips tracking parameters, mobile hosts and per-share gift tokens, and maps the variants of an arXiv or X link to one form.
4. **Exact keys**: `url:`, `arxiv:`, `hf:`, `gh:` (repo roots only), `model:` (official sources only) and `hnitem:`. A model name in a news headline is never a key, so "Model X is good at explainer videos" doesn't merge into Model X's launch.
5. **Units.** Items that share a key merge (union-find). Official items also merge by vendor and model family, so a release's sizes and tiers are one unit. A key that would build a unit of more than 40 items is skipped.

Exact keys found only 7 cross-source groups among 598 items on one measured day. That is why grouping by event needs a model.

### 3.3 Group and screen

One call groups units into stories, one real-world event each, and drops stories that aren't about AI or are promotional. Title similarity can't do this: true pairs scored 0.10-0.63 and unrelated pairs 0.25-0.27, so no threshold separates them.

- **Omission means "alone".** The answer lists only stories with several units, continuations of recent stories, and stories to drop. Asked to list every unit, the model lost a quarter of them.
- **Screening is per story.** When units were screened one at a time, dropped units came back as separate stories, which caused most of the missed merges on the gold set.
- **Code checks the answer.** A dropped story with an official, research or popular unit is kept whole. A keep rate outside 40-90% marks the run degraded.
- **A content-filter refusal** is retried once without the units that mention sexual content, which then stand alone. Before this, one flagged headline cost a whole day's grouping.
- **If the call fails,** every unit is its own story and the run is degraded.

The prompt is `engine/prompts/group.md`.

### 3.4 Popularity evidence

Each story's engagement becomes a coarse band (`low`, `medium`, `high`, `exceptional`) from fixed thresholds per signal family: Hacker News points, Techmeme outlet counts, AINews placement, paper upvotes. The thresholds are absolute, so the best story on a dead day doesn't look popular.

**The judge never sees popularity.** It scores the event; code adds at most one point for buzz (§3.6), so buzz is never counted twice. Official sources confirm a release but add no popularity.

### 3.5 Judge

Every story gets two independent scores, importance to the field and relevance to the reader, plus typed labels (event type, release class, follow-up status, source quality). The rubric is §5.

- Stories are shuffled with a fixed seed and judged in two parallel chunks; a chunk that times out is split in half.
- Each story comes with facts code looked up: the date of every member, and when each model it names was first listed. Coverage of last week's model then isn't read as a launch.
- Stories the judge leaves unscored go to a backup model from another provider, and the run is marked degraded.
- The prompt, model and settings are hashed into `judge_version`, so a change in scoring can be traced.

### 3.6 Select

A pure function from scores to placement, tested without a model call.

1. **Follow-ups.** A repeat is dropped. A real update can return, but not as Big news unless the model itself has just become available.
2. **Stale releases.** If every model a story names was listed before the window opened, importance is capped at 4: it is coverage, not a launch.
3. **Release rule.** A new version from a top lab, confirmed by that lab's own changelog, weights, post or catalog listing, is importance 5. So are major open weights with a real weights file.
4. **Variants** (a new mode, snapshot or tier of the same version) are capped at 2, unless the lab's own artifacts show a higher version number.
5. **Popularity** lifts importance 3 to 4, or 4 to 5 when exceptional. It never lifts a 1 or a 2, and low popularity never lowers a score.
6. **Release guard.** A confirmed version bump the judge under-called is raised to 5.

Then the bar:

| Placement | Rule |
|---|---|
| Big news | importance 5 |
| Worth your time | importance 4 with relevance 3 or more, or importance 3 with relevance 4 or more |
| Headline only | importance 4 outside the reader's topics |
| Worth reading | popular essays, tools and papers with relevance 4 or more, at most 2, only in leftover slots |
| Below the bar | everything else, and any hot take or promotion under importance 5 |

Big news is never capped. The rest share a budget of 8 cards. Up to 15 more stories form the headline list, each with a summary, which makes a wrong cut cheap.

**Honesty copy.** The stat line and the day's banner ("Quiet day: 2 of 91 stories cleared the bar.") are code templates, never model text. If ranking fails, only confirmed releases are shown, unranked; the brief never falls back to feed order.

### 3.7 Write cards

One call per card and per headline-list story, from the full text of the article rather than its headline.

- The extractor takes the longest article block, knows Hugging Face, GitHub and arXiv, and tries up to two other links when the first is blocked.
- A summary is 2-3 plain sentences, at most 50 words, and the first stands on its own. Cards add a line on why it matters.
- The writer can drop a story whose text contradicts its headline, but not one a lab has confirmed, and a dropped Big story always leaves a notice.

### 3.8 Deliver

The edition goes to the store (§7.3), and the site reads it through a function, so a new brief needs no deploy. The page (`site/`) is plain HTML, CSS and JavaScript with no build step. It shows the stat line, banner and notices, the cards, the headline list, and a collapsed "Didn't make the cut" list with each story's scores and reason.

The site is for one reader: every function checks an access key, and the database key never reaches the browser. The page runs no third-party script, under a strict Content-Security-Policy.

### 3.9 Remember

Every story shown, as a card, a headline or a near miss, is remembered for 60 days with its keys, links and the facts shown.

- A shared strong key, or two keys of any kind, matches a new story to a remembered one. Otherwise grouping's "continues" answer decides.
- A match with no new link is a rehash, dropped in code. With a new link it goes to the judge, along with the facts already shown.
- A story already seen returns only as a card, marked "Update", with a line saying what is new.
- Memory is saved only with a published edition, so a failed run can't swallow a release.

### 3.10 Learn

Every story has one-tap thumbs and an optional note. Taps queue on the device and are retried until the server confirms them; each has its own id, so a retry adds nothing twice. Ratings are append-only and carry the story's links, so they can score any later version of the engine.

Ratings don't change the ranking yet (§11, D8). For denser feedback, [LABELS.md](LABELS.md) describes rating whole days blind.

### 3.11 Watchlist

An optional section for up to 15 US-listed symbols: the last session's move next to the market's, news since the last brief, SEC filings and upcoming earnings. It reports news and facts, never advice, and never claims why a price moved.

It is a separate stage because the problem is the reverse of the main pipeline's. The topics are given, so finding items is easy and the work is discarding filler: one large company had 245 news items in a day, and 99 named it in the headline.

- **Sources.** Finnhub (free key, personal use) for quotes, news and the earnings calendar; SEC EDGAR for filings.
- **Code filters** by company name, opinion and listicle patterns, duplicates and what was already shown. One AI call then picks up to 3 events per symbol.
- **Labels come from timestamps.** A price is called a close only when the quote's own time says so, and each event is tagged before the open, during the session or after the close.
- **It can't hurt the brief.** It runs last, catches its own errors, makes no new request after 3 minutes, and never changes the run's status.
- **Privacy.** The symbols live only in the profile or the store. They are kept out of logs, reports and workflow artifacts.

The list comes from the profile's `Watchlist:` line until one is saved from the page, which then replaces it.

## 4. Sources

All free.

| # | Stream | Family | What it catches |
|---|---|---|---|
| 1 | Hacker News (Algolia API, 25+ points) | community | Developer and technical news, incidents, essays |
| 2 | Techmeme (homepage and river) | coverage | Business, policy and launches, with a count of outlets covering each |
| 3 | Latent Space AINews | social | What AI circles on X, Reddit and Discord treated as big |
| 4 | Hugging Face Daily Papers | research | Papers the community is surfacing |
| 5 | alphaXiv | research | What researchers are reading |
| 6 | OpenRouter model list, diffed | official | New closed and hosted models, within hours |
| 7 | Hugging Face lab organizations, diffed | official | Open weights on the day they appear |
| 8 | Lab Watch: 6 changelogs, 3 feeds, 1 sitemap | official | Lab announcements, and the primary link for most releases |

The exact feeds, thresholds and lab list are in `engine/config.mjs`; how to write an adapter is in `engine/sources/README.md`.

**Removed.** r/LocalLLaMA was a ninth stream until Reddit ended its RSS feeds in November 2026. AINews still covers it.

**Later.** Google News (broad, but it needs clustering and its terms are restrictive), TLDR AI, Hugging Face trending and more lab feeds. Each would be added only for a measured miss.

**Skipped.** The X API (at least $45 a month), raw arXiv (about 390 papers a day with no popularity signal), and GDELT, Lobsters and Google Trends (blocked, tiny or off-topic when tested).

## 5. Scoring

The full prompt is `engine/prompts/judge.system.md`, and its schema `judge.schema.json`.

### 5.1 Importance

How much the event matters to the AI field, the same for any reader. Absolute: a day with nothing above 2 is a correct result.

| Score | Meaning | Examples |
|---|---|---|
| 5 | Field-level | A new version of a top lab's model line; open weights near the state of the art; major AI regulation enacted |
| 4 | Major this week | A notable open-weights release; a real-world AI security incident; a deal of $10B or more |
| 3 | Notable | A specialist model from a top lab; a new public benchmark; a paper with a result others will act on |
| 2 | Minor | Variants and fine-tunes; routine features; funding rounds of any size; incremental papers |
| 1 | Noise | Deals, hot takes, tutorials, old models newly listed |

Unconfirmed reports score at most 3. When unsure, the judge takes the lower level. It writes its reason before its score.

### 5.2 Relevance and the reader profile

How squarely a story is about the reader's topics. The profile (`interests.md`) is a few plain lines: strong interests, some interest, avoid, and tone. The judge first picks the closest line; code then clamps relevance to that line's range (strong 3-5, some 2-4, none 1-2, avoid 1), so a story can't score high on a topic the reader never listed.

### 5.3 Release class

`new_version`, `major_open_weights`, `notable_model`, `variant_or_relisting` or `not_a_release`. This is the judge's opinion; the release rule (§3.6) also needs the lab's own confirmation.

### 5.4 Anchors

The prompt includes past events with fixed scores (`engine/prompts/anchors.json`). All predate 2026, and an anchor must be at least 30 days older than any test day. The first set came from the same week as the test data, and the judge matched those stories by name instead of scoring them.

## 6. Data model

### 6.1 Item
What every adapter returns: source, family, title, snippet, URL and canonical URL, dates, engagement and keys. `published_at` is set only when the source's date is trustworthy. Defined in `engine/lib/item.mjs`.

### 6.2 Story
What the judge sees: headline, up to 8 members (one per source first), the primary link, extra links, popularity evidence, official artifacts, the first-listed date of each model named, and any memory match.

**Primary link order:** the lab's own post, then a paper, a model card or repo, reporting, and a discussion thread. Reporting is ordered by outlets the reader subscribes to, established outlets, other sites, then paywalls. A changelog entry gives way to an article the reader can open, since it is one line on a docs page.

### 6.3 State
Five documents saved with each edition: `seen` (seen-sets), `health` (failure streaks per stream), `deferred` (entries held back by a cap), `stories` (memory) and `listed` (recent headline-list stories).

### 6.4 Feedback
One append-only row per tap or label: edition, story, rating, note, the story's links, and its placement and scores when shown.

### 6.5 Run summary
One row per run, even a crash: the funnel, stream health, every AI call with its tokens, time and cost, the rules that fired, and every story with its scores.

### 6.6 Edition
The JSON the site renders, one per day. [`demo/editions/`](../demo/editions) holds a real one.

## 7. Tech and operations

### 7.1 Layout
```
engine/
  run.mjs       the command line and the stage order
  config.mjs    every setting: streams, thresholds, models, caps
  sources/      one adapter per stream
  stages/       one file per stage (§2)
  lib/          HTTP, AI calls, URLs, article extraction, memory, the store
  prompts/      each prompt and its JSON schema
netlify/        the site's functions, the access check and the morning trigger
site/           the page
tools/          backfill, backtest, evaluation, labels, source probe
demo/           the sample edition behind npm run demo
test/           fixture tests: no network, no keys
```

Node 22+ and two runtime packages, `fast-xml-parser` and `node-html-parser`. AI calls, the database client and schema enforcement use `fetch` directly, which keeps retries, caps and cost accounting in one place.

Each stage writes its output to the run folder as `NN-<stage>.json`, so `--from <stage>` resumes from there.

### 7.2 Schedule
GitHub's own cron started a median 3.4 hours late (*measured* over 98 runs), so a Netlify scheduled function starts the workflow at 13:05 UTC through GitHub's API. The cron remains as a backup, and a run that finds the day already published stops in seconds. If the backup delivers two editions in a row, the page says the main trigger is failing.

### 7.3 Storage
Nothing the engine produces is committed. One interface (`engine/lib/store.mjs`) has two backends: Supabase Postgres over its REST API (`db/schema.sql`), or plain files for local runs, tests and the demo.

Each run starts from the last *published* edition and the state saved with it, so a forced rerun doesn't treat its own stories as repeats, and a failed day doesn't move the starting point.

### 7.4 AI calls
GPT-6 Luna on Azure OpenAI does every step, with Gemini Flash-Lite as the backup judge. `engine/lib/llm.mjs` puts both behind one function with strict JSON schemas, retries with backoff, and a log of every attempt.

Caps are checked before each call: 50 calls, 250K input and 120K output tokens, and $1.00 per run. No new call starts 30 minutes into a run, so a slow provider gives a degraded edition instead of a cancelled job.

### 7.5 Status and sanity checks

| Status | When | What the reader sees |
|---|---|---|
| `ok` | Everything worked, or only a minor stream failed | The brief |
| `degraded` | Grouping fell back, the backup judged, a cap was hit, or a check below tripped | The brief, with the reason |
| `failed` | Nothing was fetched, or no judge answered | Confirmed releases only, unranked, or nothing |

A schema catches malformed output. These checks catch output that is well formed and wrong:
- the share of items kept by screening is outside 40-90%;
- more than 35% of AI stories are rated 3 or higher;
- no story is rated 3 or higher although one is widely popular;
- more than 4 stories are Big news;
- a top lab's version bump isn't in Big news (a notice in the run report).

### 7.6 Running it locally
```
npm run demo                                    the site on a sample edition, no keys
node engine/run.mjs --no-llm                    the sources only, free
node engine/run.mjs                             a full dry run; report in out/runs/<edition>/report.html
node engine/run.mjs --until group               stop after a stage
node engine/run.mjs --replay <dir> --from judge rerun a recorded day from a stage
node engine/run.mjs --publish                   the daily run
node tools/eval.mjs <run>                       score a run against labels
```
All options are at the top of `engine/run.mjs`.

### 7.7 Secrets
The keys and where each one goes are in [SETUP.md](SETUP.md). They are sent in headers, never in URLs, and never logged.

A public repo's workflow artifacts can be downloaded by others, so they leave out the AI prompts and the judge's output (which quote the reader profile) and everything from the watchlist.

## 8. Costs

About $0.035 a day, roughly $1 a month, all of it GPT-6 Luna at $0.10 per million input tokens and $0.50 per million output tokens. The largest run so far cost $0.053. Sources, database, hosting and scheduling fit in free plans.

A larger judge, GPT-6 Sol, was tested at about $0.26 a day. It let through more of the stories the reader wanted, but was no better at telling a wanted story from a merely fine one, so the small model stayed.

## 9. Not built: alerts

Instant alerts for major releases would need a second always-on service with its own state. The daily edition already shows a confirmed release the next morning, so this waits for evidence that it's needed.

## 10. Milestones and results

| Milestone | What it added | Result |
|---|---|---|
| **M0a** | A probe of every source from GitHub's servers | 54 of 54 requests answered; one blocked endpoint was replaced |
| **M0b** | Fetch and normalize, no AI | Every exact-key merge on 4 recorded days was checked by hand; none was wrong |
| **M0c** | The AI stages, on recorded days | Gates below |
| **M0d** | A held-out week replayed in order | No repeats over 8 days (L7), after two bugs it exposed were fixed |
| **M1** | Database, site, daily schedule | In production since 2026-10-06 |
| **W1, W2** | The watchlist, and editing it from the page | Built and tested; not yet measured in production |

**M0c gates**
1. **Grouping**, on hand-checked pairs over 3 runs: precision 1.00, recall 0.88, and no forbidden merge. Before screening moved from units to stories, recall was 0.71.
2. **Selection rules:** 8 scenario tests, from a quiet weekend to a mislabeled release.
3. **L1, releases:** all 7 launches in Big news, and all 3 look-alikes stayed out.
4. **Memory:** a rehash is dropped, and weights released a day later come back as an update.
5. **Judge effort:** low reasoning did as well as medium for less. **L6** passed: identical Big news, 93-95% identical placements.
6. **Failures:** with invalid keys, the edition fails visibly and saves no state.
7. **A live run:** 3.5 minutes, $0.030.

**Production, 2026-10-06 to 2026-12-14**
- **70 of 70 days published.** After the manual first run, 68 of 69 editions were out by 13:30 UTC; the typical one is out about 8 minutes after the trigger.
- **66 ok, 4 degraded,** each with its reason on the page: a content-filter refusal (since fixed), screening that kept everything, a day the backup model ranked half the stories, and a slow AI provider.
- **$2.41 in total.**
- **Open: is the brief worth reading?** L2-L5 depend on the reader's ratings, and only 38 stories have been rated, 16 up, 18 down and 4 "should've been in". Most early thumbs-down were benchmark papers and repeats, which a profile change and a fix to memory then addressed. There are too few ratings since to say by how much.

**Known limits**
- The brief reads English-language sources and covers AI only.
- A minor stream that fails shows on the page only in the count ("7 of 8 streams"); the run report has the detail.
- Borderline stories can change placement between reruns of the same day.

## 11. Decisions

- **D1. Model.** GPT-6 Luna for everything. The first plan, Gemini's free tier, answered "high demand" for most of a day during testing, and failed calls counted against its quota.
- **D2. Top labs.** The release rule covers 12 labs, Chinese and European ones included, rather than only the largest US ones.
- **D3. Blind labels.** Whole days are rated from headlines alone, before the engine's picks are shown.
- **D4. Trigger.** Netlify's scheduler, because GitHub's is hours late (§7.2).
- **D5. News first.** A card's summary is the product, so a paywalled source is acceptable. A separate lane for long reads is still an idea.
- **D6. Outlets.** When several outlets cover a story, the link goes to one the reader can open.
- **D7. Umbrella events.** A keynote is one story, not one per announcement.
- **D8. No AI model of the reader's taste.** Two versions were built and removed. Predicting ratings from a written taste profile did no better than the judge's own scores (AUC 0.59-0.67 against 0.62-0.73, with wide error bars on about 60 labels). The plan is a small statistical model once there are 150-250 ratings, limited to a fifth of the score, and kept only if it wins on later days. Until then the headline list makes misses cheap.

## 12. Risks

| Risk | Mitigation |
|---|---|
| A source blocks requests or changes its format | Isolated adapters, zero entries counted as failure, a staleness limit per feed, fixture tests |
| Grouping merges two different events | A same-event rule in the prompt, a gold set with forbidden merges, suspicious merges listed in the report |
| The judge is wrong about a release | The release rule needs the lab's own confirmation, the guard catches under-calls, and Big news with no official artifact is flagged in the report |
| The AI returns plausible nonsense | The sanity checks in §7.5 |
| The trigger's token expires | The backup cron still delivers, and the page says why it was late |
| Costs run away | Caps checked before every call |
| Source terms (Techmeme's pages, alphaXiv's internal API) | One reader, about 70 requests a day, and every stream is optional |
