#!/usr/bin/env node
// A stand-in for `claude -p` that speaks the two output formats the backend uses (stream-json in a warm session,
// json one-shot). It answers by the words in the request: BAD (from Haiku) is not JSON, UNSURE (from Haiku) says it
// is not sure, DIE ends a warm session; anything else echoes { echo, model, pid, turn, system }.
const args = process.argv.slice(2);
const model = args[args.indexOf('--model') + 1];
const system = args[args.indexOf('--system-prompt') + 1];
const haiku = /haiku/.test(model);
let turn = 0;
function answer(content) {
  turn++;
  if (haiku && content.includes('BAD')) return 'I would move the button.';
  if (haiku && content.includes('UNSURE')) return JSON.stringify({ echo: content, sure: false });
  return JSON.stringify({ echo: content, model, pid: process.pid, turn, system, sure: true });
}
if (args.includes('stream-json') && args[args.indexOf('--input-format') + 1] === 'stream-json') {
  let buf = '';
  process.stdin.on('data', (d) => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      const m = JSON.parse(line); const content = m.message.content;
      if (content.includes('DIE')) process.exit(3);
      process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init' }) + '\n');
      process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: answer(content) }) + '\n');
    }
  });
} else {
  let input = '';
  process.stdin.on('data', (d) => { input += d; });
  process.stdin.on('end', () => { process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: answer(input.replace('DIE', 'died')) })); });
}
