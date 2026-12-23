import assert from 'node:assert/strict';
import {
  generateStructuredNotes,
  renderNotesMarkdown,
} from './notes-engine.mjs';
import { evaluateNotesQuality } from './notes-metrics.mjs';

// 1. Empty / blank edge case
const emptyRes = generateStructuredNotes({ transcriptChunks: [], ocrSegments: [], durationSec: 0 });
assert.equal(emptyRes.status, 'empty');
assert.deepEqual(emptyRes.topics, []);
assert.ok(emptyRes.markdownNotes.includes('No extractable speech'));

// 2. Multi-topic stitching, incomplete trailing transcript, repeated OCR & code preservation
const input = {
  durationSec: 240,
  transcriptChunks: [
    { timestamp: [0, 12], text: 'Welcome back everyone to the engineering workshop.' },
    { timestamp: [12, 24], text: 'First, backpressure means' },
    { timestamp: [24.5, 42], text: 'dropping stale frames when the worker queue reaches capacity.' },
    { timestamp: [42, 65], text: 'For example, a five-node buffer drops oldest frames under 4K spikes.' },
    { timestamp: [110, 145], text: 'Now let us examine cleanup guarantees and explicit termination.' },
    { timestamp: [145, 175], text: 'Notice calling close() reclaimed memory when tabs stay idle without' },
  ],
  ocrSegments: [
    { timestamp: [15, 50], rawText: 'Bounded Queue\nexport function pushFrame(q, f) { if (q.length >= 32) q.shift(); q.push(f); }' },
    { timestamp: [51, 80], rawText: 'Bounded Queue\nexport function pushFrame(q, f) { if (q.length >= 32) q.shift(); q.push(f); }' },
    { timestamp: [112, 165], rawText: 'Worker Cleanup Guarantees\nterminate() releases WASM linear memory' },
  ],
};

const notes = generateStructuredNotes(input, {
  clips: [{ startTime: 10, endTime: 160 }],
});

assert.equal(notes.status, 'ok');
assert.ok(notes.topics.length >= 2, `Expected >=2 topics, got ${notes.topics.length}`);
assert.ok(notes.collapsedDuplicates >= 1, 'Expected repeated OCR slide to collapse');
assert.ok(notes.warnings.some((w) => w.includes('incomplete')), 'Expected incomplete trailing warning');

// Verify code block preserved intact and stitched definition appears cleanly without invented words
const allCode = notes.topics.flatMap((t) => t.codeSnippets).map((c) => c.code).join('\n');
assert.ok(allCode.includes('pushFrame') && allCode.includes('q.shift()'));

const allDefs = notes.topics.flatMap((t) => t.definitions).map((d) => d.text).join(' ');
assert.ok(allDefs.includes('backpressure means dropping stale frames'));

const allExamples = notes.topics.flatMap((t) => t.examples).map((e) => e.text).join(' ');
assert.ok(allExamples.includes('five-node buffer'));

assert.ok(notes.editedTimeline && notes.editedTimeline.length === notes.flatItems.length);
assert.ok(renderNotesMarkdown(notes).includes('### Code Snippets'));

const quality = evaluateNotesQuality(notes, notes.summaryBaseline, notes.flatItems.length ? input.transcriptChunks.concat(input.ocrSegments.map((o) => ({ ...o, text: o.rawText }))) : [], 240);
assert.equal(quality.entityHallucinationRate, 0);
assert.equal(quality.timestampValidRate, 1);
assert.equal(quality.evidenceLinkRate, 1);
assert.equal(quality.citationSupportRate, 1);

console.log('notes-engine.test.mjs: all assertions passed');
