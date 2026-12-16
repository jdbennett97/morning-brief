# Morning Brief

A once-a-day AI news brief for one reader. It scans about 290 items from 8 free sources each morning, merges them into stories, and shows the few that clear a fixed bar. On a quiet day it says so instead of filling the page.

It has published every day since October 6, 2026, for about $1 a month.

<p>
  <img src="docs/images/brief-light.png" width="340" alt="The brief on a phone: a line saying 11 of 170 stories cleared the bar, then a Big news card marked as an update">
  <img src="docs/images/brief-dark.png" width="340" alt="The same page in dark mode">
</p>

## Try it

You need Node 22 or newer. No keys or accounts.

```
npm ci
npm run demo
```

Open http://localhost:8000 and enter the access key `demo`. The page shows the real edition from December 11, 2026, unedited, served by the same code as the live site.

## How it works

```mermaid
flowchart LR
  A["Fetch<br/>8 sources"] --> B["Merge<br/>exact duplicates"]
  B --> C["Group by event<br/>(AI)"]
  C --> D["Score importance<br/>and relevance (AI)"]
  D --> E["Apply the bar<br/>(code)"]
  E --> F["Write summaries<br/>(AI)"]
  F --> G["Publish<br/>and remember"]
```

- **AI judges; code decides.** A model groups, scores and summarizes. What clears the bar, how many cards there are and whether the day was quiet are plain code, which is tested and can be replayed on recorded days.
- **Importance and relevance are scored separately.** Importance is the same for any reader; relevance is measured against a short plain-text profile. The judge never sees how popular a story is; code can add at most one point for that.
- **Major releases have a safety net.** A new version from a top lab, confirmed by the lab's own changelog, weights, post or catalog listing, is Big news even if the judge under-rates it.
- **It remembers.** A story you've seen returns only when something new happened, marked with what changed.
- **It doesn't fail silently.** Every run ends as ok, degraded or failed, and a problem that affects the ranking is stated on the page. Sanity checks catch AI output that is well formed but wrong.

Everything runs on free plans except the AI calls: GitHub Actions runs the engine, Supabase stores the editions, and Netlify serves the page. There are two runtime dependencies and no AI SDK or front-end framework.

## Results

| | |
|---|---|
| Days published | 70 of 70 (October 6 to December 14, 2026) |
| On time, by 13:30 UTC | 68 of 69 scheduled editions |
| Degraded days | 4, each with the reason on the page |
| Cost | $0.035 a day on average, $2.41 in total |
| Release backtest | 7 of 7 major model launches caught, 3 of 3 look-alikes rejected |
| Grouping, on hand-checked pairs | Precision 1.00, recall 0.88 |

**Still open:** whether the picks are good enough. Only 38 stories have been rated so far, about half of them thumbs-up, which is too few to judge. The [design doc](docs/DESIGN.md#10-milestones-and-results) has the full results, including what didn't work.

## Run your own

[docs/SETUP.md](docs/SETUP.md) covers it in three steps: run the engine locally, add the database, then deploy the daily run and the site. The sources alone need no keys:

```
node engine/run.mjs --no-llm
```

## Find your way around

| Path | What's there |
|---|---|
| [`engine/`](engine) | The pipeline: one file per source and per stage, the prompts, and every setting in `config.mjs` |
| [`site/`](site), [`netlify/`](netlify) | The page and its functions |
| [`tools/`](tools) | Backtest, evaluation and source checks |
| [`test/`](test) | Fixture tests, with no network or keys (`npm test`) |
| [`docs/DESIGN.md`](docs/DESIGN.md) | How each part works and why |

## License

[MIT](LICENSE). The brief links to other people's reporting; the license covers this code, not the articles.
