import assert from 'node:assert/strict';
import {
  normalizeOcrText,
  cer,
  wer,
  codeTokens,
  codeWer,
  evaluateOcrAccuracy,
} from './ocr-metrics.mjs';

assert.equal(normalizeOcrText('  Hello \r\n\t world\u200B!  '), 'Hello world!');

const exactCer = cer('FocusRecorder OCR PoC', 'FocusRecorder OCR PoC');
assert.equal(exactCer.editDistance, 0);
assert.equal(exactCer.charErrorRate, 0);

const oneCharOff = cer('Hello world', 'Hello w0rld');
assert.equal(oneCharOff.referenceChars, 11);
assert.equal(oneCharOff.editDistance, 1);
assert.ok(Math.abs(oneCharOff.charErrorRate - 1 / 11) < 1e-9);

const emptyRef = cer('', 'noise');
assert.equal(emptyRef.referenceChars, 0);
assert.equal(emptyRef.charErrorRate, null);

const proseWer = wer('Quarterly architecture review: slides & benchmarks.', 'Quarterly architecture review slides benchmarks');
assert.equal(proseWer.wordErrorRate, 0);

const toks = codeTokens('const sum = (a, b) => a + b;');
assert.deepEqual(toks, ['const', 'sum', '=', '(', 'a', ',', 'b', ')', '=', '>', 'a', '+', 'b', ';']);

const codeExact = codeWer('if (ready) { return true; }', 'if (ready) { return true; }');
assert.equal(codeExact.wordErrorRate, 0);

const codeOneMissedBrace = codeWer('if (ready) { return true; }', 'if (ready) return true; }');
assert.equal(codeOneMissedBrace.editDistance, 1);
assert.ok(codeOneMissedBrace.wordErrorRate > 0 && codeOneMissedBrace.wordErrorRate < 0.2);

const combo = evaluateOcrAccuracy('export const version = 2;', 'export const version = 2;');
assert.equal(combo.cer.charErrorRate, 0);
assert.equal(combo.wer.wordErrorRate, 0);
assert.equal(combo.codeWer.wordErrorRate, 0);

console.log('ocr-metrics.test.mjs: all assertions passed');
