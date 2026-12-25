/**
 * mp4Converter.js
 *
 * High-performance MP4 converter & remuxer using FFmpeg.wasm.
 *
 * Optimizations:
 * 1. Preloading: preloadFFmpeg() loads WASM in the background while recording.
 * 2. Instant Remux (-c copy): If the input is already native MP4, stream copy
 *    takes < 100ms with zero quality loss and puts the moov atom at the front
 *    (+faststart) for instant random seeking.
 * 3. Ultrafast Transcode: For WebM input, uses -preset ultrafast -tune zerolatency
 *    for maximum WASM speed.
 * 4. Hardened Execution: Bounded fetch/load/exec timeouts, worker termination on
 *    stalls/crashes, exit-code validation, and serialized operations prevent
 *    infinite hangs in MediaRecorder.onstop or export workflows.
 */

const FFMPEG_CORE_BASE_URL = "https://unpkg.com/@ffmpeg/core@0.12.6/dist/esm";
const LOAD_TIMEOUT_MS = 25_000;
const IO_TIMEOUT_MS = 15_000;
const REMUX_TIMEOUT_MS = 20_000;
const TRANSCODE_TIMEOUT_MS = 45_000;

let ffmpegInstance = null;
let ffmpegLoading = null;
let operationQueue = Promise.resolve();
let jobCounter = 0;

/**
 * Terminate and clear the shared FFmpeg worker instance so subsequent calls
 * recover cleanly from worker crashes, timeouts, or network failures.
 */
export function resetFFmpeg() {
  if (ffmpegInstance) {
    try {
      ffmpegInstance.terminate();
    } catch {
      // ignore terminate errors on already-dead workers
    }
    ffmpegInstance = null;
  }
  ffmpegLoading = null;
}

function withTimeout(promise, ms, message, onTimeout) {
  let timerId = null;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      try {
        onTimeout?.();
      } catch {
        // ignore timeout cleanup failure
      }
      reject(new Error(message));
    }, ms);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timerId !== null) clearTimeout(timerId);
  });
}

async function fetchAsBlobURL(url, mimeType, timeoutMs) {
  const controller = new AbortController();
  const timerId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} downloading ${url}`);
    }
    const buffer = await response.arrayBuffer();
    return URL.createObjectURL(new Blob([buffer], { type: mimeType }));
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s downloading FFmpeg asset`, { cause: err });
    }
    throw err;
  } finally {
    clearTimeout(timerId);
  }
}

async function getFFmpeg() {
  if (ffmpegInstance) return ffmpegInstance;
  if (ffmpegLoading) return ffmpegLoading;

  ffmpegLoading = (async () => {
    const { FFmpeg } = await import("@ffmpeg/ffmpeg");
    const ff = new FFmpeg();
    let coreBlobUrl = null;
    let wasmBlobUrl = null;

    try {
      const [coreURL, wasmURL] = await Promise.all([
        fetchAsBlobURL(`${FFMPEG_CORE_BASE_URL}/ffmpeg-core.js`, "text/javascript", LOAD_TIMEOUT_MS),
        fetchAsBlobURL(`${FFMPEG_CORE_BASE_URL}/ffmpeg-core.wasm`, "application/wasm", LOAD_TIMEOUT_MS),
      ]);
      coreBlobUrl = coreURL;
      wasmBlobUrl = wasmURL;

      await withTimeout(
        ff.load({ coreURL, wasmURL }),
        LOAD_TIMEOUT_MS,
        "FFmpeg initialization timed out",
        () => {
          try {
            ff.terminate();
          } catch {
            // ignore
          }
        }
      );

      ffmpegInstance = ff;
      return ff;
    } catch (err) {
      try {
        ff.terminate();
      } catch {
        // ignore
      }
      ffmpegInstance = null;
      throw err;
    } finally {
      ffmpegLoading = null;
      if (coreBlobUrl) URL.revokeObjectURL(coreBlobUrl);
      if (wasmBlobUrl) URL.revokeObjectURL(wasmBlobUrl);
    }
  })();

  return ffmpegLoading;
}

/** Preload FFmpeg in background so it is warm and ready when recording stops. */
export async function preloadFFmpeg() {
  try {
    await getFFmpeg();
  } catch (err) {
    console.warn("[FocusRecorder] FFmpeg background preload notice:", err.message);
  }
}

async function runExec(ff, args, timeoutMs, label) {
  const exitCode = await withTimeout(
    ff.exec(args, timeoutMs),
    timeoutMs + 2_000,
    `${label} timed out after ${Math.round(timeoutMs / 1000)}s`,
    () => resetFFmpeg()
  );
  if (typeof exitCode === "number" && exitCode !== 0) {
    throw new Error(`${label} failed with exit code ${exitCode}`);
  }
}

function enqueueConversion(task) {
  const next = operationQueue.then(task, task);
  operationQueue = next.catch(() => {});
  return next;
}

