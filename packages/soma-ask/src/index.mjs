// @soma/ask: the instant-change ask loop for apps.
//
// Lifted 2026-12-15 by Claude (Opus 5.5) for Mike Wolf (SOMA Studios thread "SS: Give apps one front door",
// mail projects-meta#981) from two working copies of the same idea:
//   - code-film's editor (editor/server.mjs, "SAI's editor"): one long-lived `claude -p --input-format stream-json`
//     process per model (a warm session), replaced when its system prompt changes or after N turns, stopped when idle,
//     with a one-shot call as the fallback; Haiku first and Sonnet as the second opinion.
//   - soma-rooms' Change box (server/src/ui-ask.js): the same fast-then-second loop over the Anthropic API, where the
//     app's own validator decides whether an answer may be used.
// The design is "Instant change: the architecture for apps" (https://claude.ai/artifact/Au5qFtBjQbqVCtvhrskbXx):
// a warm session per surface with its recipe as the system prompt; the validator, not the model, owns safety.
//
// Nothing here knows about films, bars or lines. An app gives: a system prompt (its recipe), how to turn a request into
// the user message, and a check that lists what is wrong with an answer. No env reads: paths and models are passed in.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const FAST_MODEL = 'claude-haiku-5-5';
export const SECOND_MODEL = 'claude-sonnet-5-5';
const short = (m) => String(m).replace(/^claude-/, '');

