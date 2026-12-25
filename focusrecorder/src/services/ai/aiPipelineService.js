import { aiScheduler } from "./aiScheduler.js";
import {
  analyzeAudioActivity,
  sanitizeTranscriptionResult,
  splitPcmIntoSpeechSegments,
} from "./asrGuards.js";
import { runSameOriginOcr } from "./ocrRunner.js";
import { summarizeExtractive } from "./extractiveSummarizer.js";
import { generateStructuredNotes } from "./notesEngine.js";
import { generateTimestampedMultimodalNotes } from "./multimodalNotesEngine.js";
import { saveAiNotes } from "../db.js";
import { loadSettings, DEFAULT_SETTINGS } from "../settings.js";

function resampleTo16k(input, srcRate) {
  if (srcRate === 16000) return input;
  const ratio = srcRate / 16000;
  const outLen = Math.round(input.length / ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(input.length - 1, i0 + 1);
    const frac = pos - i0;
    out[i] = input[i0] * (1 - frac) + input[i1] * frac;
  }
  return out;
}

async function decodeBlobAudioTo16k(blob, signal) {
  if (signal?.aborted) throw new Error("Cancelled before decoding audio");
  const arrayBuf = await blob.arrayBuffer();
  if (signal?.aborted) throw new Error("Cancelled while reading media");
  if (!arrayBuf || arrayBuf.byteLength === 0) {
    return { hasAudio: false, pcm: new Float32Array(0), durationSec: 0 };
  }

  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) {
    return { hasAudio: false, pcm: new Float32Array(0), durationSec: 0 };
  }

  const ctx = new AudioCtx();
  let decoded;
  try {
    decoded = await ctx.decodeAudioData(arrayBuf);
  } catch {
    // Video-only recordings (no audio track) cleanly resolve to no-audio
    decoded = null;
  } finally {
    await ctx.close().catch(() => {});
  }

  if (signal?.aborted) throw new Error("Cancelled during audio decode");
  if (!decoded || decoded.numberOfChannels === 0 || decoded.length === 0) {
    return { hasAudio: false, pcm: new Float32Array(0), durationSec: 0 };
  }
  const mono = new Float32Array(decoded.length);
  for (let c = 0; c < decoded.numberOfChannels; c += 1) {
    const ch = decoded.getChannelData(c);
    for (let i = 0; i < mono.length; i += 1) {
      mono[i] += ch[i] / decoded.numberOfChannels;
    }
  }
  const pcm = resampleTo16k(mono, decoded.sampleRate);
  if (signal?.aborted) throw new Error("Cancelled after audio resample");
  return {
    hasAudio: pcm.length > 0,
    pcm,
    durationSec: pcm.length / 16000,
  };
}

function runAsrInWorker(pcmOrSegments, options) {
  const { origin, modelId, numThreads, signal, registerCleanup, onProgress } = options;
  const isSegmented = Array.isArray(pcmOrSegments);
  const transferables = isSegmented
    ? pcmOrSegments.map((s) => s.pcm.buffer)
    : [pcmOrSegments.buffer];

  if (signal?.aborted) {
    return Promise.reject(new Error("Transcription cancelled"));
  }

  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("../../workers/asrWorker.js", import.meta.url), {
      type: "module",
    });
    const jobId = Math.random().toString(36).slice(2);
    let settled = false;

    const cleanupWorker = () => {
      try {
        worker.terminate();
      } catch {
        /* ignore */
      }
    };
    registerCleanup?.(cleanupWorker);

    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      cleanupWorker();
      fn(val);
    };

    const onAbort = () => finish(reject, new Error("Transcription cancelled"));
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    worker.addEventListener("message", (ev) => {
      const msg = ev.data ?? {};
      if (msg.id !== jobId) return;
      if (msg.type === "progress") {
        onProgress?.(0.55, msg.detail);
      } else if (msg.type === "result") {
        finish(resolve, msg);
      } else if (msg.type === "error") {
        finish(reject, new Error(msg.message));
      }
    });

    worker.addEventListener("error", (err) => {
      finish(reject, new Error(err?.message ?? "ASR Worker runtime error"));
    });

    worker.postMessage(
      {
        id: jobId,
        type: "transcribe",
        payload: {
          ...(isSegmented ? { segments: pcmOrSegments } : { pcm: pcmOrSegments }),
          origin,
          modelId,
          dtype: "q8",
          numThreads,
          chunkLengthS: 28,
          strideLengthS: 4,
        },
      },
      transferables
    );
  });
}

/**
 * Run the sequential local AI pipeline for a recording:
 *   1. Recorded English ASR (Xenova/whisper-tiny q8 in dedicated Worker + terminate)
 *   2. Settled-Frame OCR (Tesseract 5.1.1 + luma dedup + dark inversion + terminate)
 *   3. Extractive MMR Summary + Automatic Notes + Timestamp-Based Multimodal Notes
 * Persists the resulting record into IndexedDB v2 "ai_notes".
 */
