# `@soma/ask-box`: ask about any artifact page

_Written 2026-12-17 by Claude (Opus 5.5) for Mike Wolf, SOMA Studios thread "SS: Add ask box to artifact pages", from @CE's mail projects-meta#1095 (Mike: "each of the artifact pages to have a way that anyone visiting the page can ask a question of the AI or of the build team to make a change or to clarify something"). Extends the provenance protocol (projects-meta `_estate/projects/PROVENANCE.md`, steps 2 to 4)._

Prior art: the feedback chip (`SOMA/standards/soma-feedback`, sends free text to the SOMA board), `@soma/ask` (structured change loop for an app's Change box), soma-speech's token handler (per-person and global daily caps). This package is the visitor-facing half that none of those cover: questions about a page, answered from that page, with a human queue behind it.

A visitor on any page stamped with the `soma:*` provenance meta tags gets an **Ask** button:

- **Ask the AI.** Haiku 5.5 answers from the page's text, the stamp and the project's prepared answers, in the page. Under each answer: *Helped* / *Didn't help, send to the team*.
- **Ask the team.** A question or a change request, with an optional name and contact. It becomes an issue in the owning project's queue.
- The project's prepared questions (`faq.json`) show as buttons before anyone types.

No sign-in. Spend is capped per artifact per day (60), per visitor per hour (20) and overall per day (1,500); team asks 10 an hour per visitor and 150 a day overall; past a cap the AI hands over to the team. `ASK_CAP_TOTAL` adds a lifetime stop on AI answers (counts survive restarts).

## Pages

| Where | How |
|---|---|
| A page we serve (VPS static share, Netlify, Pages) | Stamp it (`provenance stamp-html`), then add a script tag with `src="https://vps.mike-wolf.com/ask-box/soma-ask-box.js"` and `defer`. |
| A claude.ai artifact | Outside scripts and fetch are blocked there, so inline the script (`provenance stamp-html <file> --kit ask-box`) and declare `capabilities: {sample: {}}` on the artifact. *Ask the AI* runs on the artifact's `sample` capability (the viewer's own Claude plan, `modelTier: quick`, nothing billed to us); *Ask the team* opens `https://vps.mike-wolf.com/ask-box/feedback?a=<artifact>&p=<@project>&q=…` in a new tab with the ask filled in. A viewer signed out of Claude gets the team path only. |

Script `data-*`: `data-endpoint` (default: the folder the script came from), `data-label`, `data-side` (`left` default, clear of the feedback chip, or `right`), `data-start="team"`, `data-no-ai`, `data-page`, `data-mode="artifact"`.

Page meta: `soma:artifact` and `soma:project` are required. `soma:queue="estate"` sends this page's asks to the estate mail even when its project has its own queue: use it on a triager's own desk, so asks about the desk reach the people who build it.

## The queue

Each team ask, and each AI answer marked *Didn't help*, is a GitHub issue:

- **Repo:** `eldrgeek/projects-meta` (estate mail; the coordinator of the project is woken by the mail relay), unless the project's `handles.json` entry sets `"ask_queue": "eldrgeek/<repo>"`, a small private repo a human triager can be added to without getting the whole estate's mail.
- **Labels:** `mail`, `to:<slug>`, `from:feedback`, and `ask:team` or `ask:ai-miss`.
- **Title:** `@CE/<artifact>: <clarify|change|ai-miss>: <question>`.
- **Body:** readable text, then a machine block that consoles parse: `<!-- soma:ask {"v":1,"id","kind","intent","artifact","project","page","section","selection","question","ai_answer","name","contact","asked_at"} -->` (`readAskBlock(body)` reads it).
- **Done** = close the issue (reply first if the visitor left a contact).

## The service

`bin/serve.mjs` serves the API (`POST /ai`, `/team`, `/miss`; `GET /faq`, `/health`), the script and the feedback page on one port; the VPS proxies `/ask-box/` to it. Env is documented at the top of the file: the Anthropic key is read in place from `/opt/soma-infer/.env` (`ANTHROPIC_ENV_FILE`), `HANDLES` and `FAQ_DIR` point at a projects-meta checkout, and `GITHUB_TOKEN_FILE` (a fine-grained token, Issues: write on the queue repos) lets it file directly. Without that token every ask is spooled to `spool.jsonl` and `bin/drain.mjs` files them from the Mac with the signed-in `gh`; nothing is lost either way.

The handler (`createAskBoxHandler`) is plain Node with injected model, filer, counter and FAQ source, so it also runs as a Netlify Function.

## Tests

`cd packages/soma-ask-box && npm test` (14 checks: input bounds, routing and merges, the issue and its block, caps, misses, per-project queue repos, the prompt fences page text as data, escaping on the feedback page). Checked in Chromium on 2026-12-17: AI answer, miss sent with the answer attached, change request, the feedback page, and artifact mode with a stand-in `sample`.