/**
 * Convert or remux any recorded Blob into a standard, fully-indexed MP4 Blob.
 *
 * @param {Blob}     inputBlob       - Source video blob (native MP4 or WebM)
 * @param {Function} [onProgress]    - Progress callback (0-100)
 * @returns {Promise<Blob>}          - Clean MP4 Blob with faststart index
 */
export async function convertToMp4(inputBlob, onProgress) {
  if (!inputBlob || inputBlob.size === 0) {
    throw new Error("Cannot convert empty video blob");
  }

  return enqueueConversion(async () => {
    const { fetchFile } = await import("@ffmpeg/util");
    const ff = await getFFmpeg();

    const jobId = ++jobCounter;
    const isMp4 = Boolean(inputBlob.type && inputBlob.type.includes("mp4"));
    const inFilename = isMp4 ? `in_${jobId}.mp4` : `in_${jobId}.webm`;
    const outFilename = `out_${jobId}.mp4`;

    const progressHandler = onProgress
      ? ({ progress }) => {
          const pct = Math.round(Math.min(Math.max(progress || 0, 0), 1) * 100);
          onProgress(pct);
        }
      : null;

    if (progressHandler) ff.on("progress", progressHandler);

    try {
      const inputBytes = await withTimeout(
        fetchFile(inputBlob),
        IO_TIMEOUT_MS,
        "Reading recorded video into memory timed out"
      );
      await withTimeout(
        ff.writeFile(inFilename, inputBytes),
        IO_TIMEOUT_MS,
        "Writing video into FFmpeg worker timed out",
        () => resetFFmpeg()
      );

      if (isMp4) {
        // ⚡ ULTRA-FAST PATH: Input is already MP4.
        // -c copy is instantaneous (< 100ms), 0% CPU re-encode, 100% lossless.
        // -movflags +faststart organizes the moov atom at the beginning for instant random seeking.
        try {
          await runExec(
            ff,
            ["-i", inFilename, "-c", "copy", "-movflags", "+faststart", outFilename],
            REMUX_TIMEOUT_MS,
            "MP4 stream copy"
          );
        } catch (copyErr) {
          if (ffmpegInstance !== ff) throw copyErr;
          console.warn("[FocusRecorder] Stream copy fallback notice:", copyErr);
          try {
            // Try lossless video copy + AAC audio transcode (e.g. Opus audio in MP4) before full re-encode
            await runExec(
              ff,
              [
                "-i", inFilename,
                "-c:v", "copy",
                "-c:a", "aac",
                "-b:a", "128k",
                "-movflags", "+faststart",
                outFilename,
              ],
              REMUX_TIMEOUT_MS,
              "MP4 video copy with AAC audio"
            );
          } catch (audioRemuxErr) {
            if (ffmpegInstance !== ff) throw audioRemuxErr;
            console.warn("[FocusRecorder] Video copy fallback to ultrafast re-encode:", audioRemuxErr);
            await runExec(
              ff,
              [
                "-i", inFilename,
                "-c:v", "libx264",
                "-preset", "ultrafast",
                "-tune", "zerolatency",
                "-crf", "23",
                "-c:a", "aac",
                "-b:a", "128k",
                "-movflags", "+faststart",
                outFilename,
              ],
              TRANSCODE_TIMEOUT_MS,
              "MP4 re-encode"
            );
          }
        }
      } else {
        // 🚀 FAST PATH: Transcode WebM to H.264/AAC MP4 with ultrafast preset
        await runExec(
          ff,
          [
            "-i", inFilename,
            "-c:v", "libx264",
            "-preset", "ultrafast",
            "-tune", "zerolatency",
            "-crf", "23",
            "-c:a", "aac",
            "-b:a", "128k",
            "-movflags", "+faststart",
            outFilename,
          ],
          TRANSCODE_TIMEOUT_MS,
          "WebM to MP4 transcode"
        );
      }

      const data = await withTimeout(
        ff.readFile(outFilename),
        IO_TIMEOUT_MS,
        "Reading converted MP4 timed out",
        () => resetFFmpeg()
      );
      const rawBytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      const isExactArrayBuffer =
        typeof ArrayBuffer !== "undefined" &&
        rawBytes.buffer instanceof ArrayBuffer &&
        rawBytes.byteOffset === 0 &&
        rawBytes.byteLength === rawBytes.buffer.byteLength;
      const mp4Blob = new Blob([isExactArrayBuffer ? rawBytes.buffer : rawBytes.slice()], {
        type: "video/mp4",
      });

      if (mp4Blob.size === 0) {
        throw new Error("MP4 conversion produced an empty output file");
      }

      return mp4Blob;
    } finally {
      if (ffmpegInstance === ff) {
        if (progressHandler) {
          try {
            ff.off("progress", progressHandler);
          } catch {
            // ignore
          }
        }
        await ff.deleteFile(inFilename).catch(() => {});
        await ff.deleteFile(outFilename).catch(() => {});
      }
    }
  });
}
