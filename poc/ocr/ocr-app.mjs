import {
  computeFrameSignature,
  compareFrameSignatures,
  preprocessFrameCanvas,
  buildOcrSegments,
  verifySegmentTimestamps,
  mapTranscriptToEditedTimeline,
} from './ocr-pipeline.mjs';
import { evaluateOcrAccuracy } from './ocr-metrics.mjs';

const TESSERACT_CDN_BASE = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1';
const TESSERACT_CORE_CDN = 'https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.0';
const DEFAULT_LANG_PATH = 'https://tessdata.projectnaptha.com/4.0.0';

let activeWorker = null;
let lastInitConfig = null;
let lastWorkerInitMs = 0;

function readHeapSnapshot() {
  const mem = typeof performance !== 'undefined' && performance.memory ? performance.memory : null;
  return {
    jsHeapUsedBytes: mem ? mem.usedJSHeapSize : null,
    jsHeapTotalBytes: mem ? mem.totalJSHeapSize : null,
    jsHeapLimitBytes: mem ? mem.jsHeapSizeLimit : null,
  };
}

export async function initWorker(options = {}) {
  if (activeWorker && !options.forceReinit) {
    return { reused: true, initMs: 0, config: lastInitConfig, crossOriginIsolated: globalThis.crossOriginIsolated === true };
  }
  if (activeWorker) {
    await terminateWorker();
  }
  if (typeof globalThis.Tesseract === 'undefined') {
    throw new Error('Tesseract global not loaded');
  }

  const config = {
    workerPath: options.workerPath ?? `${TESSERACT_CDN_BASE}/dist/worker.min.js`,
    corePath: options.corePath ?? `${TESSERACT_CORE_CDN}`,
    langPath: options.langPath ?? DEFAULT_LANG_PATH,
    cacheMethod: options.cacheMethod ?? 'write',
    workerBlobURL: options.workerBlobURL ?? true,
  };

  const t0 = performance.now();
  activeWorker = await globalThis.Tesseract.createWorker('eng', 1, {
    workerPath: config.workerPath,
    corePath: config.corePath,
    langPath: config.langPath,
    cacheMethod: config.cacheMethod,
    workerBlobURL: config.workerBlobURL,
    logger: options.logger ?? (() => {}),
  });

  if (options.psm !== undefined) {
    await activeWorker.setParameters({
      tessedit_pageseg_mode: String(options.psm),
      preserve_interword_spaces: '1',
    });
  } else {
    await activeWorker.setParameters({
      preserve_interword_spaces: '1',
    });
  }

  lastWorkerInitMs = performance.now() - t0;
  lastInitConfig = config;
  return {
    reused: false,
    initMs: lastWorkerInitMs,
    config,
    crossOriginIsolated: globalThis.crossOriginIsolated === true,
    ...readHeapSnapshot(),
  };
}

export async function terminateWorker() {
  if (!activeWorker) {
    return { terminated: false, alreadyIdle: true };
  }
  const w = activeWorker;
  activeWorker = null;
  await w.terminate();
  return { terminated: true, ...readHeapSnapshot() };
}

export async function recognizeCanvas(sourceCanvas, options = {}) {
  if (!activeWorker) {
    await initWorker(options.workerOptions ?? {});
  }
  const workCanvas = options.workCanvas ?? document.createElement('canvas');
  const ppStats = preprocessFrameCanvas(sourceCanvas, workCanvas, {
    enabled: options.preprocess ?? true,
    autoInvertDark: options.autoInvertDark ?? true,
    contrastStretch: options.contrastStretch ?? true,
    upscale: options.upscale ?? 'auto',
    smallTextBoost: options.smallTextBoost ?? false,
  });

  const t0 = performance.now();
  const result = await activeWorker.recognize(workCanvas);
  const ocrMs = performance.now() - t0;

  return {
    text: String(result?.data?.text ?? '').trim(),
    confidence: Number.isFinite(result?.data?.confidence) ? result.data.confidence : null,
    preprocessStats: ppStats,
    ocrMs,
  };
}

