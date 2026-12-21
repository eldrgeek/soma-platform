# `@soma/ask`: the instant-change ask loop

_Written 2026-12-15 by Claude (Opus 5.5) for Mike Wolf, SOMA Studios thread "SS: Give apps one front door" (mail projects-meta#981). Lifted from code-film's editor (`editor/server.mjs`, the SAI editor) and soma-rooms' Change box (`server/src/ui-ask.js`). Design: "Instant change: the architecture for apps" (https://claude.ai/artifact/Au5qFtBjQbqVCtvhrskbXx; markdown copy in projects-meta `_estate/briefings/instant-change/DESIGN.md`)._

A person says what they want ("put Record and Music in a Studio menu"). A fast model, following one recipe, turns it into data. The app's own validator decides whether that data may be used; when it may not, or the model says it is not sure, or the answer is not JSON, a second model answers instead. One dependency-free file, Node 18 or later, no env reads.

```js
import { createAskLoop, createCliBackend, createApiBackend, readRecipe, routeByWords } from '@soma/ask';

// On the Mac (subscription, no key): warm `claude -p` sessions, one per model.
const backend = createCliBackend({ log: console.log });
// On a server with a key: createApiBackend({ client: new Anthropic() })

const loop = createAskLoop({
  backend,
  system: () => readRecipe('docs/recipes/bar-layout.md'),        // read per request: a recipe edit needs no restart
  user: ({ ask, current }) => `Current layout:\n${JSON.stringify(current)}\n\nRequest: ${ask}`,
  check: (ans) => checkLayout(ans.layout).problems,               // the app's validator owns safety, not the model
  onStep: (s) => console.log(s.stage, s.model, s.ms ?? ''),
});
const { answer, model, ms, how, tried } = await loop.ask({ ask: 'put Record and Music in a Studio menu', current });
```

| Part | What it does |
|---|---|
| `createCliBackend({ claude, cwd, warm, maxTurns, idleMs, effort })` | One long-lived `claude -p --input-format stream-json` process per model. Replaced when the system prompt changes or after `maxTurns` (12) requests; stopped after `idleMs` (15 min) idle; a one-shot call when it fails. Runs from a neutral directory with no tools, MCP or settings, so no CLAUDE.md or hooks load. `warmUp(model, system)` starts one ahead of the first request. |
| `createApiBackend({ client, effort })` | The same over `messages.create` at low effort. For a service with a key (soma-rooms on the VPS). |
| `createAskLoop({ backend, system, user, check, fast, second, onStep, keepLast })` | Haiku 5.5 first, Sonnet 5.5 as the second opinion. `ask(input, { only })` resolves `{ answer, model, ms, how, tried, problems }` or throws `code: 'no_answer'` with `tried`. `keepLast(answer, problems)` returning true uses the last model's answer despite problems, for a validator that repairs (Rooms' bar layout). |
| `routeByWords(rules, fallback)` | Picks one recipe from the request's words, so each call carries one recipe and nothing else. |
| `parseObject`, `readRecipe` | The first `{...}` in a reply; a recipe without its front matter. |

Measured 2026-12-13 on the Mac with the Rooms bar recipe: cold one-shot 6.4 to 7.9 s (4.5 to 5.9 s of it CLI start-up), warm Haiku median 2.1 s, warm Sonnet median 1.8 s, 10 of 10 correct.

## Who uses it

- soma-rooms' Change box does this today with its own copy (`server/src/ui-ask.js`, API backend). Moving it onto this package is the next step.
- code-film's editor keeps its own copy for now; its loop adds film-only routes (knobs, script, code).
- A new app's ask box starts here. The front door for which change goes where is projects-meta `_estate/APP-ROUTING.md` (skill `make-an-app`).

## Tests

`cd packages/soma-ask && npm test`. The suite drives a stand-in CLI (`test/fake-claude.mjs`) that speaks both output formats, so it checks real process reuse, replacement, the one-shot fallback and escalation without a model or a key.
