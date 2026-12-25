import {
  computeFrameSignature,
  compareFrameSignatures,
  preprocessFrameCanvas,
  buildOcrSegments,
  cleanRecognizedOcrText,
} from "./ocrPipeline.js";

let tesseractLoadPromise = null;

function ensureTesseractLoaded(origin) {
  if (typeof window !== "undefined" && window.Tesseract) {
    return Promise.resolve(window.Tesseract);
  }
  if (tesseractLoadPromise) return tesseractLoadPromise;

  tesseractLoadPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = `${origin}/ai-assets/tesseract/tesseract.min.js`;
    script.async = true;
    script.onload = () => {
      if (window.Tesseract) resolve(window.Tesseract);
      else {
        tesseractLoadPromise = null;
        reject(new Error("Tesseract script loaded but window.Tesseract is missing"));
      }
    };
    script.onerror = () => {
      tesseractLoadPromise = null;
      reject(new Error("Failed to load local Tesseract script from /ai-assets/"));
    };
    document.head.appendChild(script);
  });

  return tesseractLoadPromise;
}

function seekVideoTo(video, timeSec, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Cancelled during OCR seek"));
      return;
    }
    const target = Math.max(0, Math.min(Number.isFinite(video.duration) ? video.duration : timeSec, timeSec));
    if (Math.abs(video.currentTime - target) < 0.005) {
      resolve();
      return;
    }
    const cleanup = () => {
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const onSeeked = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error("Video seek error during OCR frame extraction"));
    };
    const onAbort = () => {
      cleanup();
      reject(new Error("Cancelled during OCR seek"));
    };
    video.addEventListener("seeked", onSeeked, { once: true });
    video.addEventListener("error", onError, { once: true });
    signal?.addEventListener("abort", onAbort, { once: true });
    video.currentTime = target;
  });
}

