import assert from 'node:assert/strict';
import {
  ingestMultimodalTimeline,
  summarizeExtractive,
  mapTranscriptToEditedTimeline,
} from './extractive-summarizer.mjs';
import { groundGenerativeSummary } from './hybrid-grounding.mjs';
import { evaluateSummaryGrounding } from './summary-metrics.mjs';

const timeline = ingestMultimodalTimeline({
  durationSec: 120,
  transcriptChunks: [
    { timestamp: [0, 18], text: 'Welcome everyone. Today we will discuss browser local execution and worker cleanup.' },
    { timestamp: [18, 45], text: 'We decided Alice will land the COOP header fix before Friday due to cache failures.' },
    { timestamp: [45, 78], text: 'Remember that small details like coffee breaks happen at noon.' },
    { timestamp: [78, 118], text: 'Finally, memory usage dropped to 512 MB after calling worker.terminate() on idle sessions.' },
  ],
  ocrSegments: [
    { timestamp: [15, 50], rawText: 'Release Blocker FR-214\nOwner: Alice\nDeadline: Friday 17:00 UTC\nTarget RAM <= 512 MB' },
    { timestamp: [75, 115], rawText: 'export function cleanupWorker(worker) { worker.terminate(); }' },
  ],
});

assert.equal(timeline.units.length, 6);
assert.equal(timeline.durationSec, 120);

const result = summarizeExtractive(timeline, {
  domain: 'meeting',
  maxBullets: 4,
  clips: [{ startTime: 10, endTime: 90 }],
});

assert.equal(result.domain, 'meeting');
assert.ok(result.bullets.length >= 3 && result.bullets.length <= 4);
assert.ok(result.bullets.some((b) => b.source === 'ocr'), 'Expected at least one OCR item captured');
assert.ok(result.editedTimeline && result.editedTimeline.length === result.bullets.length);

const audit = evaluateSummaryGrounding(result, timeline.units, timeline.durationSec, [
  { id: 'f1', label: 'Decision on COOP/Alice/Friday', modality: 'transcript', patterns: ['alice', 'friday', 'coop'] },
  { id: 'f2', label: 'Ticket FR-214 OCR', modality: 'ocr', patterns: ['fr-214', '512'] },
  { id: 'f3', label: 'Worker terminate cleanup', modality: 'both', patterns: ['worker.terminate'] },
]);

assert.equal(audit.entityHallucinationRate, 0);
assert.equal(audit.timestampCoverageRate, 1);
assert.equal(audit.monotonicTimestamps, true);
assert.equal(audit.evidenceLinkRate, 1);
assert.equal(audit.citationSupportRate, 1);
assert.equal(audit.keyFactCoverage, 1);
assert.equal(audit.ocrOnlyFactCoverage, 1);

// Test hybrid grounding filtering fabricated numbers while keeping valid supported bullets
const llmRaw = [
  '- [18s] Alice must fix the COOP header issue before Friday for ticket FR-214.',
  '- [42s] The server costs $9999 per month according to Bob.',
  '- [80s] Calling worker.terminate() reduced memory down to 512 MB.',
].join('\n');

const grounded = groundGenerativeSummary(llmRaw, timeline);
assert.equal(grounded.bullets.length, 2);
assert.equal(grounded.rejectedClaims.length, 1);
assert.ok(grounded.rejectedClaims[0].ungroundedEntities.includes('9999'));

// Verify edited timeline mapping returns valid numeric seeks
const firstActive = result.editedTimeline.find((s) => s.status !== 'trimmed');
assert.ok(firstActive && Number.isFinite(firstActive.seekOrigTime) && Number.isFinite(firstActive.seekEditedTime));

console.log('extractive-summarizer.test.mjs: all assertions passed');
