import {
  normalizeActiveSegments,
  originalTimeToEditedTime,
  editedTimeToOriginalTime,
  mapTranscriptToEditedTimeline,
} from './timelineMapper.js';
import { normalizeOcrText, cer } from './textMetrics.js';

export {
  normalizeActiveSegments,
  originalTimeToEditedTime,
  editedTimeToOriginalTime,
  mapTranscriptToEditedTimeline,
};

/**
 * Compute a compact 32x18 downsampled luma grid and mean frame luminance from an RGBA buffer.
 */
export function computeFrameSignature(rgba, width, height, gridW = 32, gridH = 18) {
  if (!rgba || width <= 0 || height <= 0) {
    throw new Error('Invalid frame dimensions for signature computation');
  }
  const signature = new Float32Array(gridW * gridH);
  const cellW = width / gridW;
  const cellH = height / gridH;
  const isRgba = rgba.length >= width * height * 4;

  let totalLuma = 0;
  for (let gy = 0; gy < gridH; gy += 1) {
    const y0 = Math.floor(gy * cellH);
    const y1 = Math.max(y0 + 1, Math.min(height, Math.floor((gy + 1) * cellH)));
    const yStep = Math.max(1, Math.floor((y1 - y0) / 4));

    for (let gx = 0; gx < gridW; gx += 1) {
      const x0 = Math.floor(gx * cellW);
      const x1 = Math.max(x0 + 1, Math.min(width, Math.floor((gx + 1) * cellW)));
      const xStep = Math.max(1, Math.floor((x1 - x0) / 4));

      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1; y += yStep) {
        const rowOffset = y * width;
        for (let x = x0; x < x1; x += xStep) {
          const idx = rowOffset + x;
          if (isRgba) {
            const p = idx * 4;
            sum += 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
          } else {
            sum += rgba[idx];
          }
          count += 1;
        }
      }
      const cellAvg = count > 0 ? sum / count : 0;
      signature[gy * gridW + gx] = cellAvg;
      totalLuma += cellAvg;
    }
  }

  return {
    signature,
    meanLuma: totalLuma / signature.length,
    gridW,
    gridH,
  };
}

/**
 * Compare two frame signatures to detect whether the frame changed meaningfully.
 * Uses both mean absolute difference (global shifts) and changed-cell ratio (localized text/slide edits).
 */
export function compareFrameSignatures(prevSig, currSig, options = {}) {
  const {
    blockDiffThreshold = 12,
    maxMad = 3.0,
    maxChangedRatio = 0.006,
  } = options;

  if (!prevSig || !currSig || prevSig.signature.length !== currSig.signature.length) {
    return {
      isDuplicate: false,
      mad: 255,
      changedBlocks: prevSig?.signature?.length ?? 0,
      changedRatio: 1,
      maxBlockDiff: 255,
    };
  }

  const a = prevSig.signature;
  const b = currSig.signature;
  const len = a.length;
  let absSum = 0;
  let changedBlocks = 0;
  let maxBlockDiff = 0;

  for (let i = 0; i < len; i += 1) {
    const diff = Math.abs(a[i] - b[i]);
    absSum += diff;
    if (diff > maxBlockDiff) maxBlockDiff = diff;
    if (diff >= blockDiffThreshold) changedBlocks += 1;
  }

  const mad = absSum / len;
  const changedRatio = changedBlocks / len;
  const isDuplicate = mad <= maxMad && changedRatio < maxChangedRatio;

  return {
    isDuplicate,
    mad,
    changedBlocks,
    changedRatio,
    maxBlockDiff,
  };
}

export function shouldInvertDarkTheme(meanLuma, lumaThreshold = 115) {
  return Number.isFinite(meanLuma) && meanLuma < lumaThreshold;
}

/**
 * Grayscale + optional dark-theme inversion + percentile contrast stretch in-place on RGBA buffer.
 * Tesseract 4/5 LSTM performs best on clean dark text over light grayscale background.
 */
