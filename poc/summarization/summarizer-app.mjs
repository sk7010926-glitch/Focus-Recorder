import {
  ingestMultimodalTimeline,
  summarizeExtractive,
  mapTranscriptToEditedTimeline,
} from './extractive-summarizer.mjs';
import { groundGenerativeSummary } from './hybrid-grounding.mjs';
import { evaluateSummaryGrounding } from './summary-metrics.mjs';

const TRANSFORMERS_CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';

export const GENERATIVE_MODEL_SPECS = {
  'flan-t5-small': {
    modelId: 'Xenova/flan-t5-small',
    task: 'text2text-generation',
    dtype: 'q8',
    device: 'wasm',
    label: 'Xenova/flan-t5-small (q8 WASM)',
  },
  'distilbart-cnn-6-6': {
    modelId: 'Xenova/distilbart-cnn-6-6',
    task: 'summarization',
    dtype: 'q8',
    device: 'wasm',
    label: 'Xenova/distilbart-cnn-6-6 (q8 WASM)',
  },
  'qwen25-0.5b': {
    modelId: 'onnx-community/Qwen2.5-0.5B-Instruct',
    task: 'text-generation',
    dtype: 'q4',
    device: 'wasm',
    label: 'Qwen2.5-0.5B-Instruct (q4 WASM)',
  },
};

let transformersModule = null;
const loadedPipelines = new Map();

function readHeapSnapshot() {
  const mem = typeof performance !== 'undefined' && performance.memory ? performance.memory : null;
  return {
    jsHeapUsedBytes: mem ? mem.usedJSHeapSize : null,
    jsHeapTotalBytes: mem ? mem.totalJSHeapSize : null,
  };
}

async function getTransformers() {
  if (transformersModule) return transformersModule;
  const mod = await import(TRANSFORMERS_CDN);
  mod.env.allowLocalModels = false;
  mod.env.useBrowserCache = true;
  if (mod.env?.backends?.onnx?.wasm) {
    mod.env.backends.onnx.wasm.wasmPaths = `${TRANSFORMERS_CDN}/dist/`;
  }
  transformersModule = mod;
  return mod;
}

export async function initGenerativeModel(modelKey, options = {}) {
  const spec = GENERATIVE_MODEL_SPECS[modelKey];
  if (!spec) {
    throw new Error(`Unknown generative model key: ${modelKey}`);
  }
  if (loadedPipelines.has(modelKey) && !options.forceReload) {
    return {
      reused: true,
      modelKey,
      spec,
      initMs: 0,
      modelFiles: {},
      crossOriginIsolated: globalThis.crossOriginIsolated === true,
      ...readHeapSnapshot(),
    };
  }
  if (loadedPipelines.has(modelKey)) {
    await disposeGenerativeModel(modelKey);
  }

  const { pipeline } = await getTransformers();
  const modelFiles = {};
  const t0 = performance.now();

  let pipe = null;
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      pipe = await pipeline(spec.task, spec.modelId, {
        dtype: options.dtype ?? spec.dtype,
        device: options.device ?? spec.device,
        progress_callback: (ev) => {
          if (ev?.file) {
            modelFiles[ev.file] = {
              status: ev.status,
              loaded: ev.loaded ?? null,
              total: ev.total ?? null,
            };
          }
          if (typeof options.onProgress === 'function') {
            options.onProgress(ev);
          }
        },
      });
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (attempt < 2 && /Failed to fetch|network|reset/i.test(String(err?.message ?? err))) {
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      throw err;
    }
  }
  if (!pipe && lastErr) throw lastErr;

  const initMs = performance.now() - t0;
  loadedPipelines.set(modelKey, { pipe, spec, initMs });

  return {
    reused: false,
    modelKey,
    spec,
    initMs,
    modelFiles,
    crossOriginIsolated: globalThis.crossOriginIsolated === true,
    ...readHeapSnapshot(),
  };
}

export async function disposeGenerativeModel(modelKey = null) {
  const keys = modelKey ? [modelKey] : [...loadedPipelines.keys()];
  let disposed = 0;
  for (const k of keys) {
    const entry = loadedPipelines.get(k);
    if (!entry) continue;
    loadedPipelines.delete(k);
    if (typeof entry.pipe?.dispose === 'function') {
      await entry.pipe.dispose();
    }
    disposed += 1;
  }
  return { disposed, ...readHeapSnapshot() };
}

function formatTimelineForModel(timelineInput, maxChars = 2400) {
  const { units, durationSec } = ingestMultimodalTimeline(timelineInput);
  const lines = [];
  let len = 0;
  for (const u of units) {
    const clean = u.text.replace(/\s+/g, ' ').trim();
    const line = `[${Math.round(u.start)}s-${Math.round(u.end)}s] ${clean}`;
    if (len + line.length > maxChars && lines.length > 0) break;
    lines.push(line);
    len += line.length + 1;
  }
  return {
    units,
    durationSec,
    contextText: lines.join('\n'),
  };
}

