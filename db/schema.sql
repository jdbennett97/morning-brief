-- Morning Brief storage for Supabase Postgres (docs/DESIGN.md §7.3). Paste this file into the
-- project's SQL editor and run it; running it again is safe.
--
-- Only the server reads or writes. The engine (GitHub Actions) and the Netlify functions use the
-- project's secret key, which acts as the service_role. Row-level security is on with no policies
-- and nothing is granted to anon or authenticated, so the publishable key reads nothing.

-- One edition per day: the digest v2 JSON the site renders (§6.6).
create table if not exists editions (
  edition date primary key,             -- the local date in America/Los_Angeles
  status text not null check (status in ('ok', 'degraded', 'failed')),
  trigger text not null,                -- netlify | schedule | manual
  generated_at timestamptz not null,
  data jsonb not null
);

-- One row per engine run, published or not (§6.5): the funnel, sources, LLM calls and cost, and
-- every judged story with its member URLs and scores.
create table if not exists runs (
  id bigint generated always as identity primary key,
  edition date not null,
  started_at timestamptz not null,
  trigger text not null,
  status text not null check (status in ('ok', 'degraded', 'failed', 'crash')),
  published boolean not null,
  duration_s integer,
  cost_usd numeric(10, 5),
  summary jsonb not null
);
create index if not exists runs_edition on runs (edition);

-- Engine state saved with each published edition (§6.3): seen, health, deferred, stories, listed.
-- A run starts from the state saved with the last published edition; the last 14 days are kept.
create table if not exists state (
  edition date not null,
  name text not null,
  data jsonb not null,
  primary key (edition, name)
);

-- Personal settings. 'profile' is the reader profile (interests.md: interests, avoid, tone and
-- subscriptions).
create table if not exists settings (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);

-- What the reader thought of a story (decision D8): thumbs from the site and imported labels. Each
-- row carries the story's member URLs, so it maps onto any later run's stories.
create table if not exists feedback (
  id bigint generated always as identity primary key,
  tap_id text unique,                   -- one id per tap or label, so a retried insert can't add it twice
  at timestamptz not null default now(),
  source text not null check (source in ('site', 'labels')),
  edition date not null,                -- the edition rated, or the labeled day
  story_id text,
  rating text not null check (rating in ('up', 'down', 'miss', 'clear', 'must', 'want', 'meh', 'no')),
  note text not null default '',
  urls text[] not null default '{}',
  data jsonb not null default '{}'      -- site: the story as shown; labels: the label's other fields
);
create index if not exists feedback_edition on feedback (edition);

-- Labeled days (tools/label.mjs): the batch the labeling page showed, and the day's tag and top 3.
create table if not exists label_days (
  day date primary key,
  split text not null check (split in ('tune', 'test')),
  batch jsonb,
  data jsonb
);

-- One row per tools/eval.mjs run against a day's labels.
create table if not exists evals (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  day date not null,
  data jsonb not null
);

alter table editions enable row level security;
alter table runs enable row level security;
alter table state enable row level security;
alter table settings enable row level security;
alter table feedback enable row level security;
alter table label_days enable row level security;
alter table evals enable row level security;

revoke all on editions, runs, state, settings, feedback, label_days, evals from anon, authenticated;
grant select, insert, update, delete on editions, runs, state, settings, feedback, label_days, evals to service_role;
grant usage, select on all sequences in schema public to service_role;
