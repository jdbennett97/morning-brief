# Source adapters

One file per stream in `engine/config.mjs` → `STREAMS`, named `<stream>.mjs`. The fetch stage (`engine/stages/fetch.mjs`) loads it, runs it in isolation with a timeout, validates every item with `makeItem`, and computes health.

```js
export default {
  name: 'hn',
  async fetch(ctx) {
    // ...
    return {
      items: [ /* plain objects; see engine/lib/item.mjs for fields */ ],
      parsed: 115,                 // entries parsed from the source BEFORE filtering or diffing (drives health)
      newest_entry_at: '2026-…Z',  // newest entry the source lists, new or not (drives staleness)
      notes: [],                   // optional human-readable notes for the report
      subfeeds: [],                // optional, multi-feed sources only: [{ id, ok, error, parsed, emitted, newest_entry_at, maxStalenessDays }]
    };
  },
};
```

## `ctx`

| Field | What |
|---|---|
| `now`, `since` | `Date`s: run time and window start. Only emit entries inside the window, unless the source is a diff source (see below). |
| `edition`, `weekend`, `replay` | edition date (Pacific), weekend flag, replay flag |
| `conf` | this stream's entry in `STREAMS` |
| `vendors`, `repackRe`, `bootstrapHours` | from `config.mjs` |
| `http.get(url, { label, as: 'json' \| 'text', optional })` | returns `{ ok, status, body, json, error }` and never throws. **`label` must match the probe's name for the same request** (for example `hn_algolia`, `hf_org_Qwen`, `lab_openai_changelog`) so probe recordings replay. Enrichment requests that may be missing in a replay (a README, a page title) pass `optional: true` and use a label like `hf_readme_<org>__<repo>`. |
| `seen(key)` | seen-set for diff sources: `{ bootstrap, has(id), add(id) }`. On `bootstrap` (first run), only emit entries whose own timestamp is trustworthy and within `bootstrapHours` (a sitemap `lastmod` is not: it moves when an old page is edited), and add everything to the set. Changes are staged: they are kept only if the adapter returns without throwing or timing out, so a failed run can't mark entries seen that it never emitted. |
| `deferred` | `{ [key]: entries[] }` held back by per-feed caps; carry them to the next run instead of marking them seen |
| `notice(level, code, text)` | adds a notice to the report and edition (`level`: `info` or `warn`) |

## Rules

- Never throw for an HTTP failure: return what you have, and health reflects the failed request. Throw only for bugs or unparseable responses (the fetch stage records the message).
- A 200 that parses to 0 entries must return `parsed: 0`, so the fetch stage flags `empty_parse`. Never hide a markup change.
- Put the source's own identity keys in `extra` (e.g. `extra.hn_id`, `extra.arxiv_id`), not in `keys`; normalization builds keys.
- `published_at` only when the source's timestamp is trustworthy; `first_seen_at` is filled by the fetch stage.
- Snippets: ≤400 characters, except paper abstracts (full) and cleaned model-card intros (≤2,000).
- Tests: `test/sources/<stream>.test.mjs` with trimmed fixtures in `test/fixtures/<stream>/` (each ≤60 KB). Run one file with `node --test test/sources/<stream>.test.mjs`.
