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
import {
  sanitizeTranscriptionResult,
  analyzeAudioActivity,
  splitPcmIntoSpeechSegments,
} from "../src/services/ai/asrGuards.js";
import {
  cleanRecognizedOcrText,
  computeThumbFeatures,
  analyzeVideoLayout,
  selectOcrKeyframes,
} from "../src/services/ai/ocrPipeline.js";
import { summarizeExtractive } from "../src/services/ai/extractiveSummarizer.js";
import { generateStructuredNotes } from "../src/services/ai/notesEngine.js";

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

// 4. Expanded ASR guards: cross-chunk overlap, repeated phrase loops, & silence/noise hallucinations
const quietTail = new Float32Array(16000 * 6);
for (let i = 0; i < 16000 * 3; i += 1) {
  quietTail[i] = 0.05 * Math.sin((2 * Math.PI * 220 * i) / 16000);
}
for (let i = 16000 * 3; i < 16000 * 4.5; i += 1) {
  quietTail[i] = 0.008 * Math.sin((2 * Math.PI * 120 * i) / 16000);
}
for (let i = 16000 * 4.5; i < quietTail.length; i += 1) {
  quietTail[i] = 0.001 * Math.sin((2 * Math.PI * 60 * i) / 16000);
}
const actMixed = analyzeAudioActivity(quietTail, 16000);
const speechSegs = splitPcmIntoSpeechSegments(quietTail, 16000, actMixed);
assert.ok(speechSegs.length === 1 && speechSegs[0].endSec < 4.9, "Trailing faint noise trimmed cleanly");

const dedupedRes = sanitizeTranscriptionResult(
  {
    chunks: [
      { timestamp: [0, 2.0], text: "Welcome to FocusRecorder today." },
      { timestamp: [2.0, 2.8], text: "to FocusRecorder today." },
      { timestamp: [2.8, 3.6], text: "FocusRecorder today. We verify saves. We verify saves." },
      { timestamp: [3.7, 4.4], text: "Thank you for watching." },
      { timestamp: [4.8, 5.9], text: "Phantom words on dead silence." },
    ],
  },
  6,
  actMixed,
  { pcm: quietTail, sampleRate: 16000 }
);
assert.equal(dedupedRes.guardStats.filteredRepeatedChunks, 1);
assert.equal(dedupedRes.guardStats.dedupedOverlaps, 2);
assert.equal(dedupedRes.guardStats.collapsedLoops, 1);
assert.equal(dedupedRes.guardStats.filteredHallucinations, 1);
assert.equal(dedupedRes.guardStats.filteredSilentWindow, 1);
assert.equal(dedupedRes.text, "Welcome to FocusRecorder today. We verify saves.");

// 5. OCR noise cleaning & accurate code vs prose classification
const cleanedOcr = cleanRecognizedOcrText({
  lines: [
    { confidence: 94, text: "File Edit Selection View FocusRecorder - Visual Studio Code" },
    { confidence: 96, text: "Recording Save Pipeline Fix" },
    { confidence: 91, text: "if (!Number.isFinite(origSec) || origSec < ©) return null;" },
    { confidence: 90, text: "let editedOffset = ©;" },
    { confidence: 21, text: "Cman aacol18 UTES preter" },
    { confidence: 88, text: "© 2026 FocusRecorder" },
  ],
});
assert.equal(cleanedOcr.includes("File Edit Selection View"), false);
assert.equal(cleanedOcr.includes("UTES preter"), false);
assert.equal(cleanedOcr.includes("origSec < 0"), true);
assert.equal(cleanedOcr.includes("editedOffset = 0;"), true);
assert.equal(cleanedOcr.includes("© 2026 FocusRecorder"), true);

const timelineMixed = {
  durationSec: 40,
  transcriptChunks: [
    { timestamp: [0, 8], text: "We persist the WebM recording to IndexedDB before converting." },
  ],
  ocrSegments: [
    {
      timestamp: [0, 20],
      text: cleanedOcr,
      rawText: cleanedOcr,
    },
    {
      timestamp: [20, 40],
      rawText: [
        "Architecture Notes: Timeout Guardrails",
        "« Step (1): Persist raw WebM into IndexedDB before FFmpeg loads.",
        "« Note that (for real 1080p streams) >= 95% accuracy is required.",
      ].join("\n"),
      text: "Architecture Notes: Timeout Guardrails Step (1): Persist raw WebM into IndexedDB before FFmpeg loads. Note that (for real 1080p streams) >= 95% accuracy is required.",
    },
  ],
};
const sumRes = summarizeExtractive(timelineMixed, { domain: "auto" });
assert.equal(sumRes.overview.includes("return null"), false, "Overview must lead with natural prose when prose exists");
const notesRes = generateStructuredNotes(timelineMixed, { domain: "auto" });
const totalCodeBlocks = notesRes.topics.reduce((acc, t) => acc + t.codeSnippets.length, 0);
assert.equal(totalCodeBlocks, 1, "Only the real JS snippet (not the prose slide with parens) should classify as code");
assert.equal(notesRes.topics[0].codeSnippets[0].code.includes("origSec < 0"), true);