async function openVideoFromBlob(blob, signal) {
  if (signal?.aborted) throw new Error("Cancelled before loading video for OCR");
  const objectUrl = URL.createObjectURL(blob);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = objectUrl;

  try {
    await new Promise((resolve, reject) => {
      const cleanup = () => {
        video.removeEventListener("loadeddata", onLoaded);
        video.removeEventListener("error", onError);
        signal?.removeEventListener("abort", onAbort);
      };
      const onLoaded = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new Error(`Unable to decode video frames (${video.error?.message || "unknown error"})`));
      };
      const onAbort = () => {
        cleanup();
        reject(new Error("Cancelled while loading video for OCR"));
      };
      video.addEventListener("loadeddata", onLoaded, { once: true });
      video.addEventListener("error", onError, { once: true });
      signal?.addEventListener("abort", onAbort, { once: true });
      video.load();
    });

    if (!Number.isFinite(video.duration) || video.duration <= 0) {
      await seekVideoTo(video, 1e6, signal).catch(() => {});
      await seekVideoTo(video, 0, signal).catch(() => {});
    }

    return {
      video,
      dispose: () => {
        try {
          video.pause();
          video.removeAttribute("src");
          video.load();
        } catch {
          /* ignore cleanup errors */
        }
        URL.revokeObjectURL(objectUrl);
      },
    };
  } catch (err) {
    try {
      video.removeAttribute("src");
      video.load();
    } catch {
      /* ignore */
    }
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

export function computeAdaptiveSampleInterval(durationSec) {
  if (!Number.isFinite(durationSec) || durationSec <= 90) return 1.5;
  if (durationSec <= 300) return 2.5;
  if (durationSec <= 900) return 4.0;
  return 6.0;
}

/**
 * Extract settled-frame text using same-origin Tesseract.js 5.1.1 with
 * 32x18 luma deduplication, dark-theme inversion, and guaranteed worker cleanup.
 */
export async function runSameOriginOcr(blob, options = {}) {
  const {
    origin = window.location.origin,
    knownDurationSec = 0,
    smallTextBoost = false,
    sampleIntervalSec = null,
    signal = null,
    registerCleanup = null,
    onProgress = null,
  } = options;

  let worker = null;
  let videoHandle = null;

  const terminateOcr = async () => {
    const w = worker;
    worker = null;
    if (w) {
      await w.terminate().catch(() => {});
    }
    if (videoHandle) {
      videoHandle.dispose();
      videoHandle = null;
    }
  };

  registerCleanup?.(terminateOcr);

  try {
    const Tesseract = await ensureTesseractLoaded(origin);
    if (signal?.aborted) throw new Error("Cancelled before starting OCR worker");

    const tInitStart = performance.now();
    worker = await Tesseract.createWorker("eng", 1, {
      workerPath: `${origin}/ai-assets/tesseract/worker.min.js`,
      corePath: `${origin}/ai-assets/tesseract/core`,
      langPath: `${origin}/ai-assets/tesseract/lang`,
      cacheMethod: "write",
      workerBlobURL: true,
      logger: () => {},
    });
    await worker.setParameters({
      preserve_interword_spaces: "1",
    });
    const workerInitMs = performance.now() - tInitStart;

    if (signal?.aborted) throw new Error("Cancelled during OCR initialization");

    videoHandle = await openVideoFromBlob(blob, signal);
    const { video } = videoHandle;
    const width = video.videoWidth;
    const height = video.videoHeight;
    const durationSec =
      Number.isFinite(video.duration) && video.duration > 0 ? video.duration : knownDurationSec;

    if (width <= 0 || height <= 0 || durationSec <= 0) {
      throw new Error(`Invalid video dimensions for OCR (${width}x${height}, ${durationSec}s)`);
    }

    const interval = sampleIntervalSec ?? computeAdaptiveSampleInterval(durationSec);
    const sampleTimes = [];
    for (let t = 0; t < durationSec - 0.04; t += interval) {
      sampleTimes.push(Number(t.toFixed(3)));
    }
    if (sampleTimes.length === 0) sampleTimes.push(0);

    const srcCanvas = document.createElement("canvas");
    const workCanvas = document.createElement("canvas");
    srcCanvas.width = width;
    srcCanvas.height = height;
    const srcCtx = srcCanvas.getContext("2d", { willReadFrequently: true });

    let prevSig = null;
    let lastRecognizedText = "";
    let ocrExecutedFrames = 0;
    let dedupSkippedFrames = 0;
    const observations = [];

    for (let i = 0; i < sampleTimes.length; i += 1) {
      if (signal?.aborted) throw new Error("Cancelled during OCR");

      const ts = sampleTimes[i];
      await seekVideoTo(video, ts, signal);
      if (signal?.aborted) throw new Error("Cancelled during OCR");

      srcCtx.drawImage(video, 0, 0, width, height);
      const rawImg = srcCtx.getImageData(0, 0, width, height);
      const sig = computeFrameSignature(rawImg.data, width, height);
      const dedup = prevSig ? compareFrameSignatures(prevSig, sig) : { isDuplicate: false };

      if (prevSig && dedup.isDuplicate) {
        dedupSkippedFrames += 1;
        observations.push({
          timestampSec: ts,
          text: lastRecognizedText,
          confidence: null,
          isDuplicate: true,
          meanLuma: sig.meanLuma,
          ocrMs: 0,
        });
      } else {
        preprocessFrameCanvas(srcCanvas, workCanvas, {
          enabled: true,
          autoInvertDark: true,
          contrastStretch: true,
          upscale: smallTextBoost ? 2 : "auto",
          smallTextBoost,
        });
        if (signal?.aborted) throw new Error("Cancelled before OCR frame recognition");
        const tOcr = performance.now();
        const result = await worker.recognize(workCanvas);
        const ocrMs = performance.now() - tOcr;
        const text = cleanRecognizedOcrText(result?.data ?? result?.data?.text ?? "");
        const confidence = Number.isFinite(result?.data?.confidence) ? result.data.confidence : null;
        ocrExecutedFrames += 1;
        prevSig = sig;
        lastRecognizedText = text;
        observations.push({
          timestampSec: ts,
          text,
          confidence,
          isDuplicate: false,
          meanLuma: sig.meanLuma,
          ocrMs,
        });
      }

      onProgress?.({
        index: i + 1,
        total: sampleTimes.length,
        timestampSec: ts,
        ocrExecutedFrames,
        dedupSkippedFrames,
      });
    }

    const segments = buildOcrSegments(observations, durationSec, { sampleIntervalSec: interval });
    return {
      width,
      height,
      durationSec,
      workerInitMs,
      sampledFrames: sampleTimes.length,
      ocrExecutedFrames,
      dedupSkippedFrames,
      dedupSkipRate: sampleTimes.length > 0 ? dedupSkippedFrames / sampleTimes.length : 0,
      segments,
      combinedText: segments.map((s) => s.text).join(" "),
    };
  } finally {
    await terminateOcr();
  }
}
