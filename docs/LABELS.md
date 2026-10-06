# Story labels

A reader's ratings of real days' stories: the target the engine is tuned and tested against (DESIGN.md §1 launch gates, §10 M0c-M0d). Labels are personal, so they live in the store (`engine/lib/store.mjs`), not in the repo: the Supabase tables `feedback` (with `source = 'labels'`), `label_days` and `evals` (`db/schema.sql`), or `out/store/` when no Supabase keys are set. From M1, one-tap thumbs on the site are the main label source; this loop is for dense, blind labeling of whole days.

## The loop

1. **Prepare a day** from a run that went through select. The backup judge is enough, since it only decides which stories you see, and `--backup-judge` keeps the judge model's daily quota untouched:
   `node engine/run.mjs --replay <recording> --until select --backup-judge --out out/runs/<run>`, then `node tools/label.mjs prepare out/runs/<run>` stores the day's batch and writes the labeling page's documents to `out/labels/<day>/`.
2. **Load it into the labeling page** (a private claude.ai artifact built from `tools/labeler.html`, with its own database): Claude writes `days/<day>`, `engine/<day>`, `labels/<day>` and the `meta/index` entry with ArtifactData.
3. **Label** on a phone or laptop: Must / Want / Meh / No per story, rated on the story itself even when its link won't open (tap **Couldn't open** for a paywall or a broken link), optional reasons, grouping flags, then the day type and your top 3. Finishing the day unlocks the engine's picks, so labels stay blind.
4. **Import**: Claude reads `labels/<day>` from the page (ArtifactData `get` with `out_dir`) and runs `node tools/label.mjs import <that file>`. Importing a day again replaces its labels.
5. **Evaluate**: `node tools/eval.mjs out/runs/<run>` scores any run of that day against the labels (gates L2-L5, misses and junk by likely cause) and adds a row to `evals`. `node tools/eval.mjs grouping out/runs/<run>` scores grouping against `data/gold-groups.json` (gate 1). Across days run in order with `--save-state`: `node tools/eval.mjs repeats <runs...>` lists stories shown again (L7), and `node tools/eval.mjs streams <runs...>` counts the must/want stories only one stream found (the M0d stream ablation).

## A batch

About 40 stories, shuffled: every card the engine shows, up to 20 stories from the headline list under the cards, 12 random stories from below the bar, and 5 units screening dropped. The engine's placement for each is in the batch and the page's `engine/<day>` document, never shown before you finish.

## What is stored

| Where | One row per | Fields |
|---|---|---|
| `label_days.batch` | day | `day, split, prepared_at, source_run, judge_version, counts`, `stories[]` (what you saw: `sid, kind, title, url, where, access, date, snippet, members[], n_sources, urls`; `access` is `yours`, `paywall` or null, from the profile's Subscriptions line and `OUTLETS` in engine/config.mjs), `engine{sid: placement, I, R, rules, labels, reasons}` |
| `feedback` (`source = 'labels'`) | labeled story | `edition` (the day), `story_id` (the batch's `sid`), `rating` (the label), `note`, `urls[]`, and in `data`: `split, kind, reasons[], title, not_same[]` (member URLs you said don't belong), `dup_of, link, where, blocked` (you couldn't open the link), `at` |
| `label_days.data` | day | `day, split, day_tag, top3[{sid, title}], labeled, of, done_at` |
| `evals` | eval run | `at, day`, and in `data`: `run, judge_version`, the gate counts |
| `data/gold-groups.json` (in the repo) | gold day | `units{uid: title, urls, items}`, `same[[a, b]]`, `different[[a, b]]` |

**Labels:** `must` (you'd be annoyed to miss it; Big-news level), `want` (glad it's in the brief), `meh` (a headline is enough), `no` (leave it out). They are the design's M / S / F / N.

**Reasons** (optional): for must/want `release, research, tool, policy, industry`; for meh/no `not_topic, not_important, old_news, low_quality, promo, not_ai`.

## Rules

- **Labels attach to member URLs, not story ids.** A later run with different grouping or prompts is scored on the same labels: each of its stories takes the highest label among the labeled stories it shares a URL with. You never relabel a day because the engine changed. A member you marked "not the same story" doesn't carry the label.
- **Tune vs test.** 2026-09-26 to 2026-10-02 are the held-out M0d days (`split: test`): prompts are never tuned on them. Every other day is `tune`.
