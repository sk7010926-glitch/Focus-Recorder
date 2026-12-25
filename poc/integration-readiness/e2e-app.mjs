import { AiWorkloadScheduler } from './ai-scheduler.mjs';
import {
  analyzeAudioActivity,
  sanitizeTranscriptionResult,
} from '../transcription/pipeline-guards.mjs';
import { wer } from '../transcription/metrics.mjs';
import { evaluateOcrAccuracy } from '../ocr/ocr-metrics.mjs';
import { processVideo, terminateWorker as terminateOcrWorker } from '../ocr/ocr-app.mjs';
import { summarizeExtractive } from '../summarization/extractive-summarizer.mjs';
import { generateStructuredNotes } from '../notes/notes-engine.mjs';
import { generateTimestampedMultimodalNotes } from '../multimodal-notes/multimodal-notes-engine.mjs';
import { evaluateMultimodalNotes } from '../multimodal-notes/multimodal-metrics.mjs';
import { verifyVideoNavigation } from '../multimodal-notes/multimodal-app.mjs';

const scheduler = new AiWorkloadScheduler();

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

async function decodeVideoAudioTo16k(videoUrl, signal) {
  const res = await fetch(videoUrl, { signal });
  if (!res.ok) throw new Error(`Failed to fetch media (${res.status})`);
  const buf = await res.arrayBuffer();
  if (!buf.byteLength) throw new Error('Empty media buffer');

  const ctx = new AudioContext();
  try {
    const decoded = await ctx.decodeAudioData(buf);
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
    return {
      hasAudio: true,
      pcm,
      durationSec: pcm.length / 16000,
    };
  } catch {
    return { hasAudio: false, pcm: new Float32Array(0), durationSec: 0 };
  } finally {
    await ctx.close().catch(() => {});
  }
}

function runAsrInDedicatedWorker(pcm, options) {
  const { origin, signal, onProgress } = options;
  return new Promise((resolve, reject) => {
    const worker = new Worker('./asr-worker.mjs', { type: 'module' });
    const jobId = Math.random().toString(36).slice(2);
    let settled = false;

    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      worker.terminate();
      fn(val);
    };

    const onAbort = () => finish(reject, new Error('ASR worker terminated on cancellation'));
    signal?.addEventListener('abort', onAbort, { once: true });

    worker.addEventListener('message', (ev) => {
      const msg = ev.data ?? {};
      if (msg.id !== jobId) return;
      if (msg.type === 'progress') {
        onProgress?.(0.5, msg.detail);
      } else if (msg.type === 'result') {
        finish(resolve, msg);
      } else if (msg.type === 'error') {
        finish(reject, new Error(msg.message));
      }
    });

    worker.addEventListener('error', (err) => {
      finish(reject, new Error(err?.message ?? 'ASR Worker runtime error'));
    });

    const copy = new Float32Array(pcm);
    worker.postMessage({
      id: jobId,
      type: 'transcribe',
      payload: {
        pcm: copy,
        origin,
        modelId: 'Xenova/whisper-base',
        dtype: 'q8',
        numThreads: 4,
      },
    }, [copy.buffer]);
  });
}