function splitRawTextIntoUnorderedBullets(rawText, units) {
  const fallbackStart = units[0]?.start ?? 0;
  const fallbackEnd = units[units.length - 1]?.end ?? fallbackStart;
  return String(rawText ?? '')
    .replace(/\r\n?/g, '\n')
    .split(/\n+|(?<=[.!?])\s+(?=[A-Z0-9\-\*•])/g)
    .map((l) => l.replace(/^[\s\-\*\d\.)•]+/, '').trim())
    .filter((l) => l.length >= 10)
    .map((text) => ({
      text,
      start: fallbackStart,
      end: fallbackEnd,
      timestamp: [fallbackStart, fallbackEnd],
      source: 'generative',
      evidenceRefs: [],
    }));
}

export async function runGenerativeSummarization(modelKey, timelineInput, options = {}) {
  const initInfo = await initGenerativeModel(modelKey, options);
  const entry = loadedPipelines.get(modelKey);
  const { units, durationSec, contextText } = formatTimelineForModel(
    timelineInput,
    options.maxInputChars ?? (modelKey === 'qwen25-0.5b' ? 2800 : 1800),
  );

  const t0 = performance.now();
  let rawText = '';

  if (entry.spec.task === 'summarization') {
    const plainArticle = units
      .map((u) => u.text.replace(/\s+/g, ' ').trim())
      .join(' ')
      .slice(0, options.maxInputChars ?? 2200);
    const out = await entry.pipe(plainArticle, {
      max_new_tokens: options.maxNewTokens ?? 140,
      min_length: 35,
    });
    rawText = String(out?.[0]?.summary_text ?? '').trim();
  } else if (entry.spec.task === 'text2text-generation') {
    const prompt = `Summarize the key facts, decisions, numbers, and code details faithfully using only the provided notes:\n\n${contextText}`;
    const out = await entry.pipe(prompt, {
      max_new_tokens: options.maxNewTokens ?? 160,
      do_sample: false,
      repetition_penalty: 1.15,
    });
    rawText = String(out?.[0]?.generated_text ?? '').trim();
  } else {
    const messages = [
      {
        role: 'system',
        content: 'You are a concise technical note-taker. Write 4 to 6 short factual bullet points summarizing key concepts, decisions, owners, metrics, and code symbols strictly from the provided recording log. Keep original timestamps like [12s-25s]. Do not invent any facts or numbers.',
      },
      {
        role: 'user',
        content: `Recording timeline:\n${contextText}\n\nConcise grounded bullet summary:`,
      },
    ];
    const out = await entry.pipe(messages, {
      max_new_tokens: options.maxNewTokens ?? 110,
      do_sample: false,
      temperature: 0,
      repetition_penalty: 1.1,
    });
    const generated = out?.[0]?.generated_text;
    if (Array.isArray(generated)) {
      rawText = String(generated[generated.length - 1]?.content ?? '').trim();
    } else {
      rawText = String(generated ?? '').trim();
    }
  }

  const inferenceMs = performance.now() - t0;

  const rawSummary = {
    method: `${modelKey}-raw`,
    domain: options.domain ?? 'auto',
    durationSec,
    overview: rawText,
    bullets: splitRawTextIntoUnorderedBullets(rawText, units),
    rawText,
    inferenceMs,
    workerInitMs: initInfo.initMs,
  };

  const groundedSummary = groundGenerativeSummary(rawText, { units, durationSec }, {
    dropUngroundedEntities: true,
    minLexicalOverlap: 0.25,
    domain: options.domain ?? 'auto',
  });
  groundedSummary.method = `${modelKey}-hybrid-grounded`;
  groundedSummary.inferenceMs = inferenceMs;
  groundedSummary.rawText = rawText;

  const goldenFacts = options.goldenFacts ?? [];
  return {
    modelKey,
    initInfo,
    raw: {
      ...rawSummary,
      audit: evaluateSummaryGrounding(rawSummary, units, durationSec, goldenFacts),
    },
    grounded: {
      ...groundedSummary,
      audit: evaluateSummaryGrounding(groundedSummary, units, durationSec, goldenFacts),
    },
    ...readHeapSnapshot(),
  };
}

export function runExtractiveSummarization(timelineInput, options = {}) {
  const { units, durationSec } = ingestMultimodalTimeline(timelineInput);
  const res = summarizeExtractive({ units, durationSec }, options);
  const audit = evaluateSummaryGrounding(res, units, durationSec, options.goldenFacts ?? []);
  return {
    ...res,
    audit,
    ...readHeapSnapshot(),
  };
}

if (typeof window !== 'undefined') {
  window.__focusSummary = {
    GENERATIVE_MODEL_SPECS,
    ingestMultimodalTimeline,
    runExtractiveSummarization,
    initGenerativeModel,
    runGenerativeSummarization,
    disposeGenerativeModel,
    evaluateSummaryGrounding,
    mapTranscriptToEditedTimeline,
    readHeapSnapshot,
  };
}
