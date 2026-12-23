import assert from 'node:assert/strict';
import { mergeTranscriptSegments, StreamingWindowController } from './streaming-engine.mjs';

function makeFrame(idx, active, sampleRate = 16000) {
  const n = Math.floor(sampleRate * 0.1);
  const pcm = new Float32Array(n);
  if (active) {
    for (let i = 0; i < n; i++) pcm[i] = 0.08 * Math.sin(i * 0.05);
  }
  return {
    pcm,
    rms: active ? 0.056 : 0.0001,
    peak: active ? 0.08 : 0.0001,
    startSec: +(idx * 0.1).toFixed(3),
    endSec: +((idx + 1) * 0.1).toFixed(3),
  };
}

// 1. Word-level deduplication across overlapping windows
const m1 = mergeTranscriptSegments('Today I am testing local', 'testing local transcription in FocusRecorder');
assert.equal(m1.overlapWords, 2);
assert.equal(m1.appendedText, 'transcription in FocusRecorder');
assert.equal(m1.mergedText, 'Today I am testing local transcription in FocusRecorder');

// 2. Silence frames never dispatch Whisper
const ctrl = new StreamingWindowController({ partialIntervalSec: 2.5, commitSilenceSec: 0.7, maxWindowSec: 18, maxBufferedFrames: 50 });
for (let i = 0; i < 30; i++) {
  const jobs = ctrl.pushFrame(makeFrame(i, false));
  assert.equal(jobs.length, 0);
}

// 3. Speech triggers partial every ~2.5s and final after 0.7s silence
const dispatched = [];
for (let i = 30; i < 65; i++) {
  dispatched.push(...ctrl.pushFrame(makeFrame(i, true)));
}
assert.ok(dispatched.some((j) => j.kind === 'partial'), 'Expected partial dispatch during speech');

const finalJobs = [];
for (let i = 65; i < 72; i++) {
  finalJobs.push(...ctrl.pushFrame(makeFrame(i, false)));
}
assert.equal(finalJobs.length, 1);
assert.equal(finalJobs[0].kind, 'final');

// 4. Coalescing & bounded queue backpressure
const bpCtrl = new StreamingWindowController({ maxBufferedFrames: 20, maxPendingJobs: 2 });
for (let i = 0; i < 35; i++) {
  bpCtrl.pushFrame(makeFrame(i, true));
}
assert.ok(bpCtrl.frames.length <= 20, 'Frame buffer must stay bounded');
assert.ok(bpCtrl.stats.framesDroppedBackpressure > 0, 'Expected backpressure drop counter to increment');

const j1 = bpCtrl.enqueueJob({ kind: 'partial', windowStartSec: 0, windowEndSec: 2, pcm: new Float32Array(1600), activity: { durationSeconds: 2, frameActivity: [] } });
assert.equal(j1, true);
assert.ok(bpCtrl.nextJob());
assert.equal(bpCtrl.enqueueJob({ kind: 'partial', windowStartSec: 0, windowEndSec: 4, pcm: new Float32Array(1600), activity: { durationSeconds: 4, frameActivity: [] } }), true);
assert.equal(bpCtrl.enqueueJob({ kind: 'partial', windowStartSec: 0, windowEndSec: 6, pcm: new Float32Array(1600), activity: { durationSeconds: 6, frameActivity: [] } }), false);
assert.equal(bpCtrl.stats.partialCoalesced, 1);

// 5. Pause ignores frames and dedupes overlapping chunks on completeJob
ctrl.setPaused(true);
for (let i = 72; i < 82; i++) assert.equal(ctrl.pushFrame(makeFrame(i, true)).length, 0);
assert.equal(ctrl.stats.pausedFramesIgnored, 10);
ctrl.setPaused(false);

const dedupCtrl = new StreamingWindowController();
const jobA = { kind: 'final', windowStartSec: 0, windowEndSec: 4, pcm: new Float32Array(64000), activity: { durationSeconds: 4, frameActivity: [{ start: 0, end: 4, active: true }] } };
dedupCtrl.enqueueJob(jobA);
const nextA = dedupCtrl.nextJob();
const resA = dedupCtrl.completeJob(nextA, { text: 'Hello world today', chunks: [{ timestamp: [0, 4], text: 'Hello world today' }] });
assert.equal(resA.committedText, 'Hello world today');

const jobB = { kind: 'final', windowStartSec: 3, windowEndSec: 7, pcm: new Float32Array(64000), activity: { durationSeconds: 4, frameActivity: [{ start: 0, end: 4, active: true }] } };
dedupCtrl.enqueueJob(jobB);
const nextB = dedupCtrl.nextJob();
const resB = dedupCtrl.completeJob(nextB, { text: 'world today is great', chunks: [{ timestamp: [0, 4], text: 'world today is great' }] });
assert.equal(resB.committedText, 'Hello world today is great');
assert.equal(resB.appendedChunks[0].timestamp[0], 4);

// 6. Energy-valley split preserves overlapFrames and picks quietest frame
const capCtrl = new StreamingWindowController({ maxWindowSec: 3.0, softMaxWindowSec: 2.5, commitSilenceSec: 0.6, valleySearchSec: 1.5, overlapFrames: 3 });
const capJobs = [];
for (let i = 0; i < 30; i++) {
  const f = makeFrame(i, true);
  if (i === 24 || i === 25) { f.rms = 0.002; f.peak = 0.009; } // quiet energy valley at 2.4–2.6s
  capJobs.push(...capCtrl.pushFrame(f));
}
assert.equal(capJobs.filter((j) => j.kind === 'final').length, 1);
assert.equal(capCtrl.stats.valleySplits, 1);
assert.ok(capJobs[0].windowEndSec <= 2.7, `Expected valley split near 2.6s, got ${capJobs[0].windowEndSec}`);

// 7. Adaptive partial backoff skips partial while inference is inFlight
const backCtrl = new StreamingWindowController({ minPartialSpeechSec: 2.0, partialIntervalSec: 3.0 });
backCtrl.inFlight = true;
const backJobs = [];
for (let i = 0; i < 25; i++) backJobs.push(...backCtrl.pushFrame(makeFrame(i, true)));
assert.equal(backJobs.length, 0);
assert.ok(backCtrl.stats.partialSkippedBackoff > 0);

console.log('Streaming engine unit tests passed');