export async function runEndToEndPipeline({
  recordingId = 'e2e-session-1',
  videoUrl,
  clips = null,
  speechReference = null,
  ocrReference = null,
  goldenFacts = [],
  knownDurationSec = null,
  sampleIntervalSec = 1.0,
  injectFailureStage = null,
  signal = null,
  onProgress = null,
  onStageHook = null,
}) {
  const origin = window.location.origin;

  const outcome = await scheduler.enqueue(recordingId, [
    {
      name: 'asr',
      async run({ signal: sSignal, registerCleanup, reportStageProgress }) {
        await onStageHook?.('before:asr');
        if (injectFailureStage === 'asr') throw new Error('Injected ASR failure');
        reportStageProgress(0.1, 'Decoding 16kHz audio');
        const decoded = await decodeVideoAudioTo16k(videoUrl, sSignal);
        if (!decoded.hasAudio || decoded.pcm.length === 0) {
          return { chunks: [], text: '', durationSec: knownDurationSec ?? 0, noAudio: true, loadMs: 0, inferMs: 0 };
        }
        const activity = analyzeAudioActivity(decoded.pcm, 16000);
        if (activity.isSilent) {
          return { chunks: [], text: '', durationSec: decoded.durationSec, silent: true, loadMs: 0, inferMs: 0 };
        }

        // ASR worker auto-terminates on completion or abort; register redundant cleanup too
        let aborted = false;
        registerCleanup(() => { aborted = true; });
        const workerOut = await runAsrInDedicatedWorker(decoded.pcm, {
          origin,
          signal: sSignal,
          onProgress: reportStageProgress,
        });
        if (aborted) throw new Error('Aborted during ASR');

        const sanitized = sanitizeTranscriptionResult(workerOut.rawResult, decoded.durationSec, activity);
        const asrWer = typeof speechReference === 'string'
          ? wer(speechReference, sanitized.text)
          : null;

        await onStageHook?.('after:asr_terminated');
        return {
          ...sanitized,
          durationSec: decoded.durationSec,
          loadMs: workerOut.loadMs,
          inferMs: workerOut.inferMs,
          asrWer,
        };
      },
    },
    {
      name: 'ocr',
      async run({ signal: sSignal, registerCleanup, reportStageProgress }) {
        await onStageHook?.('before:ocr');
        if (injectFailureStage === 'ocr') throw new Error('Injected OCR failure');
        registerCleanup(async () => {
          await terminateOcrWorker().catch(() => {});
        });
        if (sSignal.aborted) throw new Error('Cancelled before OCR');

        const ocrRes = await processVideo(videoUrl, {
          sampleIntervalSec,
          deduplicate: true,
          preprocess: true,
          knownDurationSec,
          workerOptions: {
            workerPath: `${origin}/vendor/tesseract/worker.min.js`,
            corePath: `${origin}/vendor/tesseract/core`,
            langPath: `${origin}/vendor/tesseract/lang`,
            workerBlobURL: true,
            cacheMethod: 'write',
          },
          onProgress: (p) => {
            if (sSignal.aborted) return;
            reportStageProgress(p.index / Math.max(1, p.total), `OCR ${p.index}/${p.total}`);
          },
        });
        if (sSignal.aborted) throw new Error('Cancelled during OCR');

        await terminateOcrWorker();
        await onStageHook?.('after:ocr_terminated');

        const ocrAccuracy = typeof ocrReference === 'string'
          ? evaluateOcrAccuracy(ocrReference, ocrRes.combinedText)
          : null;

        return {
          durationSec: ocrRes.durationSec,
          sampledFrames: ocrRes.sampledFrames,
          ocrExecutedFrames: ocrRes.ocrExecutedFrames,
          dedupSkipRate: ocrRes.dedupSkipRate,
          workerInitMs: ocrRes.workerInitMs,
          totalWallMs: ocrRes.totalWallMs,
          segments: ocrRes.segments,
          combinedText: ocrRes.combinedText,
          ocrAccuracy,
        };
      },
    },
    {
      name: 'synthesis',
      async run({ previousResults }) {
        await onStageHook?.('before:synthesis');
        if (injectFailureStage === 'synthesis') throw new Error('Injected Synthesis failure');

        const asr = previousResults.asr ?? {};
        const ocr = previousResults.ocr ?? {};
        const durationSec = Math.max(asr.durationSec ?? 0, ocr.durationSec ?? 0, knownDurationSec ?? 0);
        const timelineInput = {
          durationSec,
          transcriptChunks: asr.chunks ?? [],
          ocrSegments: ocr.segments ?? [],
        };

        const summary = summarizeExtractive(timelineInput, { domain: 'auto', clips });
        const automaticNotes = generateStructuredNotes(timelineInput, { domain: 'auto', clips });
        const multimodalNotes = generateTimestampedMultimodalNotes(timelineInput, {
          domain: 'auto',
          clips,
          maxMergeSpanSec: 120,
        });
        const rawSourceUnits = [
          ...(asr.chunks ?? []).map((c, idx) => ({ id: `T#${idx}`, source: 'transcript', start: c.timestamp?.[0] ?? 0, end: c.timestamp?.[1] ?? 0, text: c.text })),
          ...(ocr.segments ?? []).map((o, idx) => ({ id: `O#${idx}`, source: 'ocr', start: o.start ?? 0, end: o.end ?? 0, text: o.rawText ?? o.text })),
        ];
        const multimodalQuality = evaluateMultimodalNotes(
          multimodalNotes,
          rawSourceUnits,
          durationSec,
          { goldenFacts },
        );

        await onStageHook?.('after:synthesis');
        return {
          summary,
          automaticNotes,
          multimodalNotes,
          multimodalQuality,
        };
      },
    },
  ], { onProgress, signal });

  return outcome;
}

if (typeof window !== 'undefined') {
  const coiBadge = document.getElementById('coiBadge');
  if (coiBadge) {
    coiBadge.textContent = `crossOriginIsolated=${Boolean(window.crossOriginIsolated)}`;
  }
  window.__focusE2E = {
    scheduler,
    runEndToEndPipeline,
    verifyVideoNavigation,
    terminateOcrWorker,
  };
}