export function preprocessRgbaInPlace(rgba, width, height, options = {}) {
  const {
    autoInvertDark = true,
    darkLumaThreshold = 115,
    contrastStretch = true,
  } = options;

  const pixelCount = width * height;
  if (!rgba || rgba.length < pixelCount * 4) {
    throw new Error('Invalid RGBA buffer length');
  }

  const luma = new Uint8Array(pixelCount);
  let lumaSum = 0;
  for (let i = 0; i < pixelCount; i += 1) {
    const p = i * 4;
    const y = Math.round(0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]);
    luma[i] = y;
    lumaSum += y;
  }

  const meanLuma = pixelCount > 0 ? lumaSum / pixelCount : 255;
  const inverted = autoInvertDark && shouldInvertDarkTheme(meanLuma, darkLumaThreshold);

  const hist = new Uint32Array(256);
  for (let i = 0; i < pixelCount; i += 1) {
    const val = inverted ? 255 - luma[i] : luma[i];
    luma[i] = val;
    hist[val] += 1;
  }

  let low = 0;
  let high = 255;
  if (contrastStretch && pixelCount > 0) {
    // Use extreme tails (0.05% / 99.95%) and guardrails so sparse dark text (<1% area)
    // on light multi-tone UI backgrounds is never clipped into background chrome.
    const lowTarget = Math.max(1, Math.floor(pixelCount * 0.0005));
    const highTarget = Math.min(pixelCount - 1, Math.floor(pixelCount * 0.9995));
    let acc = 0;
    for (let v = 0; v < 256; v += 1) {
      acc += hist[v];
      if (acc >= lowTarget) {
        low = v;
        break;
      }
    }
    acc = 0;
    for (let v = 255; v >= 0; v -= 1) {
      acc += hist[v];
      if (pixelCount - acc <= highTarget) {
        high = v;
        break;
      }
    }
    if (low > 85) low = 0;
    if (high < 170) high = 255;
  }

  const span = Math.max(16, high - low);
  for (let i = 0; i < pixelCount; i += 1) {
    let val = luma[i];
    if (contrastStretch && high > low + 16 && (low > 0 || high < 255)) {
      val = Math.max(0, Math.min(255, Math.round(((val - low) * 255) / span)));
    }
    const p = i * 4;
    rgba[p] = val;
    rgba[p + 1] = val;
    rgba[p + 2] = val;
    rgba[p + 3] = 255;
  }

  return {
    meanLuma,
    inverted,
    stretchLow: low,
    stretchHigh: high,
  };
}

/**
 * Determine effective upscale factor while bounding memory/latency on 4K frames.
 */
export function resolvePreprocessScale(width, height, options = {}) {
  const {
    upscale = 'auto',
    maxScaledWidth = 3840,
  } = options;

  let factor = 1;
  if (typeof upscale === 'number' && Number.isFinite(upscale) && upscale > 0) {
    factor = upscale;
  } else if (upscale === 'auto') {
    if (height > 0 && height < 900) {
      factor = 2;
    } else if (height >= 900 && height <= 1200) {
      factor = options.smallTextBoost ? 2 : 1.5;
    } else {
      factor = 1;
    }
  }

  if (width * factor > maxScaledWidth) {
    factor = Math.max(1, maxScaledWidth / width);
  }
  return factor;
}

/**
 * Browser canvas preprocessing: scales source canvas into a reusable work canvas and applies
 * dark-theme inversion + contrast stretch.
 */