async function seekVideo(video, targetSec) {
  if (Math.abs(video.currentTime - targetSec) < 0.002 && video.readyState >= 2) {
    return;
  }
  await new Promise((resolve, reject) => {
    let settled = false;
    const onSeeked = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Video seek failed at ${targetSec}s`));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Video seek timed out at ${targetSec}s`));
    }, 10000);
    const cleanup = () => {
      clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
    };
    video.addEventListener('seeked', onSeeked, { once: true });
    video.addEventListener('error', onError, { once: true });
    video.currentTime = targetSec;
  });
}

export async function loadVideoSource(source) {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';

  let objectUrl = null;
  if (source instanceof Blob) {
    objectUrl = URL.createObjectURL(source);
    video.src = objectUrl;
  } else if (typeof source === 'string') {
    video.src = source;
  } else {
    throw new Error('Unsupported video source');
  }

  await new Promise((resolve, reject) => {
    const onLoaded = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error(`Failed to load video source: ${video.error?.message ?? 'unknown error'}`));
    };
    const cleanup = () => {
      video.removeEventListener('loadeddata', onLoaded);
      video.removeEventListener('error', onError);
    };
    video.addEventListener('loadeddata', onLoaded, { once: true });
    video.addEventListener('error', onError, { once: true });
    video.load();
  });

  // WebM streams generated without Cues/Duration header can report Infinity until seeked to end
  if (!Number.isFinite(video.duration) || video.duration <= 0) {
    await seekVideo(video, 1e6).catch(() => {});
    await seekVideo(video, 0).catch(() => {});
  }

  return {
    video,
    dispose: () => {
      video.removeAttribute('src');
      video.load();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    },
  };
}

