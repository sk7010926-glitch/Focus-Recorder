import assert from "node:assert/strict";
import {
  coalesceAdjacentClips,
  getEditedDuration,
  originalTimeToEditedTime,
  editedTimeToOriginalTime,
  findActiveSegmentAtEditedTime,
  mapMultimodalItemsToEditedTimeline,
} from "../src/services/ai/timelineMapper.js";
import { AiWorkloadScheduler } from "../src/services/ai/aiScheduler.js";
import { sanitizeTranscriptionResult, analyzeAudioActivity } from "../src/services/ai/asrGuards.js";

// 1. Cut-seam & split-gap timeline mapping verification
const clips = [
  { id: "c1", startTime: 3, endTime: 16 },
  { id: "c2", startTime: 16, endTime: 24 }, // contiguous split
  { id: "c3", startTime: 28, endTime: 37 }, // deleted gap [24..28]
];

assert.equal(getEditedDuration(clips), 30);
assert.deepEqual(coalesceAdjacentClips(clips), [
  { startTime: 3, endTime: 24 },
  { startTime: 28, endTime: 37 },
]);
// Seam at editedTime = 13 (boundary between c1 end=16 and c2 start=16)
assert.equal(editedTimeToOriginalTime(13, clips), 16);
assert.equal(findActiveSegmentAtEditedTime(13, clips)?.id, "c2");
// Seam at editedTime = 21 (boundary after deleted gap [24..28]) must resolve to c3.startTime = 28
assert.equal(editedTimeToOriginalTime(21, clips), 28);
assert.equal(findActiveSegmentAtEditedTime(21, clips)?.id, "c3");
// Reverse mapping: orig 28 -> edited 21
assert.equal(originalTimeToEditedTime(28, clips), 21);

const mapped = mapMultimodalItemsToEditedTimeline(
  [
    { id: "trimmed", timestamp: [24.5, 27.5] },
    { id: "split_contig", timestamp: [14, 18] },
    { id: "split_gap", timestamp: [22, 30] },
  ],
  clips
);
assert.equal(mapped[0].status, "trimmed");
assert.equal(mapped[1].status, "active");
assert.equal(mapped[2].status, "split_gap");
assert.equal(mapped[2].seekRoundTripErrorSec, 0);

// 2. Audio guards: silence & repetition collapsing
const silent = new Float32Array(16000);
assert.equal(analyzeAudioActivity(silent, 16000).isSilent, true);
const sanitized = sanitizeTranscriptionResult(
  {
    text: "[BLANK_AUDIO] hello world",
    chunks: [
      { timestamp: [0, 2], text: "[MUSIC]" },
      { timestamp: [5, 3], text: "backwards ignored" },
      { timestamp: [5, 14], text: "okay okay okay okay okay okay" },
    ],
  },
  10,
  null
);
assert.equal(sanitized.guardStats.filteredNonSpeech, 1);
assert.equal(sanitized.guardStats.collapsedLoops, 1);
assert.equal(sanitized.chunks.length, 1);
assert.deepEqual(sanitized.chunks[0].timestamp, [5, 10]);
assert.equal(sanitized.chunks[0].text, "okay");

// 3. Scheduler: single-flight, recording/export exclusion, cancellation, and recovery
const scheduler = new AiWorkloadScheduler();
scheduler.setBusy("recording", true);
const blockedRes = await scheduler.enqueue("rec-1", [{ name: "asr", run: async () => ({}) }]);
assert.equal(blockedRes.ok, false);
assert.equal(blockedRes.status, "blocked");
scheduler.setBusy("recording", false);

let cleanedUp = 0;
const failRes = await scheduler.enqueue("rec-2", [
  {
    name: "asr",
    run: async ({ registerCleanup }) => {
      registerCleanup(() => { cleanedUp += 1; });
      return { chunks: [{ text: "ok", timestamp: [0, 1] }] };
    },
  },
  {
    name: "ocr",
    run: async () => {
      throw new Error("Simulated OCR error");
    },
  },
]);
assert.equal(failRes.ok, false);
assert.equal(failRes.failedStage, "ocr");
assert.equal(cleanedUp, 1);

const okAfterFail = await scheduler.enqueue("rec-3", [
  { name: "asr", run: async () => ({ ok: true }) },
]);
assert.equal(okAfterFail.ok, true);

// Preemption when export begins mid-run
const preemptPromise = scheduler.enqueue("rec-4", [
  {
    name: "ocr",
    run: ({ signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  },
]);
await new Promise((r) => setTimeout(r, 20));
scheduler.setBusy("export", true);
const preemptOut = await preemptPromise;
assert.equal(preemptOut.ok, false);
assert.equal(preemptOut.status, "cancelled");
scheduler.setBusy("export", false);

console.log("Phase 6B production unit tests (timelineMapper, asrGuards, aiScheduler): ALL PASSED");
