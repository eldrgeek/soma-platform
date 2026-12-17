'use strict';
// The card in a real page (Chromium via Playwright): the script inlined, as claude.ai artifacts need it.
// Run: npm run test:browser. Writes test/out/card.png for a person to look at.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'soma-link-preview.js'), 'utf8');
const index = { entries: {
  'https://claude.ai/artifact/Tr5Hu9QeZx4TNyK9WUjgsq': { t: 'Artifact Gallery', d: 'Every artifact we built, with the conversation that made it.', k: 'page', p: 'Engineering Management', m: '2026-11-12' },
  'https://somastudios.ai/story/': { t: 'Our story', d: 'How SOMA Studios began.', k: 'site', p: 'SOMA Studios' },
} };
const page = `<!DOCTYPE html><html><head><title>t</title>
<script type="application/json" id="soma-link-index">${JSON.stringify(index).replace(/</g, '\\u003c')}</script></head>
<body style="font:16px sans-serif;padding:40px">
<p>See the <a id="g" href="https://claude.ai/artifact/Tr5Hu9QeZx4TNyK9WUjgsq">Gallery</a> and
<a id="s" href="https://www.somastudios.ai/story">our story</a>, but not <a id="x" href="https://example.com/">this</a>.
<a id="h" href="https://example.org/" data-soma-title="Hand written" data-soma-desc="Described by the page itself.">hand</a></p>
<div id="late"></div>
<script>@@SRC@@</script></body></html>`.replace('@@SRC@@', () => src);

(async () => {
  const browser = await chromium.launch();
  const p = await browser.newPage({ viewport: { width: 720, height: 420 }, deviceScaleFactor: 2 });
  p.on('pageerror', (e) => console.log('pageerror', e.message));
  await p.setContent(page);
  assert.equal(await p.getAttribute('#g', 'data-slp'), '');
  assert.equal(await p.getAttribute('#s', 'data-slp'), '');
  assert.equal(await p.getAttribute('#x', 'data-slp'), null);
  assert.equal(await p.getAttribute('#h', 'data-slp'), '');

  await p.hover('#g');
  await p.waitForSelector('.slp-card.slp-on');
  assert.equal(await p.textContent('.slp-t'), 'Artifact Gallery');
  assert.equal(await p.textContent('.slp-k'), 'Page · Engineering Management · 2026-11-12');
  assert.equal(await p.getAttribute('#g', 'aria-describedby'), 'slp-card');
  fs.mkdirSync(path.join(__dirname, 'out'), { recursive: true });
  await p.screenshot({ path: path.join(__dirname, 'out', 'card.png') });

  await p.mouse.move(700, 400);
  await p.waitForSelector('.slp-card:not(.slp-on)', { state: 'attached' });

  await p.focus('#h');
  assert.equal(await p.textContent('.slp-d'), 'Described by the page itself.');
  await p.keyboard.press('Escape');
  assert.equal(await p.$('.slp-card.slp-on'), null);

  // links drawn after load are marked too
  await p.evaluate(() => { document.getElementById('late').innerHTML = '<a id="l" href="https://somastudios.ai/story/index.html">later</a>'; });
  await p.waitForSelector('#l[data-slp]');

  // the click still goes where the link points
  await p.route(/somastudios\.ai/, (r) => r.fulfill({ body: '<title>story</title>arrived', contentType: 'text/html' }));
  await Promise.all([p.waitForURL('**/story'), p.click('#s')]);
  assert.match(await p.textContent('body'), /arrived/);
  await browser.close();
  console.log('browser: 11 checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