export async function processVideo(source, options = {}) {
  const {
    sampleIntervalSec = 1.0,
    deduplicate = true,
    preprocess = true,
    autoInvertDark = true,
    contrastStretch = true,
    upscale = 'auto',
    smallTextBoost = false,
    psm = undefined,
    clips = null,
    groundTruthText = null,
    knownDurationSec = null,
    onProgress = null,
  } = options;

  const workerInit = await initWorker({ ...(options.workerOptions ?? {}), psm });
  const { video, dispose } = await loadVideoSource(source);

  const srcCanvas = document.createElement('canvas');
  const workCanvas = document.createElement('canvas');
  const srcCtx = srcCanvas.getContext('2d', { willReadFrequently: true });

  const wallStart = performance.now();
  try {
    const width = video.videoWidth;
    const height = video.videoHeight;
    const durationSec = Number.isFinite(video.duration) && video.duration > 0
      ? video.duration
      : (knownDurationSec ?? 0);

    if (width <= 0 || height <= 0 || durationSec <= 0) {
      throw new Error(`Invalid video dimensions/duration (${width}x${height}, ${durationSec}s)`);
    }

    srcCanvas.width = width;
    srcCanvas.height = height;

    const sampleTimes = [];
    for (let t = 0; t < durationSec - 0.04; t += sampleIntervalSec) {
      sampleTimes.push(Number(t.toFixed(3)));
    }
    if (sampleTimes.length === 0) {
      sampleTimes.push(0);
    }

    let prevSig = null;
    let lastRecognizedText = '';
    let ocrExecutedFrames = 0;
    let dedupSkippedFrames = 0;
    let totalOcrMs = 0;
    const observations = [];

    for (let i = 0; i < sampleTimes.length; i += 1) {
      const ts = sampleTimes[i];
      await seekVideo(video, ts);
      srcCtx.drawImage(video, 0, 0, width, height);
      const rawImg = srcCtx.getImageData(0, 0, width, height);
      const sig = computeFrameSignature(rawImg.data, width, height);

      const dedup = prevSig ? compareFrameSignatures(prevSig, sig, options.dedupOptions) : { isDuplicate: false, mad: 255, changedBlocks: 576, changedRatio: 1, maxBlockDiff: 255 };

      if (deduplicate && prevSig && dedup.isDuplicate) {
        dedupSkippedFrames += 1;
        observations.push({
          timestampSec: ts,
          text: lastRecognizedText,
          confidence: null,
          isDuplicate: true,
          dedup,
          meanLuma: sig.meanLuma,
          ocrMs: 0,
        });
      } else {
        const rec = await recognizeCanvas(srcCanvas, {
          workCanvas,
          preprocess,
          autoInvertDark,
          contrastStretch,
          upscale,
          smallTextBoost,
        });
        ocrExecutedFrames += 1;
        totalOcrMs += rec.ocrMs;
        prevSig = sig;
        lastRecognizedText = rec.text;
        observations.push({
          timestampSec: ts,
          text: rec.text,
          confidence: rec.confidence,
          isDuplicate: false,
          dedup,
          meanLuma: sig.meanLuma,
          preprocessStats: rec.preprocessStats,
          ocrMs: rec.ocrMs,
        });
      }

      if (typeof onProgress === 'function') {
        onProgress({ index: i + 1, total: sampleTimes.length, timestampSec: ts, dedupSkippedFrames, ocrExecutedFrames });
      }
    }

    const segments = buildOcrSegments(observations, durationSec, { sampleIntervalSec });
    const timestampVerification = verifySegmentTimestamps(segments, durationSec);
    const editedTimeline = Array.isArray(clips) && clips.length > 0
      ? mapTranscriptToEditedTimeline(segments, clips)
      : null;

    const totalWallMs = performance.now() - wallStart;
    const sampledFrames = sampleTimes.length;
    const avgOcrPerFrameMs = ocrExecutedFrames > 0 ? totalOcrMs / ocrExecutedFrames : 0;
    const rtf = durationSec > 0 ? (totalWallMs / 1000) / durationSec : null;
    const combinedText = segments.map((s) => s.text).join(' ');
    const accuracy = typeof groundTruthText === 'string'
      ? evaluateOcrAccuracy(groundTruthText, combinedText)
      : null;

    return {
      width,
      height,
      durationSec,
      crossOriginIsolated: globalThis.crossOriginIsolated === true,
      sampleIntervalSec,
      preprocessingEnabled: preprocess,
      deduplicationEnabled: deduplicate,
      workerInitMs: workerInit.reused ? 0 : workerInit.initMs,
      lastWorkerInitMs,
      sampledFrames,
      ocrExecutedFrames,
      dedupSkippedFrames,
      dedupSkipRate: sampledFrames > 0 ? dedupSkippedFrames / sampledFrames : 0,
      totalOcrMs,
      totalWallMs,
      avgOcrPerFrameMs,
      rtf,
      segments,
      combinedText,
      accuracy,
      timestampVerification,
      editedTimeline,
      observations,
      ...readHeapSnapshot(),
    };
  } finally {
    dispose();
  }
}

export async function verifyVideoSeekPositions(source, editedSegments) {
  const { video, dispose } = await loadVideoSource(source);
  try {
    const checks = [];
    let maxSeekErrorSec = 0;
    for (const seg of editedSegments) {
      if (seg.status === 'trimmed' || seg.seekOrigTime === null || seg.seekOrigTime === undefined) {
        continue;
      }
      await seekVideo(video, seg.seekOrigTime);
      const errSec = Math.abs(video.currentTime - seg.seekOrigTime);
      if (errSec > maxSeekErrorSec) maxSeekErrorSec = errSec;
      checks.push({
        text: seg.text,
        requestedOrigTime: seg.seekOrigTime,
        actualCurrentTime: video.currentTime,
        seekErrorSec: errSec,
        seekEditedTime: seg.seekEditedTime,
      });
    }
    return { checkedCount: checks.length, maxSeekErrorSec, checks };
  } finally {
    dispose();
  }
}

if (typeof window !== 'undefined') {
  window.__focusOcr = {
    initWorker,
    terminateWorker,
    recognizeCanvas,
    processVideo,
    verifyVideoSeekPositions,
    evaluateOcrAccuracy,
    readHeapSnapshot,
  };
}