// 6. Python indentation reconstruction + delimiter/noise guards
const indentedPythonOcr = cleanRecognizedOcrText({
  lines: [
    {
      confidence: 95,
      bbox: { x0: 120 },
      text: "for i in range(5):",
      words: [
        { text: "for", confidence: 95, bbox: { x0: 120, x1: 145 } },
        { text: "i", confidence: 95, bbox: { x0: 150, x1: 155 } },
        { text: "in", confidence: 95, bbox: { x0: 160, x1: 175 } },
        { text: "range(5):", confidence: 95, bbox: { x0: 180, x1: 245 } },
      ],
    },
    {
      confidence: 94,
      bbox: { x0: 156 },
      text: "print(i)",
      words: [{ text: "print(i)", confidence: 94, bbox: { x0: 156, x1: 215 } }],
    },
    { confidence: 88, text: ")", words: [{ text: ")", confidence: 88, bbox: { x0: 600, x1: 606 } }] },
  ],
});
assert.equal(indentedPythonOcr.includes("for i in range(5):\n    print(i)"), true, "4-space indentation preserved");

// 7. Layout-aware static sidebar, chrome, webcam PiP, and scroll keyframe selection
const tw = 192;
const th = 108;
const synthFrames = [];
for (let f = 0; f < 8; f += 1) {
  const rgba = new Uint8ClampedArray(tw * th * 4);
  const isScrollStep = f >= 1 && f <= 5;
  for (let y = 0; y < th; y += 1) {
    for (let x = 0; x < tw; x += 1) {
      const p = (y * tw + x) * 4;
      // Static left sidebar (x < 40) & top chrome (y < 10)
      let lum = 25;
      if (x >= 132 && y >= 72) {
        // Active corner webcam PiP even on stationary frames
        lum = ((x + y + f * 19) % 2 === 0) ? 185 : 55;
        rgba[p] = lum;
        rgba[p + 1] = lum - 30;
        rgba[p + 2] = 40;
        rgba[p + 3] = 255;
        continue;
      }
      if (x >= 44 && x < 175 && y >= 12 && y < 95 && isScrollStep) {
        lum = ((y + f * 7) % 5 === 0) ? 210 : 30;
      }
      rgba[p] = lum;
      rgba[p + 1] = lum;
      rgba[p + 2] = lum;
      rgba[p + 3] = 255;
    }
  }
  synthFrames.push({ ts: f * 1.5, ...computeThumbFeatures(rgba, tw, th) });
}
const detectedLayout = analyzeVideoLayout(synthFrames, 1920, 1080, { regionMode: "auto" });
assert.equal(detectedLayout.isScrolling, true);
assert.ok(detectedLayout.roi.x >= 250, "Static left sidebar cropped cleanly");
assert.equal(detectedLayout.pipMask?.name, "bottom-right", "Bottom-right webcam PiP detected cleanly");
const plan = selectOcrKeyframes(synthFrames, detectedLayout, 1920, 1080);
assert.ok(plan.some((k) => k.isDuplicate), "Settled stationary frames skipped cleanly");

// 8. Uncertain language / loop-retry disclosure notice
const retryNoticeRes = sanitizeTranscriptionResult(
  { chunks: [{ timestamp: [0, 3], text: "five AI features work now" }] },
  5,
  null,
  { retriedLoopSegments: 1 }
);
assert.ok(
  typeof retryNoticeRes.uncertainLanguageNotice === "string" &&
    retryNoticeRes.uncertainLanguageNotice.includes("code-switched"),
  "Uncertain language notice emitted when decoder loops trigger retry"
);

console.log("Phase 6B production unit tests (timelineMapper, asrGuards, aiScheduler, ocrPipeline, notes): ALL PASSED");
