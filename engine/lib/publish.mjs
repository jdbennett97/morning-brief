// Publishing a daily run to the store (docs/DESIGN.md §7.2-7.3): run.mjs --publish.

import { PUBLISHED } from './store.mjs';

export const secondsSince = (t) => Math.round((Date.now() - t.getTime()) / 1000);
export const costOf = (llm) => Number((llm?.log ?? []).reduce((s, c) => s + (c.cost_usd ?? 0), 0).toFixed(5));

/**
 * Trigger health (§7.2): the backup cron publishing two days running means the 13:05 UTC trigger
 * failed twice. A notice, not a status change.
 */
export function triggerNotice(trigger, last) {
  return trigger === 'schedule' && last?.trigger === 'schedule'
    ? {
        level: 'notice',
        code: 'trigger_health',
        text: 'Primary trigger failing: the last two editions came from the backup schedule (check the GH_TOKEN expiry or the Netlify function)',
      }
    : null;
}

/**
 * Store a published run: state first (only for a complete run that didn't fail), then the edition
 * (a failed one never replaces an edition already published today), then the run summary. If a
 * write fails the run fails, and the next run redoes the day from the last published edition's state.
 * Returns what was written.
 */
export async function publish(store, ctx, outputs, { today, complete, startedAt }) {
  const status = ctx.status.status;
  const withState = complete && status !== 'failed';
  if (withState) await store.saveState(ctx.edition, ctx.state);
  const edition = outputs.report?.edition ?? null;
  const keepToday = status === 'failed' && PUBLISHED.includes(today?.status);
  const published = Boolean(edition && !keepToday);
  if (published)
    await store.putEdition({
      edition: ctx.edition,
      status,
      trigger: ctx.trigger,
      generated_at: edition.generated_at,
      data: edition,
    });
  await store.addRun({
    edition: ctx.edition,
    started_at: startedAt.toISOString(),
    trigger: ctx.trigger,
    status,
    published,
    duration_s: secondsSince(startedAt),
    cost_usd: costOf(ctx.llm),
    summary: outputs.report?.summary ?? { stage: 'normalize', error: 'the run stopped before normalize' },
  });
  console.log(
    `  Stored: ${published ? `edition ${ctx.edition} (${status})` : keepToday ? `no edition (today's ${today.status} one stays)` : 'no edition'}, the run summary${withState ? ' and state' : ' (state not saved: the run failed or was partial)'}.`,
  );
  return { state: withState, edition: published };
}
