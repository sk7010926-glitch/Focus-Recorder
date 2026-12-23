import assert from 'node:assert/strict';
import {
  analyzeAudioActivity,
  collapseRepetitionHallucination,
  sanitizeTranscriptionResult,
  originalTimeToEditedTime,
  editedTimeToOriginalTime,
  mapTranscriptToEditedTimeline,
} from './pipeline-guards.mjs';

// 1. Silence detection
const silentPcm = new Float32Array(16000 * 4);
const silActivity = analyzeAudioActivity(silentPcm, 16000);
assert.equal(silActivity.isSilent, true);

// 2. Speech + silence activity detection
const mixedPcm = new Float32Array(16000 * 10);
for (let i = 16000 * 1; i < 16000 * 3; i++) mixedPcm[i] = 0.08 * Math.sin(i * 0.1);
for (let i = 16000 * 7; i < 16000 * 9; i++) mixedPcm[i] = 0.08 * Math.sin(i * 0.1);
const speechActivity = analyzeAudioActivity(mixedPcm, 16000);
assert.equal(speechActivity.isSilent, false);

// 3. Sanitize non-speech markers, silence ghost hallucinations, repetition loops, and out-of-range/null timestamps
const sanitized = sanitizeTranscriptionResult(
  {
    text: '[BLANK_AUDIO] Hello world Thank you for watching Goodbye world yes yes yes yes yes yes',
    chunks: [
      { timestamp: [0, 0.5], text: '[BLANK_AUDIO]' },
      { timestamp: [1.0, 2.9], text: 'Hello world' },
      { timestamp: [4.2, 6.0], text: 'Thank you for watching.' },
      { timestamp: [7.0, 12.0], text: 'Goodbye world yes yes yes yes yes yes' },
      { timestamp: [9.2, null], text: 'trailing' },
    ],
  },
  10.0,
  speechActivity
);
assert.equal(sanitized.chunks.length, 2);
assert.deepEqual(sanitized.chunks[0], { timestamp: [1, 2.9], text: 'Hello world' });
assert.deepEqual(sanitized.chunks[1], { timestamp: [7, 10], text: 'Goodbye world yes' });
assert.equal(sanitized.guardStats.filteredNonSpeech, 1);
assert.equal(sanitized.guardStats.filteredSilentWindow, 1);
assert.equal(sanitized.guardStats.collapsedLoops, 1);

// 4. Repetition collapse helper
const rep = collapseRepetitionHallucination('in the past in the past in the past in the past in the past', 5);
assert.equal(rep.collapsed, true);
assert.equal(rep.text, 'in the past');

// 5. Edited-video seek mapping (matches Editor.jsx getActiveSegments / originalTimeToEditedTime / editedTimeToOriginalTime)
const clips = [
  { id: 'c1', startTime: 3, endTime: 12 },
  { id: 'c2', startTime: 19, endTime: 33 },
];
assert.equal(originalTimeToEditedTime(3, clips), 0);
assert.equal(originalTimeToEditedTime(7.5, clips), 4.5);
assert.equal(originalTimeToEditedTime(19, clips), 9);
assert.equal(originalTimeToEditedTime(25, clips), 15);
assert.equal(editedTimeToOriginalTime(4.5, clips), 7.5);
assert.equal(editedTimeToOriginalTime(15, clips), 25);

const mapped = mapTranscriptToEditedTimeline(
  [
    { timestamp: [0, 2.5], text: 'Cut head' },
    { timestamp: [2.5, 6.0], text: 'Partial head' },
    { timestamp: [7.0, 11.0], text: 'Fully kept first segment' },
    { timestamp: [13.0, 18.0], text: 'Deleted middle' },
    { timestamp: [20.0, 28.0], text: 'Fully kept second segment' },
  ],
  clips
);
assert.equal(mapped[0].status, 'trimmed');
assert.equal(mapped[0].seekOrigTime, null);
assert.equal(mapped[1].status, 'partial');
assert.equal(mapped[1].seekOrigTime, 3);
assert.equal(mapped[1].seekEditedTime, 0);
assert.equal(mapped[2].status, 'active');
assert.equal(mapped[2].seekOrigTime, 7);
assert.equal(mapped[2].seekEditedTime, 4);
assert.equal(mapped[3].status, 'trimmed');
assert.equal(mapped[4].status, 'active');
assert.equal(mapped[4].seekOrigTime, 20);
assert.equal(mapped[4].seekEditedTime, 10);

console.log('Pipeline guard & seek-mapping tests passed');