export function preprocessFrameCanvas(sourceCanvas, targetCanvas, options = {}) {
  const { enabled = true } = options;
  const srcW = sourceCanvas.width;
  const srcH = sourceCanvas.height;

  if (!enabled) {
    targetCanvas.width = srcW;
    targetCanvas.height = srcH;
    const tCtx = targetCanvas.getContext('2d', { willReadFrequently: true });
    tCtx.drawImage(sourceCanvas, 0, 0);
    return { scale: 1, inverted: false, width: srcW, height: srcH, preprocessed: false };
  }

  const scale = resolvePreprocessScale(srcW, srcH, options);
  const dstW = Math.max(1, Math.round(srcW * scale));
  const dstH = Math.max(1, Math.round(srcH * scale));
  targetCanvas.width = dstW;
  targetCanvas.height = dstH;

  const tCtx = targetCanvas.getContext('2d', { willReadFrequently: true });
  tCtx.imageSmoothingEnabled = true;
  tCtx.imageSmoothingQuality = 'high';
  tCtx.drawImage(sourceCanvas, 0, 0, dstW, dstH);

  const imgData = tCtx.getImageData(0, 0, dstW, dstH);
  const stats = preprocessRgbaInPlace(imgData.data, dstW, dstH, options);
  tCtx.putImageData(imgData, 0, 0);

  return {
    scale,
    width: dstW,
    height: dstH,
    preprocessed: true,
    ...stats,
  };
}

const UI_CHROME_LINE_RE = /^(?:File\s+Edit\s+(?:Selection|View|Go|Run)\b.*|EXPLORER|OUTLINE|TIMELINE|PROBLEMS|OUTPUT|DEBUG\s+CONSOLE|TERMINAL|Ln\s+\d+,\s*Col\s+\d+.*)$/i;
const LEADING_BULLET_NOISE_RE = /^(?:[¢«»•·▪◦●○]+\s*|[+*]\s+(?=[A-Z0-9"'(]))/;

function repairUnambiguousCodeGlyphs(line) {
  return line
    .replace(/(?<=(?:<=|>=|===|!==|==|!=|<|>|=|\(|\[|,|:)\s*)[©@](?=\s|[;),.\]]|$)/g, '0')
    .replace(/[©@](?=\s*[;)\],])/g, '0');
}

function cleanLineWords(ln) {
  const words = Array.isArray(ln?.words) ? ln.words : null;
  if (!words || words.length === 0) return String(ln?.text ?? '').trim();

  // Preserve code/content tokens while dropping faint sidebar/border debris separated by huge gaps
  const kept = [];
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    const t = String(w?.text ?? '').trim();
    if (!t) continue;
    const conf = Number.isFinite(w?.confidence) ? w.confidence : 100;

    // Leading short sidebar fragment separated by >= 120px from a high-confidence main line
    if (kept.length === 0 && i + 1 < words.length) {
      const next = words[i + 1];
      const gap = (next?.bbox?.x0 ?? 0) - (w?.bbox?.x1 ?? 0);
      const nextConf = Number.isFinite(next?.confidence) ? next.confidence : 100;
      const isShortNonCode = t.length <= 4 && !/[{}();=[\]]/.test(t) && !/^(?:if|for|try|let|var)$/i.test(t);
      if (gap >= 100 && nextConf >= 75 && (conf < 86 || isShortNonCode)) {
        continue;
      }
    }

    if (conf < 32 && t.length <= 3 && !/[{}();=[\]0-9]/.test(t)) {
      continue;
    }
    kept.push(t);
  }
  return kept.join(' ').trim();
}

/**
 * Filter Tesseract desktop/IDE chrome artifacts, ultra-low-confidence gibberish,
 * and stray bullet glyphs while preserving multi-line structure and real code tokens.
 */
