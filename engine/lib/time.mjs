// Dates: edition date in Pacific time, the fetch window, weekends (docs/DESIGN.md §3.1, §7.2).

import { TZ, WINDOW } from '../config.mjs';

function parts(date, tz) {
  return Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short',
  }).formatToParts(date).map((p) => [p.type, p.value]));
}

/** YYYY-MM-DD in the edition time zone. */
export function editionDate(now, tz = TZ) {
  const p = parts(now, tz);
  return `${p.year}-${p.month}-${p.day}`;
}

export function isWeekend(now, tz = TZ) {
  return ['Sat', 'Sun'].includes(parts(now, tz).weekday);
}

/** YYYY-MM-DD in UTC, `daysAgo` days before `now`. */
export function utcDate(now, daysAgo = 0) {
  return new Date(now.getTime() - daysAgo * 864e5).toISOString().slice(0, 10);
}

/** Window start: now - max(minHours, hours since last published edition + catchUpHours), capped at maxHours. */
export function windowStart(now, lastPublishedAt = null, w = WINDOW) {
  const hoursSinceLast = lastPublishedAt ? (now - new Date(lastPublishedAt)) / 3600e3 + w.catchUpHours : 0;
  const hours = Math.min(w.maxHours, Math.max(w.minHours, hoursSinceLast));
  return new Date(now.getTime() - hours * 3600e3);
}

/** Parse RSS/Atom/ISO/unix dates; null when missing or invalid. */
export function parseDate(v) {
  if (v == null || v === '') return null;
  const d = typeof v === 'number' ? new Date(v < 1e12 ? v * 1000 : v) : new Date(String(v).trim());
  return Number.isNaN(d.getTime()) ? null : d;
}
