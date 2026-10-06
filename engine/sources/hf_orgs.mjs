// Newest model repos from lab orgs on Hugging Face, diffed against a seen-set (docs/DESIGN.md
// §4 stream 7, official). The full list (limit 100) is diffed rather than trusting createdAt:
// labs create repos privately weeks ahead and flip them public on release day (Kimi-K3's
// createdAt was a month early). Re-packagings (GGUF, MLX, quantized, abliterated) are dropped.
// Each new repo's README is fetched (optional) for a cleaned snippet.

import { stripHtml, truncate } from '../lib/text.mjs';

const MAX_NEW_PER_ORG = 30; // a burst (Qwen created 14 repos in 15 s once) is one release family

export function orgsOf(vendors) {
  return Object.entries(vendors).flatMap(([vendor, v]) => v.hf.map((org) => ({ org, vendor })));
}

/**
 * A model card as a short plain-text snippet: YAML front matter, HTML, images, badges and
 * note/tip boxes removed; the intro prose plus the first markdown table (usually benchmarks).
 */
export function cleanReadme(md) {
  const text = String(md ?? '')
    .replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/, '') // YAML front matter
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][^\n]*\n(>[^\n]*\n?)*/gim, '') // admonition boxes
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '') // images and badges
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'); // links -> their text
  const lines = text.split(/\r?\n/);
  const tableStart = lines.findIndex((l) => /^\s*\|.*\|\s*$/.test(l));
  const table = [];
  if (tableStart >= 0)
    for (let i = tableStart; i < lines.length && /^\s*\|/.test(lines[i]); i++) table.push(lines[i].trim());
  const prose = lines
    .filter((l, i) => !(tableStart >= 0 && i >= tableStart && i < tableStart + table.length) && !/^\s*\|/.test(l))
    .map((l) =>
      l
        .replace(/^#+\s*/, '')
        .replace(/[*_`]/g, '')
        .trim(),
    )
    .filter(Boolean)
    .join(' ');
  const intro = truncate(stripHtml(prose), 1200) ?? '';
  const bench = table
    .filter((l) => !/^\|[\s:|-]+\|$/.test(l))
    .slice(0, 12)
    .join(' / ');
  return truncate([intro, bench && `Table: ${bench}`].filter(Boolean).join(' '), 2000) || null;
}

const labelSafe = (s) => s.replace(/[^A-Za-z0-9._-]/g, '_');
const WEIGHT_TAGS = new Set(['safetensors', 'gguf', 'pytorch', 'onnx', 'diffusers', 'transformers', 'mlx']);

/**
 * What the HF list says about one repo: whether it holds weights (a task or library tag, or a
 * weight format), and the other org's model it was fine-tuned, quantized, merged or adapted
 * from (a derivative, not a release). A docs repo has neither.
 */
export function repoFacts(m) {
  const tags = m.tags ?? [];
  const org = m.id.split('/')[0].toLowerCase();
  const base = tags
    .map((t) => /^base_model:(finetune|quantized|adapter|merge):(.+)$/.exec(t))
    .find((x) => x && x[2].split('/')[0].toLowerCase() !== org);
  return {
    has_weights: Boolean(m.pipeline_tag || m.library_name || tags.some((t) => WEIGHT_TAGS.has(t))),
    derived_from: base ? `${base[1]} of ${base[2]}` : null,
  };
}

export default {
  name: 'hf_orgs',
  async fetch(ctx) {
    const orgs = orgsOf(ctx.vendors);
    const lists = await Promise.all(
      orgs.map(({ org }) =>
        ctx.http.get(
          `https://huggingface.co/api/models?author=${org}&sort=createdAt&direction=-1&limit=${ctx.conf.limit}`,
          { label: `hf_org_${org}`, as: 'json' },
        ),
      ),
    );
    const recentCut = ctx.now.getTime() - ctx.bootstrapHours * 3600e3;
    const notes = [];
    const fresh = [];
    let parsed = 0;
    let newest = null;
    let bootstrapped = 0;
    const listed = {}; // repo -> { at: createdAt, vendor } (createdAt can precede going public)
    orgs.forEach(({ org, vendor }, i) => {
      const res = lists[i];
      if (!res.ok || !Array.isArray(res.json)) return;
      parsed += res.json.length;
      const repos = res.json.filter((m) => m.id && !m.private && !ctx.repackRe.test(m.id));
      for (const m of repos) if (m.createdAt && (!newest || m.createdAt > newest)) newest = m.createdAt;
      for (const m of repos) listed[m.id] = { at: m.createdAt ?? null, vendor };
      const seen = ctx.seen(`hf_org:${org}`);
      let add = repos.filter((m) => !seen.has(m.id));
      if (seen.bootstrap) {
        bootstrapped++;
        add = add.filter((m) => new Date(m.createdAt).getTime() >= recentCut && new Date(m.createdAt) <= ctx.now);
      } else if (res.json.length >= ctx.conf.limit) {
        // A full list shifts when a listed repo is deleted or made private, pulling in older repos
        // at its tail. An unseen repo older than every seen one in the list is such a slide-in.
        // (A repo made public today sits inside the list's range, so it's still caught.)
        const oldestSeen = repos
          .filter((m) => seen.has(m.id) && m.createdAt)
          .map((m) => m.createdAt)
          .sort()[0];
        if (oldestSeen) add = add.filter((m) => !(m.createdAt < oldestSeen));
      }
      for (const m of res.json) if (m.id) seen.add(m.id); // repacks too, so they never resurface
      if (add.length > MAX_NEW_PER_ORG) {
        notes.push(`${org}: ${add.length} new repos; emitting the ${MAX_NEW_PER_ORG} newest`);
        add = add.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, MAX_NEW_PER_ORG);
      }
      fresh.push(...add.map((m) => ({ m, org, vendor })));
    });
    if (bootstrapped)
      notes.push(
        `bootstrap for ${bootstrapped} orgs: only repos created in the last ${ctx.bootstrapHours} h are emitted`,
      );

    const readmes = await Promise.all(
      fresh.map(({ m }) =>
        ctx.http.get(`https://huggingface.co/${m.id}/raw/main/README.md`, {
          label: `hf_readme_${labelSafe(m.id)}`,
          optional: true,
        }),
      ),
    );
    const items = fresh.map(({ m, org, vendor }, i) => {
      const facts = repoFacts(m);
      // The list's facts lead the snippet, so the judge sees a docs repo or a fine-tune for what it is.
      const lead = [
        m.pipeline_tag ?? 'no task tag',
        m.library_name ?? (facts.has_weights ? null : 'no weights files'),
        `${m.downloads ?? 0} downloads`,
        facts.derived_from,
      ]
        .filter(Boolean)
        .join(' · ');
      const readme = readmes[i].ok ? cleanReadme(readmes[i].body) : null;
      return {
        id: `hf:${m.id}`,
        official_kind: 'weights',
        vendor,
        title: m.id,
        url: `https://huggingface.co/${m.id}`,
        snippet: `[${lead}]${readme ? ` ${readme}` : ''}`,
        model_ids: [m.id],
        engagement: { likes: m.likes ?? 0, downloads: m.downloads ?? 0 },
        extra: {
          org,
          created_at: m.createdAt ?? null,
          pipeline_tag: m.pipeline_tag ?? null,
          library_name: m.library_name ?? null,
          tags: (m.tags ?? []).slice(0, 30),
          ...facts,
        },
      };
    });
    return { items, parsed, newest_entry_at: newest, notes, models: listed };
  },
};
