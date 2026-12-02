// A queued video job pings the worker's realtime topic, so the Mac's worker need not poll soma-forge's
// functions (thread "EM: Fix Netlify usage running out", 2026-12-01).
import assert from 'node:assert/strict';
import test from 'node:test';

import { createVideoStudio, videoTeamTopic } from '../../soma-video/server/studio.js';
import { studioBlobs } from './studio-blobs.js';

test('queued jobs ping, held ones wait for the release', async () => {
  const pinged = [];
  const studio = createVideoStudio({ blobs: studioBlobs(), onQueued: async (job) => pinged.push([job.id, job.status]) });
  const plain = await studio.createJob('videomaker', { data: 'scripts', rowId: 'r1', field: 'script', step: 'ask', note: 'go', by: 'u1' });
  assert.deepEqual(pinged, [[plain.id, 'queued']]);
  const held = await studio.createBoardJob('videomaker', { board: 'b1', step: 'batch', scenes: ['s1'], by: 'u1', held: true });
  assert.equal(pinged.length, 1);
  await studio.decideJob('videomaker', held.id, { release: true, by: 'host' });
  assert.deepEqual(pinged[1], [held.id, 'queued']);
});

test('a failed ping never fails the job', async () => {
  const studio = createVideoStudio({ blobs: studioBlobs(), onQueued: async () => { throw new Error('realtime down'); } });
  const job = await studio.createJob('videomaker', { data: 'scripts', rowId: 'r1', field: 'script', step: 'ask', note: 'go', by: 'u1' });
  assert.equal(job.status, 'queued');
});

test('the topic is keyed by the team key', () => {
  assert.match(videoTeamTopic('k1'), /^soma-video-team-[0-9a-f]{20}$/);
  assert.notEqual(videoTeamTopic('k1'), videoTeamTopic('k2'));
});
