import assert from 'node:assert/strict';
import {
  computeFrameSignature,
  compareFrameSignatures,
  shouldInvertDarkTheme,
  preprocessRgbaInPlace,
  resolvePreprocessScale,
  buildOcrSegments,
  verifySegmentTimestamps,
  mapTranscriptToEditedTimeline,
} from './ocr-pipeline.mjs';

function makeSolidFrame(w, h, r, g, b) {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    const p = i * 4;
    buf[p] = r;
    buf[p + 1] = g;
    buf[p + 2] = b;
    buf[p + 3] = 255;
  }
  return buf;
}

function paintRect(buf, w, h, rx, ry, rw, rh, r, g, b) {
  for (let y = ry; y < Math.min(h, ry + rh); y += 1) {
    for (let x = rx; x < Math.min(w, rx + rw); x += 1) {
      const p = (y * w + x) * 4;
      buf[p] = r;
      buf[p + 1] = g;
      buf[p + 2] = b;
    }
  }
}

// 1. Duplicate frame detection: identical & micro compression jitter vs subtle text band change
const w = 1920;
const h = 1080;
const baseSlide = makeSolidFrame(w, h, 245, 245, 245);
paintRect(baseSlide, w, h, 100, 120, 900, 80, 20, 20, 20);

const sigBase = computeFrameSignature(baseSlide, w, h);
assert.equal(shouldInvertDarkTheme(sigBase.meanLuma), false);

const jitterSlide = new Uint8ClampedArray(baseSlide);
for (let i = 0; i < jitterSlide.length; i += 4) {
  jitterSlide[i] = Math.max(0, Math.min(255, jitterSlide[i] + ((i % 3) - 1)));
}
const sigJitter = computeFrameSignature(jitterSlide, w, h);
const dupCheck = compareFrameSignatures(sigBase, sigJitter);
assert.equal(dupCheck.isDuplicate, true);

// Single added line spanning ~8 cells should NOT be treated as duplicate
const editedSlide = new Uint8ClampedArray(baseSlide);
paintRect(editedSlide, w, h, 120, 420, 720, 32, 15, 15, 15);
const sigEdited = computeFrameSignature(editedSlide, w, h);
const changeCheck = compareFrameSignatures(sigBase, sigEdited);
assert.equal(changeCheck.isDuplicate, false);
assert.ok(changeCheck.changedBlocks >= 4);

// 2. Dark theme detection & inversion + contrast stretch
const darkBuf = makeSolidFrame(320, 180, 25, 28, 34);
paintRect(darkBuf, 320, 180, 40, 40, 160, 24, 180, 195, 210);
const darkSig = computeFrameSignature(darkBuf, 320, 180);
assert.equal(shouldInvertDarkTheme(darkSig.meanLuma), true);

const ppStats = preprocessRgbaInPlace(darkBuf, 320, 180);
assert.equal(ppStats.inverted, true);
// Background should now be near white (>240) and bright text should now be dark (<30)
assert.ok(darkBuf[0] > 235);
const textOffset = (48 * 320 + 60) * 4;
assert.ok(darkBuf[textOffset] < 25);

// 2b. Sparse dark text (<0.5%) on dual-tone light UI background (#ffffff outer + #f3f4f6 chrome)
const sparseLightBuf = makeSolidFrame(320, 180, 255, 255, 255);
paintRect(sparseLightBuf, 320, 180, 20, 20, 280, 140, 243, 244, 246);
paintRect(sparseLightBuf, 320, 180, 40, 40, 40, 2, 31, 35, 40);
const sparseStats = preprocessRgbaInPlace(sparseLightBuf, 320, 180);
assert.equal(sparseStats.inverted, false);
const chromePixel = sparseLightBuf[(25 * 320 + 25) * 4];
const sparseInkPixel = sparseLightBuf[(40 * 320 + 50) * 4];
assert.ok(chromePixel > 220, `Expected light chrome > 220, got ${chromePixel}`);
assert.ok(sparseInkPixel < 60, `Expected dark ink < 60, got ${sparseInkPixel}`);

// 3. Scale resolution bounds (upscales 720p, keeps 4K at 1x, supports 1080p smallTextBoost)
assert.equal(resolvePreprocessScale(1280, 720, { upscale: 'auto' }), 2);
assert.equal(resolvePreprocessScale(1920, 1080, { upscale: 'auto' }), 1);
assert.equal(resolvePreprocessScale(1920, 1080, { upscale: 'auto', smallTextBoost: true }), 2);
assert.equal(resolvePreprocessScale(3840, 2160, { upscale: 'auto', smallTextBoost: true }), 1);

// 4. Segment merging, blank suppression, monotonic check & edited timeline seek mapping
const observations = [
  { timestampSec: 0, text: 'Slide One Overview', isDuplicate: false },
  { timestampSec: 1, text: 'Slide One Overview', isDuplicate: true },
  { timestampSec: 2, text: 'Slide One Overview', isDuplicate: true },
  { timestampSec: 3, text: 'Slide Two Architecture', isDuplicate: false },
  { timestampSec: 4, text: 'Slide Two Architecture', isDuplicate: true },
  { timestampSec: 5, text: '   ', isDuplicate: false },
];
const segs = buildOcrSegments(observations, 6.0, { sampleIntervalSec: 1.0 });
assert.equal(segs.length, 2);
assert.deepEqual(segs[0].timestamp, [0, 3]);
assert.equal(segs[0].frameCount, 3);
assert.equal(segs[0].dedupFrames, 2);
assert.deepEqual(segs[1].timestamp, [3, 5]);

const tsAudit = verifySegmentTimestamps(segs, 6.0);
assert.equal(tsAudit.valid, true);
assert.deepEqual(tsAudit.violations, []);

// Blank video produces empty array cleanly
assert.deepEqual(buildOcrSegments([{ timestampSec: 0, text: '', isDuplicate: false }], 4.0), []);

// Edited timeline seek mapping reuse
const clips = [{ startTime: 2, endTime: 5 }];
const mapped = mapTranscriptToEditedTimeline(segs, clips);
assert.equal(mapped.length, 2);
assert.equal(mapped[0].status, 'partial');
assert.equal(mapped[0].seekOrigTime, 2);
assert.equal(mapped[1].status, 'active');
assert.equal(mapped[1].seekOrigTime, 3);
assert.equal(mapped[1].seekEditedTime, 1);

console.log('ocr-pipeline.test.mjs: all assertions passed');