/** The first {...} in a model's text, parsed. Returns null when there is none or it is not JSON. */
export function parseObject(text) {
  const s = String(text ?? '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; }
}

/** A recipe file's text without its YAML front matter. Read on each call, so an edited recipe needs no restart. */
export function readRecipe(file) {
  const t = fs.readFileSync(file, 'utf8');
  return t.startsWith('---') ? t.split('---').slice(2).join('---').trim() : t.trim();
}

/**
 * A router by words: rules are [{ name, test: RegExp | (ask) => boolean }], tried in order; the first that matches wins.
 * Returns the rule's name, or `fallback`. Keeps the model to one recipe, which is what keeps a data edit fast.
 */
export function routeByWords(rules, fallback = null) {
  return (ask) => {
    const s = String(ask ?? '');
    for (const r of rules) if (typeof r.test === 'function' ? r.test(s) : r.test.test(s)) return r.name;
    return fallback;
  };
}

// ---------------------------------------------------------------- the CLI backend (subscription, no API key)

/**
 * Arguments for a fast `claude -p` call that maps words to data: no tools, no MCP, no slash commands, no saved session,
 * and (run from a neutral directory) no settings file, so the user's CLAUDE.md and hooks stay out of it.
 */
export function fastArgs(model, system, effort = 'low') {
  return ['-p', '--model', model, '--tools', '', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence',
    '--setting-sources', 'project', '--effort', effort, '--system-prompt', system];
}

/**
 * One long-lived CLI process for one model and one system prompt. It reads one JSON line per request on stdin and writes
 * a `result` line per answer, so a request pays for the model call only, not for starting the CLI (measured 4.5 to 5.9 s
 * cold against about 2 s warm on 2026-12-13). Requests are answered in order. The session remembers earlier turns, which
 * makes "a bit more" work; replace it when its recipe changes.
 */
export class WarmSession {
  constructor(model, { claude, cwd, effort = 'low', idleMs = 15 * 60000, log = () => {}, spawnFn = spawn } = {}) {
    Object.assign(this, { model, claude, cwd, effort, idleMs, log, spawnFn });
    this.proc = null; this.system = null; this.turns = 0; this.pending = null; this.chain = Promise.resolve(); this.used = 0; this.idle = null;
  }

  alive() { return !!this.proc && this.proc.exitCode === null && this.proc.signalCode === null; }

  /** Start (or restart) with this system prompt. `prewarm`: a first small request, so the prompt is cached before a real one. */
  start(system, prewarm = null) {
    this.stop();
    const p = this.spawnFn(this.claude, [...fastArgs(this.model, system, this.effort), '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
      { cwd: this.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = p; this.system = system; this.turns = 0; this.chain = Promise.resolve(); this.used = Date.now();
    let buf = '', err = '';
    p.stdout.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.type === 'result' && this.proc === p && this.pending) { const pd = this.pending; this.pending = null; pd.resolve(m); }
      }
    });
    p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    p.stdin.on('error', () => { /* the process went away; close reports it */ });
    const gone = (why) => { if (this.proc === p) { this.proc = null; clearInterval(this.idle); if (this.pending) { const pd = this.pending; this.pending = null; pd.reject(new Error(why)); } } };
    p.on('error', (e) => gone(`could not start ${this.claude}: ${e.message}`));
    p.on('close', (code) => gone(`the ${short(this.model)} session stopped (exit ${code})${err.trim() ? ': ' + err.trim().split('\n').slice(-1)[0].slice(0, 200) : ''}`));
    clearInterval(this.idle);
    this.idle = setInterval(() => {
      if (this.alive() && !this.pending && Date.now() - this.used > this.idleMs) { this.log(`warm ${short(this.model)}: idle, stopped`); this.stop(); }
    }, Math.min(30000, Math.max(50, this.idleMs / 2)));
    this.idle.unref?.();
    this.log(`warm ${short(this.model)}: session started (pid ${p.pid})`);
    if (prewarm) this.ask(prewarm, { count: false }).then((r) => this.log(`warm ${short(this.model)}: ready in ${r.ms} ms`), (e) => this.log(`warm ${short(this.model)}: start-up turn failed: ${e.message}`));
  }

  stop() {
    clearInterval(this.idle);
    const p = this.proc; this.proc = null;
    if (this.pending) { const pd = this.pending; this.pending = null; pd.reject(new Error('the session was replaced')); }
    if (p) { try { p.stdin.end(); } catch { /* gone */ } const t = setTimeout(() => { try { p.kill(); } catch { /* gone */ } }, 1500); t.unref?.(); }
  }

  /** One request. Resolves { text, ms }. */
  ask(text, { timeout = 45000, count = true } = {}) {
    const p = this.proc;
    const turn = () => new Promise((resolve, reject) => {
      if (this.proc !== p || !this.alive()) return reject(new Error(`the ${short(this.model)} session is not running`));
      const t0 = Date.now();
      const pd = {
        resolve: (m) => { clearTimeout(timer); if (m.is_error) return reject(new Error(String(m.result || m.subtype).slice(0, 300))); resolve({ text: String(m.result || ''), ms: Date.now() - t0 }); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      };
      const timer = setTimeout(() => { if (this.pending === pd) { this.pending = null; reject(new Error(`the ${short(this.model)} session did not answer in ${timeout / 1000} s`)); if (this.proc === p) this.stop(); } }, timeout);
      this.pending = pd; this.used = Date.now(); if (count) this.turns++;
      p.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
    });
    const r = this.chain.then(turn, turn); this.chain = r.catch(() => {});
    return r;
  }
}

/** Run a one-shot `claude -p --output-format json`. Resolves { text } or throws. */
function oneShot({ claude, cwd, model, system, user, effort, timeout, spawnFn }) {
  return new Promise((resolve, reject) => {
    const p = spawnFn(claude, [...fastArgs(model, system, effort), '--output-format', 'json'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '', settled = false;
    const done = (f) => { if (!settled) { settled = true; clearTimeout(timer); f(); } };
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* gone */ } done(() => reject(new Error(`the model call timed out after ${timeout / 1000} s`))); }, timeout);
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => done(() => reject(new Error(`could not start ${claude}: ${e.message}`))));
    p.on('close', (code) => done(() => {
      let env; try { env = JSON.parse(out); } catch { return reject(new Error(`the model call failed: ${(err || out || `exit ${code}`).trim().split('\n')[0].slice(0, 300)}`)); }
      if (env.is_error) return reject(new Error(`the model call failed: ${String(env.result || env.subtype).slice(0, 300)}`));
      resolve({ text: String(env.result || '') });
    }));
    p.stdin.on('error', () => {});
    p.stdin.end(user);
  });
}

/**
 * The CLI backend: the Claude Code CLI on the subscription. Keeps one warm session per model; a session is replaced when
 * the system prompt changes or after `maxTurns` requests, and stops after `idleMs` without one. When a warm session fails,
 * the request goes to a one-shot call. Needs the CLI signed in where it runs (on the estate: the Mac).
 */
