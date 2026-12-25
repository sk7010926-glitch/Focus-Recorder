import fs from 'node:fs';
import { wer } from './metrics.mjs';

const source = process.argv[2];
if (!source) throw new Error('Usage: node rescore.mjs <browser-report.json> [output.json]');
const input = JSON.parse(fs.readFileSync(source, 'utf8'));
const rescored = input.runs.map(run => ({
  language: run.language,
  backend: run.backend,
  file: run.file.name,
  originalWer: run.accuracy?.wordErrorRate ?? null,
  correctedWer: wer(run.reference, run.result?.text ?? '').wordErrorRate,
  rtf: run.realTimeFactor,
}));
const output = process.argv[3];
if (output) fs.writeFileSync(output, JSON.stringify({ source, normalization: 'NFC, preserve Unicode marks, remove zero-width format characters, case fold, strip punctuation', runs: rescored }, null, 2));
for (const run of rescored) console.log(run.language, run.backend, run.file, run.originalWer.toFixed(3), run.correctedWer.toFixed(3));
