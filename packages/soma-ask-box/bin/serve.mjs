#!/usr/bin/env node
// soma-ask-box service: the ask box's API and its script, on one port (the VPS puts it behind /ask-box/).
//
// Env (all optional except a model key for the AI half):
//   PORT                 default 8797
//   ANTHROPIC_API_KEY    or ANTHROPIC_ENV_FILE=<path of a .env that holds it> (read in place at start, like sala-api)
//   ASK_MODEL            default claude-haiku-5-5
//   GITHUB_TOKEN_FILE    a file holding a token that can create issues on eldrgeek/projects-meta;
//                        without it every team ask is spooled for the drainer (nothing is lost)
//   ASK_STATE_DIR        default ~/.local/state/soma-ask-box (spool.jsonl, counts.json, log.jsonl)
//   HANDLES              path of projects-meta _estate/projects/handles.json (to map @CE -> eric-revenue)
//   FAQ_DIR              folder holding <slug>/faq.json (a projects-meta _estate/projects checkout)
//   ASK_CAP_ARTIFACT_DAY, ASK_CAP_VISITOR_HOUR, ASK_CAP_GLOBAL_DAY   spend caps (defaults 60, 20, 1500)
//   ASK_CAP_TOTAL        lifetime AI answers before the AI stops for good (0 = none); counts survive restarts
//   ASK_ORIGINS          comma-separated origins allowed to call it; default any (the caps are the guard)
//
// Written 2026-12-17 by Claude (Opus 5.5) for Mike Wolf, SOMA Studios thread "SS: Add ask box to artifact pages".
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  feedbackPage, createAskBoxHandler, createAnthropicAsker, createGithubFiler, createSpoolFiler, chainFilers,
  createFileCounter, toNodeHandler, DEFAULT_CAPS, DEFAULT_MODEL,
} from '../src/server.mjs';

const env = process.env;
const here = path.dirname(fileURLToPath(import.meta.url));
const state = env.ASK_STATE_DIR || path.join(os.homedir(), '.local/state/soma-ask-box');
fs.mkdirSync(state, { recursive: true });

function keyFromEnvFile(file, name) {
  try {
    const m = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*["']?([^"'\\n]+)`, 'm').exec(fs.readFileSync(file, 'utf8'));
    return m ? m[1].trim() : '';
  } catch { return ''; }
}
const apiKey = env.ANTHROPIC_API_KEY || (env.ANTHROPIC_ENV_FILE ? keyFromEnvFile(env.ANTHROPIC_ENV_FILE, 'ANTHROPIC_API_KEY') : '');
let ghToken = '';
try { ghToken = env.GITHUB_TOKEN_FILE ? fs.readFileSync(env.GITHUB_TOKEN_FILE, 'utf8').trim() : ''; } catch {}

let handles = {};
try { handles = env.HANDLES ? JSON.parse(fs.readFileSync(env.HANDLES, 'utf8')) : {}; } catch (e) { console.error('handles:', e.message); }

const origins = (env.ASK_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
const logFile = path.join(state, 'log.jsonl');

const handle = createAskBoxHandler({
  ask: apiKey ? createAnthropicAsker({ apiKey, model: env.ASK_MODEL || DEFAULT_MODEL }) : null,
  file: chainFilers(ghToken ? createGithubFiler({ token: ghToken }) : null, createSpoolFiler({ file: path.join(state, 'spool.jsonl') })),
  counter: createFileCounter(path.join(state, 'counts.json')),
  handles,
  caps: {
    perArtifactDay: +env.ASK_CAP_ARTIFACT_DAY || DEFAULT_CAPS.perArtifactDay,
    perVisitorHour: +env.ASK_CAP_VISITOR_HOUR || DEFAULT_CAPS.perVisitorHour,
    globalDay: +env.ASK_CAP_GLOBAL_DAY || DEFAULT_CAPS.globalDay,
    total: +env.ASK_CAP_TOTAL || 0,
  },
  faq: async (slug) => {
    if (!env.FAQ_DIR || !/^[a-z0-9-]+$/.test(slug)) return [];
    try { return JSON.parse(fs.readFileSync(path.join(env.FAQ_DIR, slug, 'faq.json'), 'utf8')); } catch { return []; }
  },
  allowOrigin: origins.length ? (o) => (origins.includes(o) ? o : origins[0]) : (o) => o || '*',
  log: (row) => fs.appendFile(logFile, JSON.stringify(row) + '\n', () => {}),
});

const api = toNodeHandler(handle);
const widget = path.join(here, '../src/soma-ask-box.js');

http.createServer((req, res) => {
  if (req.method === 'GET' && /\/soma-ask-box\.js$/.test(req.url.split('?')[0])) {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*' });
    return fs.createReadStream(widget).pipe(res);
  }
  const u = new URL(req.url, 'http://x');
  if (req.method === 'GET' && /\/feedback\/?$/.test(u.pathname)) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
    return res.end(feedbackPage(Object.fromEntries(u.searchParams)));
  }
  return api(req, res);
}).listen(+env.PORT || 8797, '127.0.0.1', () => {
  console.log(`soma-ask-box on 127.0.0.1:${+env.PORT || 8797} · model ${apiKey ? 'on' : 'OFF (no key)'} · queue ${ghToken ? 'GitHub + spool' : 'spool only'} · state ${state}`);
});