export function cleanRecognizedOcrText(dataOrText) {
  const hasLines = dataOrText && typeof dataOrText === 'object' && Array.isArray(dataOrText.lines) && dataOrText.lines.length > 0;
  const rawEntries = hasLines
    ? dataOrText.lines.map((ln) => ({
        text: cleanLineWords(ln),
        confidence: Number.isFinite(ln?.confidence) ? ln.confidence : 100,
      }))
    : String(typeof dataOrText === 'string' ? dataOrText : dataOrText?.text ?? '')
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map((line) => ({ text: line.trim(), confidence: 100 }));

  const outLines = [];
  for (const entry of rawEntries) {
    let line = entry.text.replace(/\s+/g, ' ').trim();
    if (!line) continue;

    // Preserve standalone closing braces/parens; drop low-confidence gibberish lines
    const isCodeDelimiter = /^[{}()[\];]+$/.test(line);
    if (!isCodeDelimiter && entry.confidence < 45) {
      continue;
    }

    if (UI_CHROME_LINE_RE.test(line)) {
      continue;
    }

    line = line.replace(LEADING_BULLET_NOISE_RE, '').trim();
    if (!line) continue;

    line = repairUnambiguousCodeGlyphs(line);

    // Drop pure non-alphanumeric symbol debris (unless valid code brace delimiter)
    if (!isCodeDelimiter && !/[A-Za-z0-9]/.test(line)) {
      continue;
    }

    outLines.push(line);
  }

  return outLines.join('\n').trim();
}

/**
 * Merge sequential frame OCR observations into finite, monotonic [start, end] segments.
 */
export function buildOcrSegments(frameObservations, totalDurationSec, options = {}) {
  const {
    sampleIntervalSec = 1.0,
    mergeMaxCer = 0.08,
    minChars = 2,
  } = options;

  const safeDuration = Number.isFinite(totalDurationSec) && totalDurationSec > 0 ? totalDurationSec : 0;
  const sorted = [...(frameObservations ?? [])]
    .filter((item) => Number.isFinite(item?.timestampSec) && item.timestampSec >= 0)
    .sort((a, b) => a.timestampSec - b.timestampSec);

  const segments = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const obs = sorted[i];
    const start = Math.min(obs.timestampSec, safeDuration || obs.timestampSec);
    const nextTs = i + 1 < sorted.length
      ? sorted[i + 1].timestampSec
      : Math.min(safeDuration || (start + sampleIntervalSec), start + sampleIntervalSec);
    const end = Math.max(start, Math.min(nextTs, safeDuration || nextTs));

    const rawClean = cleanRecognizedOcrText(obs.rawData ?? obs.text ?? '');
    const normText = normalizeOcrText(rawClean);
    if (normText.length < minChars) {
      continue;
    }

    const prev = segments[segments.length - 1];
    let shouldMerge = false;
    if (prev) {
      if (obs.isDuplicate && prev.text === normText) {
        shouldMerge = true;
      } else if (Math.abs(start - prev.end) <= sampleIntervalSec * 1.25) {
        const diff = cer(prev.text, normText);
        if (diff.charErrorRate !== null && diff.charErrorRate <= mergeMaxCer) {
          shouldMerge = true;
        }
      }
    }

    if (shouldMerge) {
      prev.end = Math.max(prev.end, end);
      prev.timestamp = [prev.start, prev.end];
      prev.frameCount += 1;
      if (obs.isDuplicate) prev.dedupFrames += 1;
    } else {
      segments.push({
        start,
        end,
        timestamp: [start, end],
        text: normText,
        rawText: rawClean,
        frameCount: 1,
        dedupFrames: obs.isDuplicate ? 1 : 0,
      });
    }
  }

  return segments;
}

export function verifySegmentTimestamps(segments, durationSec, toleranceSec = 0.5) {
  let prevStart = -1;
  let prevEnd = 0;
  const maxAllowed = durationSec + toleranceSec;
  const violations = [];

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const [s, e] = seg.timestamp ?? [seg.start, seg.end];
    if (!Number.isFinite(s) || !Number.isFinite(e)) {
      violations.push({ index: i, reason: 'non-finite timestamp', timestamp: [s, e] });
      continue;
    }
    if (s < 0 || e < s || e > maxAllowed) {
      violations.push({ index: i, reason: 'out of bounds', timestamp: [s, e], maxAllowed });
    }
    if (s < prevStart || s < prevEnd - 1e-6) {
      violations.push({ index: i, reason: 'non-monotonic', timestamp: [s, e], prevEnd });
    }
    prevStart = s;
    prevEnd = e;
  }

  return {
    valid: violations.length === 0,
    segmentCount: segments.length,
    violations,
  };
}
