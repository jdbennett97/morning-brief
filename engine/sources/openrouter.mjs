// OpenRouter model catalog, diffed against yesterday (docs/DESIGN.md §4 stream 6, official).
// The only source that reliably catches closed models within hours. `created` is OpenRouter's
// own listing time, not the release date (Command A+, a May model, was listed in September), so it's
// kept as extra.listed_at and used only for the bootstrap cut. Ids with ':' (batch/free
// variants) are not separate models: they count under their base id, so a model listed only
// as ':free' is still caught. Ids starting with '~' are aliases and are dropped.

const MAX_NEW = 40; // more than this at once looks like a catalog rebuild, not releases

function vendorOf(prefix, vendors) {
  for (const [key, v] of Object.entries(vendors)) if (v.openrouter.includes(prefix)) return key;
  return prefix; // an unlisted vendor keeps its OpenRouter prefix
}

export default {
  name: 'openrouter',
  async fetch(ctx) {
    const res = await ctx.http.get('https://openrouter.ai/api/v1/models', { label: 'openrouter_models', as: 'json' });
    const all = res.ok ? (res.json.data ?? []) : [];
    const byBase = new Map();
    for (const m of all) {
      if (!m.id || m.id.startsWith('~')) continue;
      const id = m.id.split(':')[0];
      if (!byBase.has(id) || !m.id.includes(':')) byBase.set(id, { ...m, id }); // the plain listing wins
    }
    const models = [...byBase.values()];
    const seen = ctx.seen('openrouter');
    const recentCut = ctx.now.getTime() / 1000 - ctx.bootstrapHours * 3600;
    let fresh = models.filter((m) => !seen.has(m.id));
    const notes = [];
    if (seen.bootstrap) {
      notes.push(
        `bootstrap: ${models.length} models recorded as seen; only those listed in the last ${ctx.bootstrapHours} h are emitted`,
      );
      fresh = fresh.filter((m) => m.created >= recentCut && m.created <= ctx.now.getTime() / 1000);
    } else if (fresh.length > MAX_NEW) {
      ctx.notice(
        'warn',
        'catalog_churn',
        `OpenRouter: ${fresh.length} new models at once (likely a catalog change); only those listed in the last ${ctx.bootstrapHours} h are emitted`,
      );
      fresh = fresh.filter((m) => m.created >= recentCut && m.created <= ctx.now.getTime() / 1000);
    }
    for (const m of models) seen.add(m.id);

    const items = fresh.map((m) => {
      const prefix = m.id.split('/')[0];
      return {
        id: `or:${m.id}`,
        official_kind: 'model_catalog',
        vendor: vendorOf(prefix, ctx.vendors),
        title: m.name ?? m.id,
        url: `https://openrouter.ai/${m.id}`,
        snippet: m.description ?? null,
        aliases: m.hugging_face_id ? [`https://huggingface.co/${m.hugging_face_id}`] : [],
        model_ids: [m.id, m.canonical_slug].filter(Boolean),
        extra: {
          listed_at: m.created ? new Date(m.created * 1000).toISOString() : null,
          canonical_slug: m.canonical_slug ?? null,
          hugging_face_id: m.hugging_face_id || null,
          context_length: m.context_length ?? null,
          pricing: m.pricing ? { prompt: m.pricing.prompt, completion: m.pricing.completion } : null,
          vendor_prefix: prefix,
        },
      };
    });
    const newest = all.reduce((max, m) => Math.max(max, m.created ?? 0), 0);
    // Every listed model with its listing time and vendor: tells a new release from coverage of an old one (§3.6).
    const listed = Object.fromEntries(
      models.map((m) => [
        m.id,
        {
          at: m.created ? new Date(m.created * 1000).toISOString() : null,
          vendor: vendorOf(m.id.split('/')[0], ctx.vendors),
        },
      ]),
    );
    return {
      items,
      parsed: all.length,
      newest_entry_at: newest ? new Date(newest * 1000).toISOString() : null,
      notes,
      models: listed,
    };
  },
};
