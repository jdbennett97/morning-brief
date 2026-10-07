#!/usr/bin/env node
// Preview the phone page locally (docs/DESIGN.md §7.6): serves site/ and runs the Netlify
// functions in netlify/functions/ at their configured paths, so the page talks to the same code it
// does on Netlify. Needs SHARED_SECRET in .env (the access key the page asks for).
//
//   node server.mjs                   the store by its keys: Supabase when they are set, else out/store/
//   node server.mjs --store files     out/store/: preview without touching the real database
//   PORT=8001 node server.mjs         another port (default 8000)

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SITE = path.join(ROOT, 'site');
const FUNCTIONS = path.join(ROOT, 'netlify', 'functions');
// The page's Content-Security-Policy from netlify.toml, so the preview breaks where Netlify would.
const CSP = /Content-Security-Policy = "([^"]+)"/.exec(fs.readFileSync(path.join(ROOT, 'netlify.toml'), 'utf8'))?.[1];
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const { values: opt } = parseArgs({ options: { store: { type: 'string' } } });
if (fs.existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));
const keys = Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SECRET_KEY);
process.env.BRIEF_STORE = opt.store ?? (keys ? 'supabase' : 'files'); // read by netlify/lib/gate.mjs

// Every function with a path (scheduled ones have none), by that path.
const routes = new Map();
for (const file of fs.readdirSync(FUNCTIONS).filter((f) => f.endsWith('.mjs'))) {
  const mod = await import(pathToFileURL(path.join(FUNCTIONS, file)).href);
  if (mod.config?.path) routes.set(mod.config.path, mod.default);
}

async function callFunction(handler, req, url) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks);
  const res = await handler(new Request(url, { method: req.method, headers: req.headers, body }));
  return { status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) };
}

function staticFile(pathname) {
  const file = path.resolve(SITE, `.${pathname === '/' ? '/index.html' : decodeURIComponent(pathname)}`);
  if (!file.startsWith(SITE + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return null;
  return {
    status: 200,
    headers: {
      'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
      ...(CSP && { 'content-security-policy': CSP }),
    },
    body: fs.readFileSync(file),
  };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const handler = routes.get(url.pathname);
    const out = handler
      ? await callFunction(handler, req, url)
      : req.method === 'GET'
        ? (staticFile(url.pathname) ?? { status: 404, headers: {}, body: 'Not found' })
        : { status: 405, headers: {}, body: 'Method not allowed' };
    res.writeHead(out.status, out.headers);
    res.end(out.body);
  } catch (e) {
    console.error(e);
    res.writeHead(500);
    res.end('Server error');
  }
});

const port = Number(process.env.PORT ?? 8000);
server.listen(port, '127.0.0.1', () => {
  console.log(
    `\n  http://localhost:${port}  (store: ${process.env.BRIEF_STORE}; functions: ${[...routes.keys()].join(', ')})\n`,
  );
  if (!process.env.SHARED_SECRET) console.log('  SHARED_SECRET is not set in .env, so every API call answers 401.\n');
});
