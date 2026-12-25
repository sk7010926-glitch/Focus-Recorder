import assert from 'node:assert/strict';
import { AiWorkloadScheduler } from './ai-scheduler.mjs';

const scheduler = new AiWorkloadScheduler();
let concurrentCount = 0;
let peakConcurrent = 0;
const lifecycle = [];

const makeStage = (name, delayMs = 15, shouldFail = false) => ({
  name,
  async run({ signal, registerCleanup, reportStageProgress }) {
    concurrentCount += 1;
    if (concurrentCount > peakConcurrent) peakConcurrent = concurrentCount;
    lifecycle.push(`start:${name}`);
    registerCleanup(() => {
      concurrentCount -= 1;
      lifecycle.push(`cleanup:${name}`);
    });
    reportStageProgress(0.5, `mid-${name}`);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, delayMs);
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new Error('Aborted stage'));
      }, { once: true });
    });
    if (shouldFail) throw new Error(`Injected failure in ${name}`);
    return { ok: true, name };
  },
});

// 1. Strict sequential execution & stage cleanup between Whisper -> OCR -> Notes
const progressLog = [];
const res1 = await scheduler.enqueue('rec-1', [
  makeStage('asr', 10),
  makeStage('ocr', 10),
  makeStage('notes', 5),
], { onProgress: (p) => progressLog.push(p) });

assert.equal(res1.ok, true);
assert.equal(peakConcurrent, 1);
assert.deepEqual(lifecycle, [
  'start:asr', 'cleanup:asr',
  'start:ocr', 'cleanup:ocr',
  'start:notes', 'cleanup:notes',
]);
assert.equal(progressLog[progressLog.length - 1].progressPct, 100);

// 2. Capture/Export lock defers AI execution until export completes
scheduler.setCaptureOrExportActive(true);
let startedWhileCapturing = false;
const deferredPromise = scheduler.enqueue('rec-2', [{
  name: 'asr',
  async run() {
    startedWhileCapturing = true;
    return { done: true };
  },
}]);
await new Promise((r) => setTimeout(r, 20));
assert.equal(startedWhileCapturing, false, 'Heavy AI must stay paused during recording/export');
scheduler.setCaptureOrExportActive(false);
const res2 = await deferredPromise;
assert.equal(res2.ok, true);
assert.equal(startedWhileCapturing, true);

// 3. Mid-stage cancellation cleans up worker and leaves scheduler ready for subsequent jobs
const cancelCtrl = new AbortController();
const cancelPromise = scheduler.enqueue('rec-cancel', [
  makeStage('asr', 100),
  makeStage('ocr', 50),
], { signal: cancelCtrl.signal });
setTimeout(() => cancelCtrl.abort(), 15);
const cancelled = await cancelPromise;
assert.equal(cancelled.ok, false);
assert.equal(cancelled.status, 'cancelled');
assert.ok(lifecycle.includes('cleanup:asr'));
assert.equal(scheduler.getState().activeJobId, null);

// 4. Error recovery keeps partial progress, cleans up failed stage, and lets next job succeed
const failPromise = scheduler.enqueue('rec-fail', [
  makeStage('asr', 5, false),
  makeStage('ocr', 5, true),
  makeStage('notes', 5, false),
]);
const failed = await failPromise;
assert.equal(failed.ok, false);
assert.equal(failed.status, 'failed');
assert.equal(failed.failedStage, 'ocr');
assert.equal(failed.recoverable, true);
assert.ok(failed.partialResults.asr);

const recoveryRes = await scheduler.enqueue('rec-recover', [makeStage('notes', 5)]);
assert.equal(recoveryRes.ok, true);

console.log('ai-scheduler.test.mjs: all assertions passed');
