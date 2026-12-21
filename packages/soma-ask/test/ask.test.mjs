import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAskLoop, createCliBackend, createApiBackend, parseObject, readRecipe, routeByWords, FAST_MODEL, SECOND_MODEL } from '../src/index.mjs';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-claude.mjs');
const cli = (o = {}) => createCliBackend({ claude: FAKE, cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'soma-ask-test-')), ...o });

test('parseObject takes the first {...} and refuses prose', () => {
  assert.deepEqual(parseObject('Sure! {"a":1} done'), { a: 1 });
  assert.equal(parseObject('no json here'), null);
  assert.equal(parseObject('{broken'), null);
});

test('readRecipe drops front matter', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'soma-ask-r-')), 'r.md');
  fs.writeFileSync(f, '---\nname: x\n---\n\n# Recipe\nAnswer JSON.\n');
  assert.equal(readRecipe(f), '# Recipe\nAnswer JSON.');
});

test('routeByWords picks the first matching rule, else the fallback', () => {
  const route = routeByWords([{ name: 'lines', test: /\b(say|says|words?)\b/i }, { name: 'bar', test: (s) => s.includes('menu') }], 'bar');
  assert.equal(route('Guide should say hello'), 'lines');
  assert.equal(route('put Record in a menu'), 'bar');
  assert.equal(route('something else'), 'bar');
});

test('warm session: the second request goes to the same process', async () => {
  const b = cli();
  try {
    const loop = createAskLoop({ backend: b, system: 'RECIPE' });
    const a = await loop.ask('one'), c = await loop.ask('two');
    assert.equal(a.model, FAST_MODEL);
    assert.equal(a.how, 'new session');
    assert.equal(c.how, 'warm session');
    assert.equal(a.answer.pid, c.answer.pid);
    assert.equal(c.answer.turn, 2);
    assert.equal(c.answer.system, 'RECIPE');
  } finally { b.stop(); }
});

test('warm session is replaced when the recipe changes and after maxTurns', async () => {
  const b = cli({ maxTurns: 2 });
  let recipe = 'R1';
  try {
    const loop = createAskLoop({ backend: b, system: () => recipe });
    const a = await loop.ask('one');
    recipe = 'R2';
    const c = await loop.ask('two');
    assert.notEqual(a.answer.pid, c.answer.pid);
    assert.equal(c.answer.system, 'R2');
    await loop.ask('three');
    const e = await loop.ask('four');   // turns hit 2: a new session
    assert.notEqual(e.answer.pid, c.answer.pid);
  } finally { b.stop(); }
});

test('a warm session that dies falls back to a one-shot call', async () => {
  const b = cli();
  try {
    const loop = createAskLoop({ backend: b, system: 'S' });
    const r = await loop.ask('please DIE');
    assert.equal(r.how, 'cold start');
    assert.equal(r.answer.echo, 'please died');
  } finally { b.stop(); }
});

test('not JSON from the fast model goes to the second opinion', async () => {
  const b = cli(), steps = [];
  try {
    const loop = createAskLoop({ backend: b, system: 'S', onStep: (s) => steps.push(s) });
    const r = await loop.ask('BAD request');
    assert.equal(r.model, SECOND_MODEL);
    assert.equal(r.tried.length, 2);
    assert.match(r.tried[0].problems[0], /not JSON/);
    assert.deepEqual(steps.map((s) => s.stage), ['asking', 'answered', 'asking', 'answered']);
  } finally { b.stop(); }
});

test('sure:false and a failed check both escalate; the check sees the input', async () => {
  const b = cli();
  try {
    const unsure = await createAskLoop({ backend: b, system: 'S' }).ask('UNSURE');
    assert.equal(unsure.model, SECOND_MODEL);
    assert.match(unsure.tried[0].problems[0], /not sure/);
    const check = (ans, input) => (ans.model === FAST_MODEL && input === 'x' ? ['Leave is missing'] : []);
    const r = await createAskLoop({ backend: b, system: 'S', check }).ask('x');
    assert.equal(r.model, SECOND_MODEL);
    assert.deepEqual(r.tried[0].problems, ['Leave is missing']);
  } finally { b.stop(); }
});

test('when every model fails the check, ask throws no_answer with what was tried', async () => {
  const b = cli();
  try {
    const loop = createAskLoop({ backend: b, system: 'S', check: () => ['unknown control "Foo"'] });
    await assert.rejects(loop.ask('x'), (e) => e.code === 'no_answer' && e.tried.length === 2 && /Foo/.test(e.message));
  } finally { b.stop(); }
});

test('keepLast: the last model\'s answer is used with its problems when the app says so; the first never is', async () => {
  const b = cli();
  try {
    const seen = [];
    const loop = createAskLoop({ backend: b, system: 'S', check: () => ['dropped "Foo"'], keepLast: (ans, problems) => { seen.push(problems); return true; } });
    const r = await loop.ask('x');
    assert.equal(r.model, SECOND_MODEL);
    assert.deepEqual(r.problems, ['dropped "Foo"']);
    assert.equal(r.tried.length, 2);
    assert.equal(seen.length, 1, 'only the last model is offered to keepLast');
  } finally { b.stop(); }
});

test('only: one model, no second opinion', async () => {
  const b = cli();
  try {
    await assert.rejects(createAskLoop({ backend: b, system: 'S' }).ask('BAD', { only: FAST_MODEL }), (e) => e.tried.length === 1);
  } finally { b.stop(); }
});

test('warm:false uses one-shot calls', async () => {
  const b = cli({ warm: false });
  const r = await createAskLoop({ backend: b, system: 'S' }).ask('hi');
  assert.equal(r.how, 'cold start');
  assert.equal(r.answer.echo, 'hi');
});

test('a missing CLI is a clear error, not a hang', async () => {
  const b = createCliBackend({ claude: '/nonexistent/claude', cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'soma-ask-test-')) });
  await assert.rejects(createAskLoop({ backend: b, system: 'S', second: null }).ask('hi'), (e) => /could not start/.test(e.tried[0].problems[0]));
  b.stop();
});

test('API backend: the same loop over messages.create, low effort', async () => {
  const calls = [];
  const client = { messages: { create: async (req) => { calls.push(req); const bad = /haiku/.test(req.model); return { model: req.model, content: [{ type: 'text', text: bad ? 'nope' : '{"layout":{},"sure":true}' }] }; } } };
  const r = await createAskLoop({ backend: createApiBackend({ client }), system: 'RECIPE', user: (x) => `Request: ${x}` }).ask('menus');
  assert.equal(r.model, SECOND_MODEL);
  assert.equal(calls[0].system, 'RECIPE');
  assert.equal(calls[0].messages[0].content, 'Request: menus');
  assert.deepEqual(calls[0].output_config, { effort: 'low' });
  assert.throws(() => createApiBackend({}), /Anthropic client/);
});
