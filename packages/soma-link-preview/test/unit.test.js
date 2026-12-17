'use strict';
// Pure parts of soma-link-preview: how links are matched to index entries and what the card says.
// The hover card in a real page is covered by test/browser.test.js (Playwright, Chromium).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const L = require('../src/soma-link-preview.js');

test('normalize: claude.ai artifact links reduce to their id', () => {
  assert.equal(L.normalize('https://claude.ai/artifact/Tr5Hu9QeZx4TNyK9WUjgsq'), 'claude.ai/artifact/Tr5Hu9QeZx4TNyK9WUjgsq');
  assert.equal(L.normalize('https://www.claude.ai/artifact/Tr5Hu9QeZx4TNyK9WUjgsq?x=1#top'), 'claude.ai/artifact/Tr5Hu9QeZx4TNyK9WUjgsq');
  assert.equal(L.normalize('https://claude.ai/public/artifacts/abc-123'), 'claude.ai/artifact/abc-123');
});

test('normalize: scheme, www, hash, trailing slash, index.html and tracking query do not matter', () => {
  assert.equal(L.normalize('https://www.somastudios.ai/story/'), 'somastudios.ai/story');
  assert.equal(L.normalize('http://somastudios.ai/story/index.html#x'), 'somastudios.ai/story');
  assert.equal(L.normalize('https://somastudios.ai/feedback/?a=voice&utm_source=yt'), 'somastudios.ai/feedback?a=voice');
  assert.equal(L.normalize('https://SomaStudios.ai:443/'), 'somastudios.ai');
});

test('normalize: things that are not web links give nothing', () => {
  assert.equal(L.normalize('mailto:x@y.z'), '');
  assert.equal(L.normalize('#section'), '');
  assert.equal(L.normalize(''), '');
  assert.equal(L.normalize(null), '');
});

test('lookup finds an entry however the key was written, and skips the page itself', () => {
  const idx = L.buildIndex({
    'https://somastudios.ai/story/': { t: 'Our story' },
    'https://claude.ai/artifact/AAA': { t: 'Gallery' },
  });
  assert.equal(L.lookup(idx, 'https://www.somastudios.ai/story', '').t, 'Our story');
  assert.equal(L.lookup(idx, 'https://claude.ai/artifact/AAA#shelf', '').t, 'Gallery');
  assert.equal(L.lookup(idx, 'https://claude.ai/artifact/AAA', 'claude.ai/artifact/AAA'), null);
  assert.equal(L.lookup(idx, 'https://example.com/', ''), null);
});

test('buildIndex takes keys already normalised, as provenance writes them', () => {
  const idx = L.buildIndex({ 'somastudios.ai/story': { t: 'Our story' }, 'claude.ai/artifact/AAA': { t: 'Gallery' } });
  assert.equal(L.lookup(idx, 'https://somastudios.ai/story/', '').t, 'Our story');
  assert.equal(L.lookup(idx, 'https://claude.ai/artifact/AAA', '').t, 'Gallery');
});

test('cardText: kind, project and date on top, then title, description and where the click goes', () => {
  const t = L.cardText({ t: 'Mira', d: 'A song for Mira.', k: 'video', p: 'SOMA Studios', m: '2026-11-10' }, 'https://youtu.be/xyz');
  assert.deepEqual(t, { kind: 'Film · SOMA Studios · 2026-11-10', title: 'Mira', desc: 'A song for Mira.', go: 'Click to open · youtu.be' });
});

test('cardText: a bare entry still reads as something', () => {
  const t = L.cardText({}, 'https://www.example.org/a');
  assert.deepEqual(t, { kind: 'Artifact', title: 'example.org', desc: '', go: 'Click to open · example.org' });
});
