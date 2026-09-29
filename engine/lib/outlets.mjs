// Which outlet a news story links to (config OUTLETS): the one you can read best.

import { OUTLETS } from '../config.mjs';

const listed = (list, host) => list.some((d) => host === d || host.endsWith(`.${d}`));

/** A host's tier: 'yours' | 'known' | 'other' | 'paywall'. */
export function outletTier(host) {
  if (!host) return 'other';
  if (listed(OUTLETS.yours, host)) return 'yours';
  if (listed(OUTLETS.paywall, host)) return 'paywall';
  if (listed(OUTLETS.known, host)) return 'known';
  return 'other';
}

/** Lower is better. */
export const TIER_RANK = { yours: 0, known: 1, other: 2, paywall: 3 };

/** Whether you can open a link, for the labeling page and the brief: 'yours' | 'paywall' | null (an open site). */
export const accessOf = (host) => ({ yours: 'yours', paywall: 'paywall' })[outletTier(host)] ?? null;
