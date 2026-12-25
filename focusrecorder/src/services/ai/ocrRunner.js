import {
  computeThumbFeatures,
  analyzeVideoLayout,
  selectOcrKeyframes,
  preprocessFrameCanvas,
  buildOcrSegments,
  buildScrollingOcrSegments,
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
 * layout-aware Content-ROI detection (chrome/sidebar/webcam PiP masking),
 * adaptive resolution, scrolling deduplication, and guaranteed worker cleanup.
 */
export async function runSameOriginOcr(blob, options = {}) {
  const {
    origin = window.location.origin,
    knownDurationSec = 0,
    smallTextBoost = false,
    regionMode = "auto",
    customRegion = null,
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

    // Pass 1: Fast low-res layout & motion scan (~192x108) across all timestamps
    const tScanStart = performance.now();
    const thumbW = 192;
    const thumbH = 108;
    const thumbCanvas = document.createElement("canvas");
    thumbCanvas.width = thumbW;
    thumbCanvas.height = thumbH;
    const thumbCtx = thumbCanvas.getContext("2d", { willReadFrequently: true });
    const thumbFrames = [];

    for (let i = 0; i < sampleTimes.length; i += 1) {
      if (signal?.aborted) throw new Error("Cancelled during layout scan");
      const ts = sampleTimes[i];
      await seekVideoTo(video, ts, signal);
      thumbCtx.drawImage(video, 0, 0, thumbW, thumbH);
      const rawThumb = thumbCtx.getImageData(0, 0, thumbW, thumbH);
      thumbFrames.push({
        ts,
        ...computeThumbFeatures(rawThumb.data, thumbW, thumbH),
      });
    }
    const scanMs = performance.now() - tScanStart;

    const layout = analyzeVideoLayout(thumbFrames, width, height, {
      regionMode,
      customRegion,
    });
    const keyframePlan = selectOcrKeyframes(thumbFrames, layout, width, height);

    // Pass 2: Cropped Content-ROI OCR only on non-duplicate keyframes
    const { roi, pipMask, isScrolling } = layout;
    const roiCanvas = document.createElement("canvas");
    const workCanvas = document.createElement("canvas");
    roiCanvas.width = roi.w;
    roiCanvas.height = roi.h;
    const roiCtx = roiCanvas.getContext("2d", { willReadFrequently: true });

    // Adaptive resolution: light 1.2x upscaling on narrow scrolling ROIs balances sharp small-font glyph recognition & speed
    const upscaleSetting = smallTextBoost
      ? 2
      : (isScrolling && roi.w <= 1100 ? 1.2 : (isScrolling && roi.w <= 1480 ? 1 : "auto"));

    let lastRecognizedText = "";
    let ocrExecutedFrames = 0;
    let dedupSkippedFrames = 0;
    const observations = [];
    const tInferStart = performance.now();

    for (let i = 0; i < keyframePlan.length; i += 1) {
      if (signal?.aborted) throw new Error("Cancelled during OCR");
      const plan = keyframePlan[i];
      const ts = plan.timestampSec;

      if (plan.isDuplicate) {
        dedupSkippedFrames += 1;
        observations.push({
          timestampSec: ts,
          text: lastRecognizedText,
          confidence: null,
          isDuplicate: true,
          ocrMs: 0,
        });
      } else {
        await seekVideoTo(video, ts, signal);
        if (signal?.aborted) throw new Error("Cancelled before OCR frame recognition");

        roiCtx.drawImage(video, roi.x, roi.y, roi.w, roi.h, 0, 0, roi.w, roi.h);
        if (pipMask) {
          // Sample corner edge pixel to paint out live webcam overlay cleanly without high-contrast seams
          const px = Math.max(0, pipMask.x - roi.x);
          const py = Math.max(0, pipMask.y - roi.y);
          const sampleX = Math.max(0, Math.min(roi.w - 1, px > 4 ? px - 4 : 0));
          const sampleY = Math.max(0, Math.min(roi.h - 1, py > 4 ? py - 4 : 0));
          const bgPx = roiCtx.getImageData(sampleX, sampleY, 1, 1).data;
          roiCtx.fillStyle = `rgb(${bgPx[0]}, ${bgPx[1]}, ${bgPx[2]})`;
          roiCtx.fillRect(px, py, pipMask.w, pipMask.h);
        }

        preprocessFrameCanvas(roiCanvas, workCanvas, {
          enabled: true,
          autoInvertDark: true,
          contrastStretch: true,
          upscale: upscaleSetting,
          smallTextBoost,
        });
        if (signal?.aborted) throw new Error("Cancelled before OCR frame recognition");

        const tOcr = performance.now();
        const result = await worker.recognize(workCanvas);
        const ocrMs = performance.now() - tOcr;
        const text = cleanRecognizedOcrText(result?.data ?? result?.data?.text ?? "", {
          isScrolling,
          roiHeight: workCanvas.height,
        });
        const confidence = Number.isFinite(result?.data?.confidence) ? result.data.confidence : null;

        ocrExecutedFrames += 1;
        lastRecognizedText = text;
        observations.push({
          timestampSec: ts,
          text,
          confidence,
          isDuplicate: false,
          ocrMs,
        });
      }

      onProgress?.({
        index: i + 1,
        total: keyframePlan.length,
        timestampSec: ts,
        ocrExecutedFrames,
        dedupSkippedFrames,
      });
    }
    const inferMs = performance.now() - tInferStart;

    const segments = isScrolling
      ? buildScrollingOcrSegments(observations, durationSec, {
          sampleIntervalSec: interval,
          roiHeight: workCanvas.height,
        })
      : buildOcrSegments(observations, durationSec, { sampleIntervalSec: interval });

    return {
      width,
      height,
      durationSec,
      workerInitMs,
      scanMs,
      inferMs,
      layout: {
        regionMode: layout.regionMode,
        roi: layout.roi,
        pipMask: layout.pipMask,
        isScrolling: layout.isScrolling,
      },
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
