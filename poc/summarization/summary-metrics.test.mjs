import assert from 'node:assert/strict';
import {
  extractVerifiableEntities,
  evaluateKeyFactCoverage,
  evaluateSummaryGrounding,
} from './summary-metrics.mjs';

const ents = extractVerifiableEntities('Ticket FR-214 keeps maxHeapMB <= 1024 on WASM under COOP.');
assert.ok(ents.includes('1024'));
assert.ok(ents.includes('fr-214'));
assert.ok(ents.includes('maxheapmb'));
assert.ok(ents.includes('wasm'));
assert.ok(ents.includes('coop'));

const sourceUnits = [
  { id: 'T0', source: 'transcript', start: 0, end: 10, text: 'We fixed memory leak in workerQueue by calling close().' },
  { id: 'O0', source: 'ocr', start: 10, end: 22, text: 'Ticket FR-214: maxHeapMB = 1024 before Friday.' },
];

const goldenFacts = [
  { id: 'f1', label: 'Fix memory leak', modality: 'transcript', patterns: ['memory leak', 'workerqueue'] },
  { id: 'f2', label: 'Ticket FR-214 limit 1024', modality: 'ocr', patterns: ['fr-214', '1024'] },
];

const goodSummary = {
  overview: 'We fixed memory leak in workerQueue; Ticket FR-214 maxHeapMB = 1024.',
  bullets: [
    {
      text: 'We fixed memory leak in workerQueue by calling close().',
      start: 0,
      end: 10,
      timestamp: [0, 10],
      source: 'transcript',
      evidenceRefs: [{ id: 'T0', source: 'transcript', start: 0, end: 10, quote: 'We fixed memory leak in workerQueue by calling close().' }],
    },
    {
      text: 'Ticket FR-214: maxHeapMB = 1024 before Friday.',
      start: 10,
      end: 22,
      timestamp: [10, 22],
      source: 'ocr',
      evidenceRefs: [{ id: 'O0', source: 'ocr', start: 10, end: 22, quote: 'Ticket FR-214: maxHeapMB = 1024 before Friday.' }],
    },
  ],
};

const goodAudit = evaluateSummaryGrounding(goodSummary, sourceUnits, 25, goldenFacts);
assert.equal(goodAudit.entityHallucinationRate, 0);
assert.equal(goodAudit.lexicalGroundingRate, 1);
assert.equal(goodAudit.timestampCoverageRate, 1);
assert.equal(goodAudit.monotonicTimestamps, true);
assert.equal(goodAudit.evidenceLinkRate, 1);
assert.equal(goodAudit.citationSupportRate, 1);
assert.equal(goodAudit.keyFactCoverage, 1);
assert.equal(goodAudit.ocrOnlyFactCoverage, 1);

const hallucinatedSummary = {
  overview: 'Budget approved at $50000 on Mars.',
  bullets: [
    {
      text: 'Assigned FR-999 to Alice with limit 2048.',
      start: 0,
      end: 10,
      timestamp: [0, 10],
      source: 'transcript',
      evidenceRefs: [],
    },
  ],
};
const badAudit = evaluateSummaryGrounding(hallucinatedSummary, sourceUnits, 25, goldenFacts);
assert.equal(badAudit.entityHallucinationRate, 1);
assert.equal(badAudit.evidenceLinkRate, 0);
assert.ok(badAudit.overviewUngroundedEntities.includes('50000'));
assert.equal(badAudit.keyFactCoverage, 0);

const kcov = evaluateKeyFactCoverage('Quorum is N/2 + 1 with p99 under 15 ms.', [
  { id: 'q', label: 'Quorum formula', modality: 'both', patterns: ['quorum', 'n/2 + 1'] },
  { id: 'p', label: 'Latency target', modality: 'ocr', patterns: ['p99', ['15 ms', '15ms']] },
]);
assert.equal(kcov.keyFactCoverage, 1);

console.log('summary-metrics.test.mjs: all assertions passed');