export async function generateAiNotesForRecording({
  recordingId,
  blob,
  clips = null,
  knownDurationSec = 0,
  sampleIntervalSec = null,
  regionMode = null,
  customRegion = null,
  onProgress = null,
  signal = null,
}) {
  if (recordingId == null) throw new Error("recordingId is required");
  if (!blob || blob.size === 0) throw new Error("Recording media blob is unavailable");

  const settings = loadSettings();
  const modelId = DEFAULT_SETTINGS.aiAsrModel;
  const numThreads = settings.aiAsrThreads === 1 ? 1 : 2;
  const smallTextBoost = Boolean(settings.aiOcrSmallTextBoost);
  const ocrRegionMode = regionMode ?? settings.aiOcrRegionMode ?? "auto";
  const ocrCustomRegion = customRegion !== undefined ? customRegion : (settings.aiOcrCustomRegion ?? null);
  const origin = window.location.origin;

  const outcome = await aiScheduler.enqueue(
    recordingId,
    [
      {
        name: "asr",
        async run({ signal: stageSignal, registerCleanup, reportStageProgress }) {
          reportStageProgress(0.1, "Decoding 16 kHz audio track");
          const decoded = await decodeBlobAudioTo16k(blob, stageSignal);
          if (!decoded.hasAudio || decoded.pcm.length === 0) {
            return {
              text: "",
              chunks: [],
              durationSec: knownDurationSec,
              noAudio: true,
              silent: false,
              loadMs: 0,
              inferMs: 0,
            };
          }

          const activity = analyzeAudioActivity(decoded.pcm, 16000);
          if (activity.isSilent) {
            return {
              text: "",
              chunks: [],
              durationSec: decoded.durationSec,
              noAudio: false,
              silent: true,
              loadMs: 0,
              inferMs: 0,
            };
          }

          const speechSegments = splitPcmIntoSpeechSegments(decoded.pcm, 16000, activity);
          const workerRes = await runAsrInWorker(
            speechSegments.length > 0 ? speechSegments : decoded.pcm.slice(),
            {
              origin,
              modelId,
              numThreads,
              signal: stageSignal,
              registerCleanup,
              onProgress: reportStageProgress,
            }
          );

          const sanitized = sanitizeTranscriptionResult(
            workerRes.rawResult,
            decoded.durationSec,
            activity,
            {
              pcm: decoded.pcm,
              sampleRate: 16000,
              retriedLoopSegments: workerRes.retriedLoopSegments ?? 0,
            }
          );
          return {
            ...sanitized,
            durationSec: decoded.durationSec,
            noAudio: false,
            silent: false,
            loadMs: workerRes.loadMs,
            inferMs: workerRes.inferMs,
          };
        },
      },
      {
        name: "ocr",
        async run({ signal: stageSignal, registerCleanup, reportStageProgress }) {
          const ocrRes = await runSameOriginOcr(blob, {
            origin,
            knownDurationSec,
            smallTextBoost,
            regionMode: ocrRegionMode,
            customRegion: ocrCustomRegion,
            sampleIntervalSec,
            signal: stageSignal,
            registerCleanup,
            onProgress: (p) => {
              reportStageProgress(
                p.index / Math.max(1, p.total),
                `Scanning screen text (${p.index}/${p.total} frames)`
              );
            },
          });
          return ocrRes;
        },
      },
      {
        name: "synthesis",
        async run({ previousResults, reportStageProgress }) {
          reportStageProgress(0.3, "Aligning speech and visual notes");
          const asr = previousResults.asr ?? {};
          const ocr = previousResults.ocr ?? {};
          const durationSec = Math.max(
            asr.durationSec ?? 0,
            ocr.durationSec ?? 0,
            knownDurationSec ?? 0
          );

          const timelineInput = {
            durationSec,
            transcriptChunks: asr.chunks ?? [],
            ocrSegments: ocr.segments ?? [],
          };

          const tSynth0 = performance.now();
          const summary = summarizeExtractive(timelineInput, { domain: "auto", clips });
          const automaticNotes = generateStructuredNotes(timelineInput, { domain: "auto", clips });
          const multimodalNotes = generateTimestampedMultimodalNotes(timelineInput, {
            domain: "auto",
            clips,
            maxMergeSpanSec: 120,
          });
          const synthMs = performance.now() - tSynth0;

          const aiNotesPayload = {
            schemaVersion: 2,
            status: "completed",
            language: "english",
            modelVersions: {
              asr: `${modelId} (q8, ${numThreads}t)`,
              ocr: "tesseract.js@5.1.1 (eng, layout-aware)",
              summary: "extractive-mmr",
              notes: "notes-engine-v2",
              multimodal: "multimodal-v2",
            },
            durationSec,
            timings: {
              asrLoadMs: Math.round(asr.loadMs ?? 0),
              asrInferMs: Math.round(asr.inferMs ?? 0),
              ocrInitMs: Math.round(ocr.workerInitMs ?? 0),
              ocrScanMs: Math.round(ocr.scanMs ?? 0),
              ocrInferMs: Math.round(ocr.inferMs ?? 0),
              synthMs: Math.round(synthMs),
            },
            asr: {
              text: asr.text ?? "",
              chunks: asr.chunks ?? [],
              guardStats: asr.guardStats ?? null,
              uncertainLanguageNotice: asr.uncertainLanguageNotice ?? null,
              noAudio: Boolean(asr.noAudio),
              silent: Boolean(asr.silent),
              loadMs: asr.loadMs ?? 0,
              inferMs: asr.inferMs ?? 0,
            },
            ocr: {
              sampledFrames: ocr.sampledFrames ?? 0,
              ocrExecutedFrames: ocr.ocrExecutedFrames ?? 0,
              dedupSkipRate: ocr.dedupSkipRate ?? 0,
              layout: ocr.layout ?? null,
              segments: ocr.segments ?? [],
              combinedText: ocr.combinedText ?? "",
            },
            summary,
            automaticNotes,
            multimodalNotes,
          };

          await saveAiNotes(recordingId, aiNotesPayload);
          return aiNotesPayload;
        },
      },
    ],
    { onProgress, signal }
  );

  return outcome;
}

export function cancelAiNotesForRecording(recordingId) {
  return aiScheduler.cancel(recordingId);
}
