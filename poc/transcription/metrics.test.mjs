import assert from 'node:assert/strict';
import { tokens, wer } from './metrics.mjs';

assert.deepEqual(tokens('தமிழ் பேசும்'), ['தமிழ்', 'பேசும்']);
assert.deepEqual(tokens('கொடி'), tokens('கொ‌டி')); // decomposed vowel and zero-width joiner
assert.equal(wer('தமிழ் பேசும்', 'தமிழ் பேசும்').wordErrorRate, 0);
assert.equal(wer('கொடி', 'கொ‌டி').wordErrorRate, 0);
assert.equal(wer('Hello, world!', 'hello world').wordErrorRate, 0);
assert.equal(wer('one two', 'one three').wordErrorRate, 0.5);
console.log('WER normalization regression tests passed');
