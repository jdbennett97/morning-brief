// The daily trigger (docs/DESIGN.md §7.2): at 13:05 UTC Netlify starts the brief's GitHub Actions
// workflow (digest.yml) through workflow_dispatch, which starts within seconds; GitHub's own cron
// starts hours late, so the workflow keeps it only as a backup. Needs GH_REPO (owner/name) and
// GH_TOKEN (a fine-grained token for that repo with Actions: read and write). The engine skips a
// day already published, so a second start is harmless.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function dispatch({ repo, token, fetch = globalThis.fetch, retryMs = 3000 }) {
  const workflow = `https://api.github.com/repos/${repo}/actions/workflows/digest.yml`;
  const gh = (method, url, body) =>
    fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'morning-brief-trigger',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });

  // GitHub switches a public repo's workflows off after 60 days without commits, and this one
  // commits nothing; switch it back on (never one you turned off yourself).
  const info = await gh('GET', workflow).catch(() => null);
  const state = info?.ok ? (await info.json()).state : null;
  const enabled = state === 'disabled_inactivity' && (await gh('PUT', `${workflow}/enable`)).status === 204;

  for (let attempt = 1; ; attempt++) {
    const res = await gh('POST', `${workflow}/dispatches`, { ref: 'main', inputs: { trigger: 'netlify' } });
    if (res.status === 204) return { ok: true, status: 204, enabled };
    const error = `GitHub answered ${res.status}: ${(await res.text()).slice(0, 200)}`;
    if (res.status < 500 || attempt === 2) return { ok: false, status: res.status, error };
    await sleep(retryMs);
  }
}

export default async () => {
  const { GH_REPO: repo, GH_TOKEN: token } = process.env;
  if (!repo || !token) return console.error('trigger-digest: set GH_REPO and GH_TOKEN');
  const r = await dispatch({ repo, token }).catch((e) => ({ ok: false, error: e.message }));
  if (r.ok) console.log(`trigger-digest: started digest.yml on ${repo}${r.enabled ? ' (re-enabled it first)' : ''}`);
  else console.error(`trigger-digest: ${r.error}`);
};

export const config = { schedule: '5 13 * * *' };
