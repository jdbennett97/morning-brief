// Stage 9: story memory write-back (docs/DESIGN.md §3.9). Stories shown as cards or in the
// headline list are remembered (60 days) so later runs suppress rehashes and judge follow-ups: a
// list story has a summary, so it has been seen (in the M0d week, 12 of 14 repeats were list stories
// coming back as cards or after the listing expired). List stories are also "listed", which
// keeps them out of the list for 3 days whatever the judge says. "Didn't make the cut" headlines
// are remembered too (tier 'below_cut', the headline as the facts), or they
// can come back as cards the next day. This changes ctx.state only; run.mjs saves state only for a run that didn't fail,
// so a failed run can't swallow a model release.

import { MEMORY } from '../config.mjs';
import { rememberShown } from '../lib/memory.mjs';
import { belowCut } from './select.mjs';

const DAY_MS = 864e5;

export default {
  name: 'remember',
  async run(ctx, { assemble, judge, select, cards }) {
    const stories = new Map(assemble.stories.map((s) => [s.story_id, s]));
    const cut = (select && judge ? belowCut(select, judge.judged) : []).map((id) => {
      const { headline } = stories.get(id);
      return { story_id: id, headline, tier: 'below_cut', summary: headline };
    });
    const shown = [...(cards?.cards ?? []), ...(cards?.list ?? []).map((x) => ({ ...x, tier: 'list' })), ...cut].map(
      (c) => {
        const s = stories.get(c.story_id);
        return {
          story_id: c.story_id,
          headline: c.headline,
          vendor: s.vendor,
          keys: s.keys,
          member_urls: s.member_urls,
          artifacts: s.official.artifacts.map((a) => ({ kind: a.kind, ref: a.ref })),
          tier: c.tier,
          facts: c.summary,
        };
      },
    );
    ctx.state.stories = rememberShown(ctx.state.stories, shown, ctx.edition);

    const until = new Date(new Date(`${ctx.edition}T00:00:00Z`).getTime() + MEMORY.listedDays * DAY_MS)
      .toISOString()
      .slice(0, 10);
    const listed = Object.fromEntries(Object.entries(ctx.state.listed ?? {}).filter(([, r]) => r.until >= ctx.edition));
    for (const id of (cards?.list ?? []).map((x) => x.story_id)) {
      // what the list showed: not stories the cards stage dropped
      const s = stories.get(id);
      if (s && !listed[id])
        listed[id] = {
          headline: s.headline,
          keys: s.keys.filter((k) => /^(url|arxiv|hf):/.test(k)),
          listed_on: ctx.edition,
          until,
        };
    }
    ctx.state.listed = listed;
    return {
      remembered: shown.map((s) => s.story_id),
      memory_size: Object.keys(ctx.state.stories).length,
      listed: Object.keys(listed).length,
    };
  },
};