export function createCliBackend({ claude = path.join(os.homedir(), '.local', 'bin', 'claude'), cwd, warm = true, maxTurns = 12, idleMs = 15 * 60000,
  effort = 'low', timeout = 45000, oneShotTimeout = 90000, log = () => {}, spawnFn = spawn } = {}) {
  const dir = cwd || path.join(os.tmpdir(), 'soma-ask');   // a directory with no project files: no project CLAUDE.md is loaded
  fs.mkdirSync(dir, { recursive: true });
  const sessions = new Map();
  const session = (model) => { if (!sessions.has(model)) sessions.set(model, new WarmSession(model, { claude, cwd: dir, effort, idleMs, log, spawnFn })); return sessions.get(model); };
  return {
    name: 'cli',
    sessions,
    /** Start a model's session now, so the first real request finds it warm. */
    warmUp(model, system, prewarm = null) { const s = session(model); if (!s.alive() || s.system !== system) s.start(system, prewarm); return s; },
    async ask({ model, system, user }) {
      const t0 = Date.now();
      if (warm) {
        const s = session(model);
        let how = 'warm session';
        if (!s.alive() || s.system !== system || s.turns >= maxTurns) { s.start(system); how = 'new session'; }
        try { const r = await s.ask(user, { timeout }); return { text: r.text, ms: Date.now() - t0, how }; } catch (e) { log(`warm ${short(model)} failed (${e.message}); one-shot call instead`); }
      }
      const r = await oneShot({ claude, cwd: dir, model, system, user, effort, timeout: oneShotTimeout, spawnFn });
      return { text: r.text, ms: Date.now() - t0, how: 'cold start' };
    },
    stop() { for (const s of sessions.values()) s.stop(); },
  };
}

// ---------------------------------------------------------------- the API backend (a server with a key, such as the VPS)

/** The API backend: an Anthropic client (or a stand-in with messages.create). Each call is already "warm". */
export function createApiBackend({ client, effort = 'low', maxTokens = 2000 } = {}) {
  if (!client || !client.messages || typeof client.messages.create !== 'function') throw new Error('createApiBackend needs an Anthropic client');
  return {
    name: 'api',
    async ask({ model, system, user }) {
      const t0 = Date.now();
      const res = await client.messages.create({ model, max_tokens: maxTokens, output_config: { effort }, system, messages: [{ role: 'user', content: user }] });
      const text = (res.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
      return { text, ms: Date.now() - t0, how: 'api', model: res.model || model };
    },
    stop() {},
  };
}

// ---------------------------------------------------------------- the loop: fast model, then a second opinion

/**
 * createAskLoop({ backend, system, user, check, fast, second, onStep })
 *   system  the recipe, a string or a function (input) => string (read per request, so a recipe edit needs no restart)
 *   user    (input) => the user message; default String(input)
 *   check   (answer, input) => a list of problems; empty means the answer may be used. `sure: false` always counts as one.
 *   onStep  ({ stage, model, ms, how, problems }) for the page's "asking haiku... answered in 1.8 s" line
 *   keepLast (answer, problems, input) => true to use the LAST model's answer even with problems (an app whose
 *          validator repairs answers, such as SOMA Rooms' bar layout, which drops unknown controls). Default: never.
 * ask(input, { only }) resolves { answer, model, ms, how, tried, problems } or throws an Error with .code ('no_answer') and .tried.
 * The second model is asked only when the first answer is not JSON, fails the check, or says it is not sure.
 * `only` asks one model with no second opinion (for timing runs).
 */
export function createAskLoop({ backend, system, user = (x) => String(x), check = () => [], fast = FAST_MODEL, second = SECOND_MODEL, onStep = () => {}, keepLast = () => false }) {
  if (!backend || typeof backend.ask !== 'function') throw new Error('createAskLoop needs a backend');
  const sys = typeof system === 'function' ? system : () => system;
  async function one(model, input) {
    let r;
    const t0 = Date.now();
    try { r = await backend.ask({ model, system: sys(input), user: user(input) }); } catch (e) { return { model, ms: Date.now() - t0, how: backend.name, problems: [e.message] }; }
    const answer = parseObject(r.text);
    const problems = answer == null ? [`the answer was not JSON: ${String(r.text).trim().slice(0, 120)}`] : [...(answer.sure === false ? ['it said it is not sure'] : []), ...(check(answer, input) || [])];
    return { answer, model: r.model || model, ms: r.ms, how: r.how, problems };
  }
  return {
    async ask(input, { only = null } = {}) {
      const tried = [];
      const models = only ? [only] : (second && second !== fast ? [fast, second] : [fast]);
      for (const model of models) {
        onStep({ stage: 'asking', model });
        const a = await one(model, input);
        tried.push({ model: a.model, ms: a.ms, how: a.how, problems: a.problems });
        onStep({ stage: 'answered', model: a.model, ms: a.ms, how: a.how, problems: a.problems });
        const last = model === models[models.length - 1];
        if (!a.problems.length || (last && a.answer != null && keepLast(a.answer, a.problems, input))) {
          return { answer: a.answer, model: a.model, ms: tried.reduce((t, x) => t + x.ms, 0), how: a.how, tried, problems: a.problems };
        }
      }
      const last = tried[tried.length - 1];
      throw Object.assign(new Error(`no usable answer: ${last.problems.join('; ')}`), { code: 'no_answer', tried });
    },
  };
}
