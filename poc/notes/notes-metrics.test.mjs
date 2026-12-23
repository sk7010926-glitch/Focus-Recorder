import assert from 'node:assert/strict';
import { evaluateNotesQuality } from './notes-metrics.mjs';

const sourceUnits = [
  { id: 'T#0', source: 'transcript', start: 0, end: 25, text: 'Quorum Q requires strictly more than half of cluster nodes.' },
  { id: 'O#0', source: 'ocr', start: 5, end: 30, text: 'export function quorum(n) { return Math.floor(n / 2) + 1; }' },
];

const goodNotes = {
  topics: [
    {
      index: 1,
      heading: 'Quorum consensus rule',
      start: 0,
      end: 30,
      definitions: [
        {
          text: 'Quorum Q requires strictly more than half of cluster nodes.',
          start: 0,
          end: 25,
          timestamp: [0, 25],
          evidenceRefs: [{ id: 'T#0', source: 'transcript', start: 0, end: 25, quote: sourceUnits[0].text }],
        },
      ],
      keyPoints: [],
      examples: [],
      codeSnippets: [
        {
          text: 'export function quorum(n) { return Math.floor(n / 2) + 1; }',
          code: 'export function quorum(n) { return Math.floor(n / 2) + 1; }',
          start: 5,
          end: 30,
          timestamp: [5, 30],
          evidenceRefs: [{ id: 'O#0', source: 'ocr', start: 5, end: 30, quote: sourceUnits[1].text }],
        },
      ],
    },
  ],
};

const summaryBaseline = {
  overview: 'Quorum overview.',
  bullets: [{ text: 'Quorum Q requires strictly more than half of cluster nodes.' }],
};

const metrics = evaluateNotesQuality(goodNotes, summaryBaseline, sourceUnits, 35, {
  expectedTopicStarts: [0],
  expectedCodeSnippets: ['export function quorum(n) { return Math.floor(n / 2) + 1; }'],
  goldenFacts: [
    { id: 'q_def', modality: 'transcript', patterns: ['quorum', 'half'] },
    { id: 'q_code', modality: 'ocr', patterns: ['math.floor', 'quorum'] },
  ],
});

assert.equal(metrics.entityHallucinationRate, 0);
assert.equal(metrics.lexicalGroundingRate, 1);
assert.equal(metrics.timestampValidRate, 1);
assert.equal(metrics.evidenceLinkRate, 1);
assert.equal(metrics.citationSupportRate, 1);
assert.equal(metrics.codeTokenPreservation, 1);
assert.equal(metrics.topicBoundaryRecall, 1);
assert.equal(metrics.factCoverage, 1);
assert.equal(metrics.summaryFactCoverage, 0.5);
assert.equal(metrics.factCoverageGainOverSummary, 0.5);
assert.deepEqual(metrics.distinctStructuredGain.factsAddedBeyondSummary, ['q_code']);

// Hallucinated heading or bullet should register > 0 hallucination
const badNotes = {
  topics: [{
    index: 1,
    heading: 'Server budget $9999',
    start: 0,
    end: 10,
    definitions: [],
    keyPoints: [{ text: 'Migrated to MongoDB 88.', start: 0, end: 10, timestamp: [0, 10], evidenceRefs: [] }],
    examples: [],
    codeSnippets: [],
  }],
};
const badMetrics = evaluateNotesQuality(badNotes, null, sourceUnits, 35);
assert.ok(badMetrics.entityHallucinationRate > 0);
assert.equal(badMetrics.evidenceLinkRate, 0);

console.log('notes-metrics.test.mjs: all assertions passed');
