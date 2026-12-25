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

const UI_CHROME_LINE_RE = /^(?:File\s+Edit\s+(?:Selection|View|Go|Run)\b.*|EXPLORER|OUTLINE|TIMELINE|PROBLEMS|OUTPUT|DEBUG\s+CONSOLE|TERMINAL|Ln\s+\d+,\s*Col\s+\d+.*|REC\s+\d{2}:\d{2}(?::\d{2})?.*|(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[a-z0-9/_-]{6,}.*|<\/>\s*(?:Python|JavaScript|TypeScript|Java|Bash|HTML|CSS|JSON)\b.*(?:Run|Copy)?|[Il1|\d]{1,3}(?:-\d{1,4})+)$/i;
const LEADING_BULLET_NOISE_RE = /^(?:[¢«»•·▪◦●○]+\s*|[+*]\s+(?=[A-Z0-9"'(]))/;
const SIMPLE_CODE_INDENT_RE = /^\s*(?:export|import|function|class|const|let|var|def|for|while|if|elif|else|try|except|finally|with|return|print\s*\(|console\.|await\b|[{}()[\];]+$|[A-Za-z_$][\w$.]*\([^)]*\)\s*;?$|[A-Za-z_$][\w$.]*\s*=)/;

function repairUnambiguousCodeGlyphs(line) {
  return line
    .replace(/(?<=(?:<=|>=|===|!==|==|!=|<|>|=|\(|\[|,|:)\s*)[©@](?=\s|[;),.\]]|$)/g, '0')
    .replace(/[©@](?=\s*[;)\],])/g, '0');
}

function cleanLineWords(ln) {
  const words = Array.isArray(ln?.words) ? ln.words : null;
  if (!words || words.length === 0) {
    return {
      text: String(ln?.text ?? '').trim(),
      x0: Number.isFinite(ln?.bbox?.x0) ? ln.bbox.x0 : null,
      avgConf: Number.isFinite(ln?.confidence) ? ln.confidence : 100,
    };
  }

  // Group words into horizontal clusters separated by large gaps (>= 95px)
  // so stray sidebar/webcam edge debris is dropped cleanly while multi-column tables stay intact.
  const clusters = [];
  let curCluster = [words[0]];
  for (let i = 1; i < words.length; i += 1) {
    const prev = words[i - 1];
    const curr = words[i];
    const gap = (curr?.bbox?.x0 ?? 0) - (prev?.bbox?.x1 ?? 0);
    if (gap >= 95) {
      clusters.push(curCluster);
      curCluster = [curr];
    } else {
      curCluster.push(curr);
    }
  }
  clusters.push(curCluster);

  const keptClusters = [];
  for (let idx = 0; idx < clusters.length; idx += 1) {
    const cl = clusters[idx];
    const tokensText = [];
    let confSum = 0;
    for (const w of cl) {
      const t = String(w?.text ?? '').trim();
      if (!t) continue;
      const wc = Number.isFinite(w?.confidence) ? w.confidence : 100;
      if (wc < 32 && t.length <= 3 && !/[{}();=[\]0-9:]/.test(t)) continue;
      tokensText.push(t);
      confSum += wc;
    }
    if (tokensText.length === 0) continue;
    const joined = tokensText.join(' ').trim();
    const clConf = confSum / tokensText.length;

    // Drop isolated edge debris clusters (e.g. webcam/scrollbar edge icons beside real content)
    if (clusters.length > 1) {
      const isEdge = idx === 0 || idx === clusters.length - 1;
      const isTinyNoise = tokensText.length <= 2 && joined.length <= 4 && !/[{}();=[\]]/.test(joined) && !/^\d{2}:\d{2}$/.test(joined);
      const isLowConfTail = idx === clusters.length - 1 && clConf < 68 && !/[A-Za-z]{4,}/.test(joined);
      if ((isEdge && isTinyNoise && clConf < 85) || isLowConfTail) {
        continue;
      }
    }
    keptClusters.push({
      text: joined,
      x0: cl[0]?.bbox?.x0 ?? null,
      conf: clConf,
    });
  }

  return {
    text: keptClusters.map((c) => c.text).join('  ').trim(),
    x0: keptClusters[0]?.x0 ?? null,
    avgConf: keptClusters.length
      ? keptClusters.reduce((s, c) => s + c.conf, 0) / keptClusters.length
      : (Number.isFinite(ln?.confidence) ? ln.confidence : 100),
  };
}

/**
 * Filter Tesseract desktop/IDE chrome artifacts, ultra-low-confidence gibberish,
 * and stray bullet glyphs while preserving multi-line structure, indentation, and real code tokens.
 */
export function cleanRecognizedOcrText(dataOrText, options = {}) {
  const { isScrolling = false, roiHeight = 0 } = options;
  const hasLines = dataOrText && typeof dataOrText === 'object' && Array.isArray(dataOrText.lines) && dataOrText.lines.length > 0;
  const rawEntries = hasLines
    ? dataOrText.lines.map((ln) => {
        const cleaned = cleanLineWords(ln);
        return {
          text: cleaned.text,
          x0: cleaned.x0,
          y0: Number.isFinite(ln?.bbox?.y0) ? ln.bbox.y0 : null,
          wordCount: Array.isArray(ln?.words) ? ln.words.length : cleaned.text.split(/\s+/).filter(Boolean).length,
          confidence: Number.isFinite(ln?.confidence) ? Math.max(ln.confidence, cleaned.avgConf * 0.9) : cleaned.avgConf,
        };
      })
    : String(typeof dataOrText === 'string' ? dataOrText : dataOrText?.text ?? '')
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map((line) => ({ text: line.trim(), x0: null, y0: null, wordCount: line.trim().split(/\s+/).filter(Boolean).length, confidence: 100 }));

  const filtered = [];
  for (const entry of rawEntries) {
    let line = entry.text.replace(/\s+/g, ' ').trim();
    if (!line) continue;

    const isCodeDelimiter = /^[{}()[\];]+$/.test(line);
    if (isCodeDelimiter && !filtered.some((f) => f.isCode)) {
      continue;
    }
    if (!isCodeDelimiter && entry.confidence < 45) {
      continue;
    }

    // On scrolling webpages, skip translucent/floating bottom-bar UI chrome & partially occluded low-conf edge lines
    if (isScrolling && roiHeight > 0 && entry.y0 != null && entry.y0 >= roiHeight * 0.80) {
      if (entry.confidence < 78 || (!isCodeDelimiter && entry.wordCount <= 3 && !SIMPLE_CODE_INDENT_RE.test(line))) {
        continue;
      }
    }

    if (UI_CHROME_LINE_RE.test(line)) {
      continue;
    }

    // Strip trailing isolated bracket/symbol noise caused by UI borders & icons on non-code lines
    if (!SIMPLE_CODE_INDENT_RE.test(line)) {
      line = line
        .replace(/\s+[=~\-*+]{2,}$/, '')
        .replace(/\s+[)\]]+$/, '')
        .trim();
    }
    line = line.replace(LEADING_BULLET_NOISE_RE, '').trim();
    if (!line) continue;

    line = repairUnambiguousCodeGlyphs(line);

    if (!isCodeDelimiter && !/[A-Za-z0-9]/.test(line)) {
      continue;
    }

    filtered.push({
      text: line,
      x0: entry.x0,
      isCode: isCodeDelimiter || SIMPLE_CODE_INDENT_RE.test(line),
    });
  }

  // Reconstruct 4-space indentation for contiguous code blocks using Tesseract word x0 offsets
  const outLines = [];
  for (let i = 0; i < filtered.length; i += 1) {
    const cur = filtered[i];
    if (!cur.isCode || cur.x0 == null) {
      outLines.push(cur.text);
      continue;
    }
    // Find contiguous code run boundaries to determine block base left margin
    let start = i;
    while (start > 0 && filtered[start - 1].isCode) start -= 1;
    let end = i;
    while (end + 1 < filtered.length && filtered[end + 1].isCode) end += 1;
    let minX = cur.x0;
    for (let k = start; k <= end; k += 1) {
      if (filtered[k].x0 != null && filtered[k].x0 < minX) minX = filtered[k].x0;
    }
    const delta = cur.x0 - minX;
    const indentLevels = delta >= 18 ? Math.min(4, Math.max(1, Math.round(delta / 36))) : 0;
    outLines.push(`${'    '.repeat(indentLevels)}${cur.text}`);
  }

  return outLines.join('\n').trim();
}

