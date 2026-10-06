// The reader profile, interests.md (docs/DESIGN.md §5.2): Strong, Some, Avoid and Tone lines.
// The judge picks `matched_interest` from an enum built from these lines, and code clamps
// relevance to that bucket's range, so relevance measures topic fit only. A Subscriptions line
// lists the outlets you can read (config OUTLETS.yours); the judge never sees it.

import fs from 'node:fs';
import { PROFILE_EXAMPLE, PROFILE_PATH } from '../config.mjs';

const RANGES = { strong: [3, 5], some: [2, 4], none: [1, 2], avoid: [1, 1] };

export function parseProfile(md) {
  const line = (label) => (new RegExp(`^${label}[ \\t]*:[ \\t]*(.+)$`, 'im').exec(String(md)) ?? [])[1]?.trim() ?? '';
  const list = (s) =>
    s
      .replace(/\.\s*$/, '')
      .split(/\s*,\s*/)
      .map((x) => x.trim())
      .filter(Boolean);
  const strong = list(line('Strong interest in'));
  const some = list(line('Some interest in'));
  const avoid = list(line('Avoid'));
  const tone = line('Tone').replace(/\.\s*$/, '');
  const subscriptions = list(line('Subscriptions')).map((d) => d.toLowerCase().replace(/^www\./, ''));
  if (!strong.length) throw new Error('interests.md has no "Strong interest in:" line');
  return {
    strong,
    some,
    avoid,
    tone,
    subscriptions,
    // the judge's matched_interest enum
    interests: [
      ...strong.map((x) => `strong: ${x}`),
      ...some.map((x) => `some: ${x}`),
      ...avoid.map((x) => `avoid: ${x}`),
      'none',
    ],
  };
}

/** interests.md's text, or the shipped example's (with a warning) when there is no interests.md. */
export function readProfileFile(file = PROFILE_PATH) {
  if (file === PROFILE_PATH && !fs.existsSync(file)) {
    console.warn(`  No ${PROFILE_PATH}: using ${PROFILE_EXAMPLE} (copy it to ${PROFILE_PATH} to make the brief yours)`);
    return fs.readFileSync(PROFILE_EXAMPLE, 'utf8');
  }
  return fs.readFileSync(file, 'utf8');
}

export function loadProfile(file = PROFILE_PATH) {
  return parseProfile(readProfileFile(file));
}

/** The profile as the judge sees it. */
export function profileText(p) {
  return [
    `Strong interest in: ${p.strong.join(', ')}.`,
    p.some.length ? `Some interest in: ${p.some.join(', ')}.` : null,
    p.avoid.length ? `Avoid: ${p.avoid.join(', ')}.` : null,
    p.tone ? `Tone: ${p.tone}.` : null,
  ]
    .filter(Boolean)
    .join('\n');
}

/** Clamp a relevance score to the range allowed for the matched interest's bucket. */
export function clampRelevance(r, matched) {
  const bucket = String(matched ?? 'none')
    .split(':')[0]
    .trim();
  const [lo, hi] = RANGES[bucket] ?? RANGES.none;
  return Math.min(hi, Math.max(lo, r));
}
