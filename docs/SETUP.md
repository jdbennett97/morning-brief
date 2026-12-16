# Setup

How to run Morning Brief yourself: locally first, then with a database, then deployed. How it works is in [DESIGN.md](DESIGN.md); what is stored where is §7.3.

To see the page first, with no keys, run `npm ci`, then `npm run demo`, and open http://localhost:8000 with the access key `demo`.

## 1. Run it locally

1. Install Node 22 or newer, then `npm ci`.
2. `npm test` runs the fixture tests: no network, no keys.
3. **Your profile.** Copy `interests.example.md` to `interests.md` (git-ignored) and edit it:
   - `Strong interest in`, `Some interest in` and `Avoid`: comma-separated topics. The judge scores each story's relevance against them.
   - `Tone`: what kind of sources you prefer.
   - `Subscriptions`: news sites you can read past their paywall (domains, comma-separated, or nothing). A news story links to one of them when it covered the story.
   - `Watchlist` (optional): up to 15 US-listed symbols for the watchlist section at the top of the page, with aliases in parentheses separated by `;` (`Watchlist: AAPL, MSFT (Microsoft; Satya Nadella)`). It shows news and SEC filings, not advice (DESIGN §3.11). On the published site you can also edit the list from the page (the section's Edit link, or "Add a watchlist" at the bottom); once you save there, that list replaces this line.

   Without `interests.md`, local runs use the example and say so.
4. **Keys.** Copy `.env.example` to `.env` (git-ignored) and fill it in:
   - `AZURE_OPENAI_ENDPOINT` and `AZURE_OPENAI_API_KEY`: an Azure OpenAI resource with a deployment named `gpt-6-luna` (the judge and the bulk steps, `LLM.models` in `engine/config.mjs`).
   - `GEMINI_API_KEY`: the backup judge (Gemini Flash-Lite, free tier, from Google AI Studio).
   - For a watchlist: `FINNHUB_API_KEY`, a free key from [finnhub.io](https://finnhub.io) (its free tier is for personal use: bring your own key, and don't publish editions or screenshots containing its data), and `SEC_USER_AGENT`, the contact SEC EDGAR asks every caller to name, such as `morning-brief you@example.com`.
5. Run it:
   - `node engine/run.mjs --no-llm`: the sources only, free. It prints each stream's health.
   - `node engine/run.mjs`: a full dry run, about $0.03-0.04 of GPT-6 Luna. The report is `out/runs/<edition>/report.html`, the brief `edition.json`, and state is kept in `out/state/`.
   - `node engine/run.mjs --publish`: the daily run. It skips a day already published, and stores the edition, a run summary and state. Without database keys the store is `out/store/`.

More options (replays, `--from`, `--until`) are at the top of `engine/run.mjs`.

## 2. The database (Supabase, free)

Published runs, the site and your ratings share a Postgres database on Supabase's free plan, reached over its REST API.

1. **Create a project** at [supabase.com](https://supabase.com) on the Free plan, in a region near where it runs (an East US region suits GitHub Actions and Netlify's default function region). Keep the database password in a password manager; the app never uses it.
2. **Create the tables.** In the dashboard, open **SQL Editor**, then **New query**. Paste all of [`db/schema.sql`](../db/schema.sql) and click **Run**. It says "Success. No rows returned.", and **Table Editor** shows `editions`, `runs`, `state`, `settings`, `feedback`, `label_days` and `evals`. Running it again is safe.
3. **Copy two values** into `.env`:
   - `SUPABASE_URL`: the project URL, `https://<project-ref>.supabase.co`, from **Project Settings → Data API** or the **Connect** dialog. The form ending in `/rest/v1` works too.
   - `SUPABASE_SECRET_KEY`: a secret key (`sb_secret_…`) from **Project Settings → API Keys → Secret keys**. Not the publishable key, and not the legacy `service_role` key.

   Only the server side ever holds this key: your machine, GitHub Actions and the Netlify functions. The tables have row-level security on with no policies, so the publishable key reads nothing.
4. `node tools/store.mjs check` confirms that the key reaches every table and that a write the size of a day's state goes through. It's free.
5. `node tools/store.mjs push-profile` uploads `interests.md`. Published runs read your profile from the database, so run this again after you edit the file, or edit the `profile` row in the `settings` table directly.
6. `node engine/run.mjs --publish` now publishes to Supabase. `--store files` publishes to `out/store/` instead.

A free project pauses after 7 days without activity. The daily run keeps it awake; if it does pause, restore it from the dashboard.

## 3. Deploy: the daily run and the phone site

GitHub Actions runs the engine each morning (`.github/workflows/digest.yml`), Netlify serves the site and starts that run at 13:05 UTC, and both use the database from step 2. Nothing is committed to the repo. DESIGN §7.2 and §7.7 have the details.

### 3.1 The daily run (GitHub Actions)

1. In your copy of the repo on GitHub, open **Settings → Secrets and variables → Actions** and add a **New repository secret** for each of:
   - `AZURE_OPENAI_ENDPOINT` and `AZURE_OPENAI_API_KEY`
   - `GEMINI_API_KEY`
   - `SUPABASE_URL` and `SUPABASE_SECRET_KEY`
   - for a watchlist, `FINNHUB_API_KEY` and `SEC_USER_AGENT`

   The values are the ones in your `.env`. From a terminal, `gh secret set <NAME>` asks for each value instead.

   If your copy of the repo is public, other people can read the run logs and download the artifacts. Those leave out your profile and your watchlist, but they show which stories you were given and their scores.
2. Make sure the database has your profile: `node tools/store.mjs push-profile`. A published run reads it from there and stops if it's missing.
3. Try it: **Actions → Daily brief → Run workflow**. A full run takes 5-10 minutes and costs about $0.03-0.04 of GPT-6 Luna. Afterwards the `editions` table has today's row, and the run's **Artifacts** hold its folder, including `report.html`.

The workflow also has a backup cron at 14:37 UTC. GitHub starts scheduled runs hours late, so the Netlify trigger in 3.3 comes first, and a run that finds today already published stops after a few seconds.

### 3.2 A token for the trigger

The 13:05 UTC trigger starts the workflow through GitHub's API, so Netlify needs a token that can do only that.

1. On GitHub, open **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. Fill it in:
   - **Name:** `morning-brief trigger`.
   - **Expiration:** up to a year. Set a reminder: when it expires, the trigger stops, and the brief arrives hours late from the backup cron (the page then shows a "Primary trigger failing" notice).
   - **Repository access:** only this repository.
   - **Permissions → Repository permissions → Actions:** Read and write. GitHub adds Metadata: Read-only by itself.
3. Copy the token; it goes into Netlify as `GH_TOKEN`.

### 3.3 The site (Netlify)

1. On [app.netlify.com](https://app.netlify.com), choose **Add new project → Import an existing project → GitHub**, and pick this repository with the branch `main`. `netlify.toml` sets the rest (publish `site`, functions `netlify/functions`), so leave the build settings as they are.
2. In **Project configuration → Environment variables**, add these, marking the keys as secret:
   - `SHARED_SECRET`: the site's access key, the same as in your `.env`. Make it long and random, since anyone can find the site's URL: `node -e "console.log(crypto.randomUUID())"` prints one.
   - `SUPABASE_URL` and `SUPABASE_SECRET_KEY`.
   - `GH_REPO`: `owner/name` of this repository.
   - `GH_TOKEN`: the token from 3.2.

   Add them before the first deploy: a function sees a variable only from the next deploy on. To apply one you change later (say a new `GH_TOKEN`), redeploy through a build hook (**Project configuration → Build & deploy → Build hooks**, then `curl -X POST -d {} <hook URL>`), since `netlify/ignore.sh` may skip a plain redeploy when no site file changed.
3. Open the site's URL and enter the access key once; the page remembers it. It shows today's brief, or the last one under a "Today's brief isn't out yet" banner.
4. The next morning, check that the trigger fired: **Logs → Functions → trigger-digest** says `started digest.yml`, and the workflow run's trigger is `netlify`.

**Netlify credits.** The Free plan has 300 credits a month, and each production deploy costs 15. A new brief needs no deploy (the site reads the database), and `netlify/ignore.sh` skips a deploy when nothing the site or its functions ship has changed. Every pull request gets a free deploy preview with the same functions and database, so iterate there. Scheduled functions run only on the production deploy.

### 3.4 Run the site locally

`node server.mjs` serves `site/` on port 8000 and runs the same functions. It needs `SHARED_SECRET` in `.env`, and reads the database when its keys are set. `node server.mjs --store files` uses `out/store/` instead, so a local test never touches the real data.