/**
 * Compute lightweight 192x108 luminance + chroma maps from an RGBA buffer for layout & motion analysis.
 */
export function computeThumbFeatures(rgba, thumbW = 192, thumbH = 108) {
  const len = thumbW * thumbH;
  const luma = new Float32Array(len);
  const chroma = new Float32Array(len);
  for (let i = 0; i < len; i += 1) {
    const p = i * 4;
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    luma[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    chroma[i] = Math.max(Math.abs(r - g), Math.abs(g - b), Math.abs(r - b));
  }
  return { luma, chroma, thumbW, thumbH };
}

/**
 * Automatically detect screen layout regions across sampled frames:
 * - Corner webcam PiP overlay (continuous live motion / camera chroma)
 * - Scrolling vs discrete slide transitions
 * - Static left/right navigation sidebars and top browser chrome when main region scrolls
 * Respects optional user-selected region overrides ("auto" | "center" | "full" | "custom").
 */
export function analyzeVideoLayout(frames, videoW, videoH, options = {}) {
  const { regionMode = 'auto', customRegion = null } = options;
  const fullRoi = { x: 0, y: 0, w: videoW, h: videoH };

  if (regionMode === 'full') {
    return {
      regionMode,
      roi: fullRoi,
      pipMask: null,
      isScrolling: false,
      activeTransitions: 0,
    };
  }

  if (
    regionMode === 'custom' &&
    customRegion &&
    Number.isFinite(customRegion.wPct) &&
    Number.isFinite(customRegion.hPct) &&
    customRegion.wPct >= 0.08 &&
    customRegion.hPct >= 0.08
  ) {
    const x = Math.max(0, Math.min(videoW - 32, Math.round((customRegion.xPct ?? 0) * videoW)));
    const y = Math.max(0, Math.min(videoH - 32, Math.round((customRegion.yPct ?? 0) * videoH)));
    const w = Math.max(32, Math.min(videoW - x, Math.round(customRegion.wPct * videoW)));
    const h = Math.max(32, Math.min(videoH - y, Math.round(customRegion.hPct * videoH)));
    return {
      regionMode,
      roi: { x, y, w, h },
      pipMask: null,
      isScrolling: false,
      activeTransitions: 0,
    };
  }

  if (regionMode === 'center') {
    const x = Math.round(videoW * 0.22);
    const y = Math.round(videoH * 0.11);
    const w = Math.round(videoW * 0.56);
    const h = Math.round(videoH * 0.78);
    return {
      regionMode,
      roi: { x, y, w, h },
      pipMask: null,
      isScrolling: true,
      activeTransitions: 0,
    };
  }

  if (!Array.isArray(frames) || frames.length < 2) {
    return {
      regionMode: 'auto',
      roi: fullRoi,
      pipMask: null,
      isScrolling: false,
      activeTransitions: 0,
    };
  }

  const { thumbW, thumbH } = frames[0];
  const pairs = frames.length - 1;
  const motionAvg = new Float32Array(thumbW * thumbH);
  const microFreq = new Float32Array(thumbW * thumbH);
  const staticMicroFreq = new Float32Array(thumbW * thumbH);

  // Measure center motion per pair to detect both scrolling bursts and stationary pauses
  const centerPairDiffs = [];
  for (let f = 1; f < frames.length; f += 1) {
    const a = frames[f - 1].luma;
    const b = frames[f].luma;
    let cSum = 0;
    let cCnt = 0;
    for (let y = Math.floor(thumbH * 0.16); y < Math.floor(thumbH * 0.84); y += 1) {
      for (let x = Math.floor(thumbW * 0.28); x < Math.floor(thumbW * 0.62); x += 1) {
        cSum += Math.abs(a[y * thumbW + x] - b[y * thumbW + x]);
        cCnt += 1;
      }
    }
    const cDiff = cSum / Math.max(1, cCnt);
    centerPairDiffs.push(cDiff);
    for (let i = 0; i < a.length; i += 1) {
      const d = Math.abs(a[i] - b[i]);
      motionAvg[i] += d / pairs;
      if (d >= 1.8) microFreq[i] += 1 / pairs;
    }
  }

  const activeTransitions = centerPairDiffs.filter((d) => d >= 3.5).length;
  const staticCenterPairs = centerPairDiffs.map((d) => d < 1.5);
  const staticPairCount = staticCenterPairs.filter(Boolean).length;
  if (staticPairCount > 0) {
    for (let f = 1; f < frames.length; f += 1) {
      if (!staticCenterPairs[f - 1]) continue;
      const a = frames[f - 1].luma;
      const b = frames[f].luma;
      for (let i = 0; i < a.length; i += 1) {
        if (Math.abs(a[i] - b[i]) >= 1.5) staticMicroFreq[i] += 1 / staticPairCount;
      }
    }
  }

  // 1. Corner Webcam PiP Overlay detection
  let pipMask = null;
  if (frames.length >= 4) {
    const corners = [
      { name: 'bottom-right', x0: 0.64, y0: 0.62, x1: 0.99, y1: 0.99 },
      { name: 'bottom-left', x0: 0.01, y0: 0.62, x1: 0.36, y1: 0.99 },
      { name: 'top-right', x0: 0.64, y0: 0.08, x1: 0.99, y1: 0.42 },
    ];
    for (const c of corners) {
      const cx0 = Math.floor(c.x0 * thumbW);
      const cx1 = Math.floor(c.x1 * thumbW);
      const cy0 = Math.floor(c.y0 * thumbH);
      const cy1 = Math.floor(c.y1 * thumbH);

      let activeCells = 0;
      let totalCells = 0;
      let chromaCells = 0;
      for (let y = cy0; y < cy1; y += 1) {
        for (let x = cx0; x < cx1; x += 1) {
          const idx = y * thumbW + x;
          if (microFreq[idx] >= 0.45) activeCells += 1;
          if (frames[0].chroma[idx] >= 10) chromaCells += 1;
          totalCells += 1;
        }
      }

      // Check isolated motion when main center is stationary
      let isolatedPairs = 0;
      for (let f = 1; f < frames.length; f += 1) {
        if (!staticCenterPairs[f - 1]) continue;
        let sum = 0;
        let cnt = 0;
        for (let y = cy0; y < cy1; y += 1) {
          for (let x = cx0; x < cx1; x += 1) {
            sum += Math.abs(frames[f].luma[y * thumbW + x] - frames[f - 1].luma[y * thumbW + x]);
            cnt += 1;
          }
        }
        if (sum / Math.max(1, cnt) >= 1.6) isolatedPairs += 1;
      }

      const activeRatio = activeCells / Math.max(1, totalCells);
      const chromaRatio = chromaCells / Math.max(1, totalCells);
      if ((isolatedPairs >= 2 && activeRatio >= 0.22) || (activeRatio >= 0.42 && chromaRatio >= 0.22)) {
        // Compute tight bounding box using stationary-frame PiP motion first so nearby scrolled text is never clipped
        const freqSource = staticPairCount >= 2 ? staticMicroFreq : microFreq;
        const freqMin = staticPairCount >= 2 ? 0.35 : 0.62;
        let minAx = cx1;
        let maxAx = cx0;
        let minAy = cy1;
        let maxAy = cy0;
        for (let y = cy0; y < cy1; y += 1) {
          for (let x = cx0; x < cx1; x += 1) {
            if (freqSource[y * thumbW + x] >= freqMin) {
              if (x < minAx) minAx = x;
              if (x > maxAx) maxAx = x;
              if (y < minAy) minAy = y;
              if (y > maxAy) maxAy = y;
            }
          }
        }
        const padPx = 6;
        const bx = Math.max(Math.round(c.x0 * videoW), Math.round((minAx / thumbW) * videoW) - padPx);
        const by = Math.max(Math.round(c.y0 * videoH), Math.round((minAy / thumbH) * videoH) - padPx);
        const bx1 = Math.min(videoW, Math.round(((maxAx + 1) / thumbW) * videoW) + padPx);
        const by1 = Math.min(videoH, Math.round(((maxAy + 1) / thumbH) * videoH) + padPx);
        pipMask = {
          name: c.name,
          x: bx,
          y: by,
          w: Math.max(64, bx1 - bx),
          h: Math.max(64, by1 - by),
        };
        break;
      }
    }
  }

  // 2. Scroll vs static-slide detection + static sidebar/chrome stripping
  const colMotion = new Float32Array(thumbW);
  for (let x = 0; x < thumbW; x += 1) {
    let sum = 0;
    let cnt = 0;
    for (let y = Math.floor(thumbH * 0.16); y < Math.floor(thumbH * 0.84); y += 1) {
      sum += motionAvg[y * thumbW + x];
      cnt += 1;
    }
    colMotion[x] = sum / Math.max(1, cnt);
  }
  let centerMotion = 0;
  let centerCols = 0;
  for (let x = Math.floor(thumbW * 0.28); x < Math.floor(thumbW * 0.72); x += 1) {
    centerMotion += colMotion[x];
    centerCols += 1;
  }
  centerMotion /= Math.max(1, centerCols);
  const isScrolling = activeTransitions >= 4 && centerMotion >= 2.2;

  let roiX = 0;
  let roiY = 0;
  let roiRight = videoW;
  let roiBottom = videoH;

  if (isScrolling) {
    // Upper non-corner colMotion prevents bottom-right webcam PiP from masking out a static empty right margin
    const upperColMotion = new Float32Array(thumbW);
    for (let x = 0; x < thumbW; x += 1) {
      let sum = 0;
      let cnt = 0;
      for (let y = Math.floor(thumbH * 0.16); y < Math.floor(thumbH * 0.58); y += 1) {
        sum += motionAvg[y * thumbW + x];
        cnt += 1;
      }
      upperColMotion[x] = sum / Math.max(1, cnt);
    }

    let leftEnd = 0;
    for (let x = 0; x < Math.floor(thumbW * 0.29); x += 1) {
      if (upperColMotion[x] <= 1.8) leftEnd = x;
      else break;
    }
    if (leftEnd >= Math.floor(thumbW * 0.13)) {
      roiX = Math.round(((leftEnd + 2) / thumbW) * videoW);
    }

    let rightStart = thumbW;
    for (let x = thumbW - 1; x >= Math.floor(thumbW * 0.68); x -= 1) {
      if (upperColMotion[x] <= 1.5) rightStart = x;
      else break;
    }
    if (rightStart <= Math.floor(thumbW * 0.88)) {
      roiRight = Math.min(videoW, Math.round(((rightStart + 2) / thumbW) * videoW));
    }

    const rowMotion = new Float32Array(thumbH);
    const txStart = Math.floor((roiX / videoW) * thumbW);
    const txEnd = pipMask && pipMask.name.endsWith('right')
      ? Math.floor((pipMask.x / videoW) * thumbW)
      : Math.floor(thumbW * 0.88);
    for (let y = 0; y < thumbH; y += 1) {
      let sum = 0;
      let cnt = 0;
      for (let x = txStart; x < txEnd; x += 1) {
        sum += motionAvg[y * thumbW + x];
        cnt += 1;
      }
      rowMotion[y] = sum / Math.max(1, cnt);
    }

    let topEnd = 0;
    for (let y = 0; y < Math.floor(thumbH * 0.14); y += 1) {
      if (rowMotion[y] <= 1.8) topEnd = y;
      else if (y > 2) break;
    }
    if (topEnd >= 4) {
      // Leave a small 1-cell margin above scrolling content so top text lines are never sliced
      roiY = Math.round((Math.max(0, topEnd - 1) / thumbH) * videoH);
    }

    let botStart = thumbH;
    for (let y = thumbH - 1; y >= Math.floor(thumbH * 0.80); y -= 1) {
      if (rowMotion[y] <= 2.2) botStart = y;
      else if (y < thumbH - 3) break;
    }
    if (botStart <= Math.floor(thumbH * 0.94)) {
      roiBottom = Math.round((botStart / thumbH) * videoH);
    }
  }

  return {
    regionMode: 'auto',
    roi: {
      x: roiX,
      y: roiY,
      w: Math.max(64, roiRight - roiX),
      h: Math.max(64, roiBottom - roiY),
    },
    pipMask,
    isScrolling,
    activeTransitions,
  };
}

/**
 * Select key frames to execute OCR on inside the masked content ROI.
 * Preserves 100% discrete slide sensitivity (cell-diff >= 0.6%) while throttling redundant micro-scrolls.
 */
export function selectOcrKeyframes(frames, layout, videoW, videoH) {
  if (!Array.isArray(frames) || frames.length === 0) return [];
  const { roi, pipMask, isScrolling } = layout;
  const { thumbW, thumbH } = frames[0];

  const tx0 = Math.max(0, Math.floor((roi.x / videoW) * thumbW));
  const tx1 = Math.min(thumbW, Math.ceil(((roi.x + roi.w) / videoW) * thumbW));
  const ty0 = Math.max(0, Math.floor((roi.y / videoH) * thumbH));
  const ty1 = Math.min(thumbH, Math.ceil(((roi.y + roi.h) / videoH) * thumbH));

  const px0 = pipMask ? Math.floor((pipMask.x / videoW) * thumbW) : thumbW;
  const px1 = pipMask ? Math.ceil(((pipMask.x + pipMask.w) / videoW) * thumbW) : thumbW;
  const py0 = pipMask ? Math.floor((pipMask.y / videoH) * thumbH) : thumbH;
  const py1 = pipMask ? Math.ceil(((pipMask.y + pipMask.h) / videoH) * thumbH) : thumbH;

  const selected = [];
  let lastExecFrame = null;

  for (let i = 0; i < frames.length; i += 1) {
    const f = frames[i];
    if (!lastExecFrame) {
      selected.push({ index: i, timestampSec: f.ts, isDuplicate: false });
      lastExecFrame = f;
      continue;
    }

    let diffSum = 0;
    let changedCells = 0;
    let totalCells = 0;
    for (let y = ty0; y < ty1; y += 1) {
      for (let x = tx0; x < tx1; x += 1) {
        if (pipMask && x >= px0 && x < px1 && y >= py0 && y < py1) continue;
        const d = Math.abs(f.luma[y * thumbW + x] - lastExecFrame.luma[y * thumbW + x]);
        diffSum += d;
        if (d >= 12) changedCells += 1;
        totalCells += 1;
      }
    }

    const mad = totalCells > 0 ? diffSum / totalCells : 255;
    const chRatio = totalCells > 0 ? changedCells / totalCells : 1;
    const minRatio = isScrolling ? 0.24 : 0.006;
    const isDuplicate = isScrolling ? (mad < 3.0 || chRatio < minRatio) : (mad <= 3.0 && chRatio < minRatio);

    if (!isDuplicate) {
      selected.push({ index: i, timestampSec: f.ts, isDuplicate: false });
      lastExecFrame = f;
    } else {
      selected.push({ index: i, timestampSec: f.ts, isDuplicate: true });
    }
  }
  return selected;
}

function normLineKey(line) {
  return String(line ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function lineTokenSet(line) {
  return new Set(
    String(line ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .trim()
      .split(/\s+/)
      .filter((w) => w.length >= 2)
  );
}

function tokenJaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let hits = 0;
  for (const x of a) if (b.has(x)) hits += 1;
  return hits / (a.size + b.size - hits);
}

/**
 * Deduplicate scrolling OCR observations line-by-line across frames while upgrading noisy/clipped lines
 * when later settled keyframes produce cleaner or more complete text, keeping clean chronological segments.
 */
export function buildScrollingOcrSegments(observations, totalDurationSec, options = {}) {
  const { sampleIntervalSec = 1.5, roiHeight = 0 } = options;
  const safeDuration = Number.isFinite(totalDurationSec) && totalDurationSec > 0 ? totalDurationSec : 0;
  const sorted = [...(observations ?? [])]
    .filter((o) => !o.isDuplicate && Number.isFinite(o?.timestampSec))
    .sort((a, b) => a.timestampSec - b.timestampSec);

  const recentSeen = []; // [{ key, tokSet, text, conf, segIdx, lineIdx }]
  const rawSegments = [];

  for (let i = 0; i < sorted.length; i += 1) {
    const obs = sorted[i];
    const start = Math.min(obs.timestampSec, safeDuration || obs.timestampSec);
    const nextTs = i + 1 < sorted.length
      ? sorted[i + 1].timestampSec
      : (safeDuration || start + sampleIntervalSec);
    const end = Math.max(start, Math.min(nextTs, safeDuration || nextTs));

    const clean = obs.rawData
      ? cleanRecognizedOcrText(obs.rawData, { isScrolling: true, roiHeight })
      : String(obs.text ?? '').replace(/\r\n?/g, '\n').trimEnd();
    if (!clean) continue;

    const lines = clean.split('\n').filter((l) => l.trim().length > 0);
    const keptLines = [];
    const obsConf = Number.isFinite(obs.confidence) ? obs.confidence : 75;

    for (const line of lines) {
      const key = normLineKey(line);
      if (key.length < 3 && !SIMPLE_CODE_INDENT_RE.test(line)) continue;
      const tokSet = lineTokenSet(line);

      // Check recent lines across scroll keyframes for exact, fuzzy, or subset/superset overlap
      let dupEntry = null;
      for (let r = Math.max(0, recentSeen.length - 40); r < recentSeen.length; r += 1) {
        const prev = recentSeen[r];
        if (!key || !prev.key) continue;
        if (prev.key === key) {
          dupEntry = prev;
          break;
        }
        if (key.length >= 10 && prev.key.length >= 10) {
          if (prev.key.includes(key) || key.includes(prev.key)) {
            dupEntry = prev;
            break;
          }
          const diff = cer(prev.text, line);
          if (diff.charErrorRate !== null && diff.charErrorRate <= 0.18) {
            dupEntry = prev;
            break;
          }
          if (tokSet.size >= 3 && prev.tokSet.size >= 3 && tokenJaccard(tokSet, prev.tokSet) >= 0.72) {
            dupEntry = prev;
            break;
          }
        }
      }

      if (dupEntry) {
        // Upgrade stored line if new line is strictly more complete or higher confidence without losing text
        const moreComplete = line.length > dupEntry.text.length + 3 && normLineKey(line).includes(normLineKey(dupEntry.text).slice(0, 12));
        const cleaner = obsConf > dupEntry.conf + 4 && line.length >= dupEntry.text.length * 0.9;
        if (moreComplete || cleaner) {
          const targetSeg = rawSegments[dupEntry.segIdx];
          if (targetSeg && targetSeg.lines[dupEntry.lineIdx] !== undefined) {
            targetSeg.lines[dupEntry.lineIdx] = line;
            dupEntry.text = line;
            dupEntry.key = key;
            dupEntry.tokSet = tokSet;
            dupEntry.conf = Math.max(dupEntry.conf, obsConf);
          }
        }
        continue;
      }

      const lineIdx = keptLines.length;
      keptLines.push(line);
      recentSeen.push({
        key,
        tokSet,
        text: line,
        conf: obsConf,
        segIdx: rawSegments.length,
        lineIdx,
      });
    }

    if (keptLines.length > 0) {
      rawSegments.push({
        start,
        end,
        timestamp: [start, end],
        lines: keptLines,
        frameCount: 1,
        dedupFrames: 0,
      });
    }
  }

  return rawSegments.map((seg) => {
    const rawText = seg.lines.join('\n').trim();
    return {
      start: seg.start,
      end: seg.end,
      timestamp: seg.timestamp,
      text: normalizeOcrText(rawText),
      rawText,
      frameCount: seg.frameCount,
      dedupFrames: seg.dedupFrames,
    };
  });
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
