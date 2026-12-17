#!/usr/bin/env node
// Files spooled ask-box items as projects-meta issues, once each, with the signed-in `gh` (on the Mac).
// The service spools every team ask when it has no GitHub token of its own; this empties the spool.
//
//   ssh vps cat .local/state/soma-ask-box/spool.jsonl > /tmp/ask-spool.jsonl
//   node bin/drain.mjs /tmp/ask-spool.jsonl            # files what is new; remembers ids in ~/.local/state/soma-ask-box/drained.txt
//   node bin/drain.mjs /tmp/ask-spool.jsonl --dry-run  # prints what it would file
//
// Written 2026-12-17 by Claude (Opus 5.5) for Mike Wolf, SOMA Studios thread "SS: Add ask box to artifact pages".
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [spool] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const dry = process.argv.includes('--dry-run');
if (!spool) { console.error('usage: drain.mjs <spool.jsonl> [--dry-run]'); process.exit(2); }
const doneFile = path.join(os.homedir(), '.local/state/soma-ask-box/drained.txt');
fs.mkdirSync(path.dirname(doneFile), { recursive: true });
const done = new Set(fs.existsSync(doneFile) ? fs.readFileSync(doneFile, 'utf8').split('\n').filter(Boolean) : []);

let filed = 0, failed = 0;
for (const line of fs.readFileSync(spool, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  let row; try { row = JSON.parse(line); } catch { continue; }
  if (!row.id || done.has(row.id)) continue;
  if (dry) { console.log(`would file ${row.id}: ${row.issue.title}  [${row.issue.labels.join(', ')}]`); continue; }
  const { repo = 'eldrgeek/projects-meta', ...issue } = row.issue;
  const r = spawnSync('gh', ['api', `repos/${repo}/issues`, '-X', 'POST', '--input', '-', '--jq', '.html_url'],
    { input: JSON.stringify(issue), encoding: 'utf8' });
  if (r.status === 0) { fs.appendFileSync(doneFile, row.id + '\n'); done.add(row.id); filed++; console.log(`${row.id} -> ${r.stdout.trim()}`); }
  else { failed++; console.error(`${row.id} failed: ${(r.stderr || '').trim()}`); }
}
console.log(`filed ${filed}, failed ${failed}`);
process.exit(failed ? 1 : 0);
