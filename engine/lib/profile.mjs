// The reader profile, interests.md (docs/DESIGN.md §5.2): Strong, Some, Avoid and Tone lines.
// The judge picks `matched_interest` from an enum built from these lines, and code clamps
// relevance to that bucket's range, so relevance measures topic fit only.

import fs from 'node:fs';

const RANGES = { strong: [3, 5], some: [2, 4], none: [1, 2], avoid: [1, 1] };

export function parseProfile(md) {
  const line = (label) => (new RegExp(`^${label}\\s*:\\s*(.+)$`, 'im').exec(String(md)) ?? [])[1]?.trim() ?? '';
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
  if (!strong.length) throw new Error('interests.md has no "Strong interest in:" line');
  return {
    strong,
    some,
    avoid,
    tone,
    // the judge's matched_interest enum
    interests: [
      ...strong.map((x) => `strong: ${x}`),
      ...some.map((x) => `some: ${x}`),
      ...avoid.map((x) => `avoid: ${x}`),
      'none',
    ],
  };
}

export function loadProfile(file) {
  return parseProfile(fs.readFileSync(file, 'utf8'));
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
