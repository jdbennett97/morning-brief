// Prompt files in engine/prompts/: <name>.md (text with {{placeholders}}) and <name>.schema.json.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = fileURLToPath(new URL('../prompts/', import.meta.url));

export const promptText = (name) => fs.readFileSync(path.join(DIR, `${name}.md`), 'utf8').trim();
export const promptSchema = (name) => JSON.parse(fs.readFileSync(path.join(DIR, `${name}.schema.json`), 'utf8'));

/** Replace {{key}} placeholders; unknown keys are left as they are. */
export function fill(template, vars) {
  return template.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

export const shortHash = (...parts) =>
  createHash('sha1').update(parts.map(String).join('\u0000')).digest('hex').slice(0, 8);

/** The importance anchors (§5.4) as prompt lines: "5: a · b · c". */
export function anchorsText() {
  const a = JSON.parse(fs.readFileSync(path.join(DIR, 'anchors.json'), 'utf8'));
  return ['5', '4', '3', '2', '1'].map((k) => `${k}: ${a[k].join(' · ')}`).join('\n');
}
