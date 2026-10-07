# Morning Brief v2

A private, once-a-day AI news brief. It follows topics and their popularity across the web, not a fixed list of sites. It only shows what clears a fixed bar, and it says so plainly on quiet days.

The full design is in [docs/DESIGN.md](docs/DESIGN.md). It's built milestone by milestone, and each step has its own pass/fail gate.

**Status: M0b done** (all 9 sources fetched, merged into units and reported, with no AI calls; recorded days replay offline). Next: M0c, the Gemini stages (grouping, judging, cards) on recorded days. The old engine keeps sending the daily email until the M1 cutover.

## Run locally (Node 22+)

```
node tools/probe.mjs            # check every source; raw responses saved to out/probe/<stamp>/
node tools/probe.mjs hn hf_org  # only sources whose names start with these
node tools/preflight.mjs        # check the Gemini key, models and JSON output (needs GEMINI_API_KEY in .env)
npm test                        # unit tests (fixtures only, no network)
node engine/run.mjs             # live dry run: fetch, normalize, report to out/runs/<edition>/report.md (state in out/state/)
node engine/run.mjs --replay <recording dir>   # replay a recorded day offline (a probe dir or a run's http/ dir)
```

Copy `.env.example` to `.env` for local keys. `.env` is git-ignored. Your profile, the keys and the database: [docs/SETUP.md](docs/SETUP.md).

`npm run lint` (ESLint) and `npm run format` (Prettier) keep the code tidy; CI runs both checks and the tests on every pull request.

## In GitHub Actions

`Daily brief` (`.github/workflows/digest.yml`) runs the engine each morning: a Netlify scheduled function starts it at 13:05 UTC, and a late GitHub cron is the backup. It publishes to the database and keeps the run folder (recorded responses, stage outputs, the HTML report) as a 30-day artifact. `CI` runs lint, the format check and the tests on every pull request. Setup: [docs/SETUP.md](docs/SETUP.md).
