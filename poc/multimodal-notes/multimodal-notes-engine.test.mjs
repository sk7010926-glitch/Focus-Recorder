import assert from 'node:assert/strict';
import {
  extractComparableValues,
  generateTimestampedMultimodalNotes,
} from './multimodal-notes-engine.mjs';

// 1. Unit-normalized numeric equivalence (ms vs s, word numbers vs digits)
const vals = extractComparableValues('Two endpoints target 50 milliseconds and 6.1 percent with zero loss.');
assert.ok(vals.some((v) => v.num === 2));
assert.ok(vals.some((v) => v.num === 50 && v.unit === 'ms'));
assert.ok(vals.some((v) => v.num === 6.1 && v.unit === '%'));
assert.ok(vals.some((v) => v.num === 0));

// 2. Delayed speech + modality conflict + OCR error + trimmed/split/deleted clips + capped merge span
const timeline = {
  durationSec: 320,
  transcriptChunks: [
    // Visual slide appears at [10..28]; speaker begins delayed explanation at [34..50]
    { timestamp: [34, 50], text: 'As shown on the quorum slide, target latency is 250 milliseconds with zero dropped packets.' },
    // Modality conflict inside same topic: speech says 250 ms while slide OCR shows 150 ms
    // Plus delayed visual example
    { timestamp: [110, 130], text: 'Repeated worker invariant keeps heap under 512 MB.' },
    { timestamp: [250, 270], text: 'Repeated worker invariant keeps heap under 512 MB.' },
    // Missing visual for spoken remark
    { timestamp: [290, 315], text: 'Remember next sprint retro starts at ten in the main conference hall.' },
  ],
  ocrSegments: [
    { timestamp: [10, 28], rawText: 'Quorum Latency Gate\nTarget Latency: 150 ms | Dropped: © packets' },
    { timestamp: [105, 135], rawText: 'Heap Rule: worker invariant <= 512 MB' },
    // Unaccompanied visual slide (missing speech)
    { timestamp: [180, 220], rawText: 'export function resetBudget() { return 0; }' },
  ],
};

const clips = [
  { startTime: 8, endTime: 42 },   // clipped mid-delayed speech (10..28 OCR + 34..42 speech)
  { startTime: 100, endTime: 260 }, // keeps 105..135 & 180..220 & 250..260
];

const res = generateTimestampedMultimodalNotes(timeline, { clips, maxMergeSpanSec: 120 });
assert.equal(res.status, 'ok');

// Verify delayed speech alignment & modality conflict detected cleanly
assert.ok(res.alignment.alignedPairCount >= 2);
assert.ok(res.alignment.alignedPairs.some((p) => p.relation === 'delayed_speech'));
assert.ok(res.alignment.conflictCount >= 1, 'Expected numeric conflict 250 ms vs 150 ms');
assert.ok(res.provenanceCounts.combined_conflict >= 1);
assert.ok(res.provenanceCounts.visual >= 1);
assert.ok(res.provenanceCounts.spoken >= 1);

// Verify capped merge span prevents 110..270 repeat (span=160s > 120s) from merging spans
assert.ok(res.maxMergedSpanSec <= 120, `Expected maxMergedSpanSec <= 120, got ${res.maxMergedSpanSec}`);

// Verify round-trip cut-seam error is 0 on every non-trimmed item
for (const item of res.items) {
  if (item.editedMapping.status !== 'trimmed') {
    assert.equal(item.editedMapping.seekRoundTripErrorSec, 0);
  }
}

console.log('multimodal-notes-engine.test.mjs: all assertions passed');
