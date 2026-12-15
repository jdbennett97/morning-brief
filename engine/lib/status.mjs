// Run status (docs/DESIGN.md §7.5): ok, degraded or failed, from the stages' flags plus the
// fetch-level rules. Never silent: every reason is a notice.
//   failed:   0 items fetched, or the judge failed after the backup
//   degraded: grouping fell back; the backup judge ranked; a cap was hit; OpenRouter or >= 50% of
//             changelogs failed; < 50% of streams ok; or a sanity check tripped

const CAP = /^cap_/;

export function runStatus(outputs, llmLog = []) {
  const reasons = [];
  const fetch = outputs.fetch;
  if (fetch) {
    const ok = fetch.health.filter((h) => h.ok).length;
    if (!fetch.items.length)
      reasons.push({ level: 'failed', code: 'no_items', text: 'No items were fetched from any source' });
    else if (ok < fetch.health.length / 2)
      reasons.push({
        level: 'degraded',
        code: 'streams',
        text: `Only ${ok} of ${fetch.health.length} streams worked today`,
      });
    const or = fetch.health.find((h) => h.source === 'openrouter');
    const lab = fetch.health.find((h) => h.source === 'labwatch');
    const changelogs = (lab?.subfeeds ?? []).filter((s) => !/_rss$|_sitemap$/.test(s.id));
    const badLogs = changelogs.filter((s) => !s.ok).length;
    if ((or && !or.ok) || (changelogs.length && badLogs >= changelogs.length / 2)) {
      reasons.push({
        level: 'degraded',
        code: 'release_detection',
        text: 'Release detection impaired today (OpenRouter or most changelogs failed)',
      });
    }
  }
  for (const out of Object.values(outputs)) for (const f of out?.flags ?? []) reasons.push(f);
  // The watchlist (§3.11) never changes the brief's status: its own notices say what went wrong.
  const caps = llmLog
    .filter((c) => c.stage !== 'watchlist')
    .map((c) => c.error ?? '')
    .filter((e) => CAP.test(e));
  if (caps.some((e) => e.startsWith('cap_time')))
    reasons.push({
      level: 'degraded',
      code: 'llm_time',
      text: 'The AI provider was slow: the run reached its time limit for AI calls, so some steps were skipped',
    });
  if (caps.some((e) => !e.startsWith('cap_time')))
    reasons.push({ level: 'degraded', code: 'llm_cap', text: 'An LLM cap was hit; some steps were skipped' });
  const status = reasons.some((r) => r.level === 'failed')
    ? 'failed'
    : reasons.some((r) => r.level === 'degraded')
      ? 'degraded'
      : 'ok';
  return { status, reasons };
}
