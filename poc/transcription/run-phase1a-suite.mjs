import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';

const execFileAsync = promisify(execFile);
const require = createRequire(path.resolve('package.json'));
const { chromium } = require('playwright');

const POC_DIR = path.resolve('poc/transcription');
const RESULTS_DIR = path.join(POC_DIR, 'results');
fs.mkdirSync(RESULTS_DIR, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
};

function startServer(rootDir) {
  const srv = http.createServer((req, res) => {
    const cleanUrl = (req.url || '/').split('?')[0];
    const rel = cleanUrl === '/' ? 'index.html' : cleanUrl.replace(/^\/+/, '');
    const filePath = path.resolve(rootDir, rel);
    if (!filePath.startsWith(rootDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv)));
}

async function sampleChromeMemory() {
  try {
    const cmd = `$all = Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'chrome' }; $roots = @($all | Where-Object { $_.CommandLine -like '*focusrecorder-phase1a-profile*' } | Select-Object -ExpandProperty ProcessId); $pids = [System.Collections.Generic.HashSet[int]]::new(); foreach($r in $roots){ [void]$pids.Add([int]$r) }; $changed = $true; while($changed){ $changed = $false; foreach($p in $all){ if($pids.Contains([int]$p.ParentProcessId) -and -not $pids.Contains([int]$p.ProcessId)){ [void]$pids.Add([int]$p.ProcessId); $changed = $true } } }; $matched = @($all | Where-Object { $pids.Contains([int]$_.ProcessId) }); $ws = ($matched | Measure-Object WorkingSetSize -Sum).Sum; $priv = ($matched | Measure-Object PrivatePageCount -Sum).Sum; [pscustomobject]@{ count = $matched.Count; ws = $ws; priv = $priv } | ConvertTo-Json -Compress`;
    const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-Command', cmd], { timeout: 6000 });
    const res = JSON.parse(stdout || '{}');
    return {
      processCount: res.count ?? 0,
      workingSetMB: res.ws ? +(res.ws / 1048576).toFixed(1) : null,
      privateMB: res.priv ? +(res.priv / 1048576).toFixed(1) : null,
    };
  } catch {
    return null;
  }
}

async function attachNetworkTracker(context, page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  const pending = new Map();
  const events = [];

  cdp.on('Network.requestWillBeSent', (ev) => {
    pending.set(ev.requestId, {
      url: ev.request.url,
      method: ev.request.method,
      type: ev.type,
      status: null,
      encodedBytes: 0,
      contentLength: null,
      fromDiskCache: false,
    });
  });

  cdp.on('Network.responseReceived', (ev) => {
    const item = pending.get(ev.requestId);
    if (!item) return;
    item.status = ev.response.status;
    item.fromDiskCache = !!ev.response.fromDiskCache;
    const cl = ev.response.headers?.['content-length'] || ev.response.headers?.['Content-Length'];
    if (cl) item.contentLength = Number(cl);
  });

  cdp.on('Network.loadingFinished', (ev) => {
    const item = pending.get(ev.requestId);
    if (!item) return;
    item.encodedBytes = ev.encodedDataLength || 0;
    events.push(item);
    pending.delete(ev.requestId);
  });

  cdp.on('Network.loadingFailed', (ev) => {
    const item = pending.get(ev.requestId);
    if (!item) return;
    item.error = ev.errorText || 'failed';
    events.push(item);
    pending.delete(ev.requestId);
  });

  return {
    snapshot() {
      return [...events, ...pending.values()];
    },
    reset() {
      events.length = 0;
    },
  };
}

function summarizeNetwork(events) {
  const nonGet = events.filter((e) => e.method !== 'GET');
  const external = events.filter(
    (e) =>
      !e.url.startsWith('http://127.0.0.1') &&
      !e.url.startsWith('http://localhost') &&
      !e.url.startsWith('blob:') &&
      !e.url.startsWith('data:')
  );
  const modelFiles = {};
  for (const e of external) {
    if (/huggingface\.co|hf\.co|cdn-lfs/i.test(e.url) && e.status === 200) {
      const key = e.url.split('?')[0].split('/resolve/')[1] || e.url;
      if (!modelFiles[key] || (e.encodedBytes || 0) > (modelFiles[key].encodedBytes || 0)) {
        modelFiles[key] = {
          url: e.url.split('?')[0],
          encodedBytes: e.encodedBytes,
          contentLength: e.contentLength,
          fromDiskCache: e.fromDiskCache,
        };
      }
    }
  }
  const externalBytes = external.reduce((s, e) => s + (e.encodedBytes || 0), 0);
  return {
    totalRequests: events.length,
    nonGetCount: nonGet.length,
    nonGetUrls: nonGet.map((e) => `${e.method} ${e.url}`),
    externalRequestCount: external.length,
    externalTransferredBytes: externalBytes,
    modelFiles,
  };
}

const BROWSER_HELPERS_SOURCE = async () => {
  const { wer } = await import('./metrics.mjs');
  const transformers = await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1');
  const { pipeline } = transformers;
  window.__wer = wer;
  window.__transformers = transformers;

  function resample(data, rate) {
    if (rate === 16000) return data;
    const n = Math.round((data.length * 16000) / rate);
    const result = new Float32Array(n);
    const ratio = rate / 16000;
    for (let i = 0; i < n; i++) {
      const x = i * ratio;
      const k = Math.floor(x);
      const f = x - k;
      result[i] = (data[k] ?? 0) * (1 - f) + (data[k + 1] ?? data[k] ?? 0) * f;
    }
    return result;
  }

  window.__decodeUrl = async (url) => {
    const resp = await fetch(url);
    const buf = await resp.arrayBuffer();
    const ctx = new AudioContext();
    try {
      const audio = await ctx.decodeAudioData(buf);
      const mono = new Float32Array(audio.length);
      for (let c = 0; c < audio.numberOfChannels; c++) {
        const ch = audio.getChannelData(c);
        for (let i = 0; i < mono.length; i++) mono[i] += ch[i] / audio.numberOfChannels;
      }
      return { pcm: resample(mono, audio.sampleRate), fileBytes: buf.byteLength };
    } finally {
      await ctx.close();
    }
  };

  function splitBySilence(pcm, sr = 16000) {
    const win = Math.floor(sr * 0.05);
    const silent = [];
    let cur = null;
    for (let i = 0; i < pcm.length; i += win) {
      let sum = 0;
      const end = Math.min(pcm.length, i + win);
      for (let j = i; j < end; j++) sum += pcm[j] * pcm[j];
      const rms = Math.sqrt(sum / Math.max(1, end - i));
      const t = i / sr;
      const tEnd = end / sr;
      if (rms < 0.0025) {
        if (!cur) cur = [t, tEnd];
        else cur[1] = tEnd;
      } else {
        if (cur && cur[1] - cur[0] >= 0.3) silent.push(cur);
        cur = null;
      }
    }
    if (cur && cur[1] - cur[0] >= 0.3) silent.push(cur);

    const cuts = [0];
    let lastCut = 0;
    for (const [s0, s1] of silent) {
      const mid = (s0 + s1) / 2;
      if (mid - lastCut >= 1.5 && mid < pcm.length / sr - 0.5) {
        cuts.push(mid);
        lastCut = mid;
      }
    }
    cuts.push(pcm.length / sr);

    const segs = [];
    for (let i = 0; i < cuts.length - 1; i++) {
      const a = cuts[i], b = cuts[i + 1];
      if (b - a > 25) {
        const mid = (a + b) / 2;
        segs.push([a, mid], [mid, b]);
      } else {
        segs.push([a, b]);
      }
    }
    return segs;
  }

  function timestampStructure(chunks, durationSeconds) {
    if (!Array.isArray(chunks) || !chunks.length) return { status: 'UNTESTED', reason: 'No timestamp chunks' };
    let previous = 0;
    for (const chunk of chunks) {
      const [start, end] = chunk.timestamp || [];
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < previous || end < start || end > durationSeconds + 1) {
        return { status: 'FAIL', reason: 'Missing, nonmonotonic or out-of-range timestamp' };
      }
      previous = end;
    }
    return { status: 'PASS', count: chunks.length, note: 'Structural check only; boundary accuracy remains untested' };
  }

  window.__runSingle = async (clip, cfg) => {
    const startTotal = performance.now();
    const heapBefore = performance.memory?.usedJSHeapSize ?? null;
    const { pcm, fileBytes } = await window.__decodeUrl(clip.url);
    const decodeMs = performance.now() - startTotal;
    const durationSeconds = pcm.length / 16000;
    const heapAfterDecode = performance.memory?.usedJSHeapSize ?? null;

    const loadStart = performance.now();
    const modelFiles = {};
    const transcriber = await pipeline('automatic-speech-recognition', cfg.model, {
      device: cfg.backend,
      dtype: cfg.dtype,
      progress_callback: (p) => {
        if (p.file && p.total) modelFiles[p.file] = { totalBytes: p.total, status: p.status };
      },
    });
    const loadMs = performance.now() - loadStart;

    const options = { task: 'transcribe', return_timestamps: true };
    if (clip.language !== 'auto') options.language = clip.language;
    if (cfg.chunk_length_s) {
      options.chunk_length_s = cfg.chunk_length_s;
      options.stride_length_s = cfg.stride_length_s;
    }
    if (cfg.no_repeat_ngram_size) options.no_repeat_ngram_size = cfg.no_repeat_ngram_size;
    if (cfg.repetition_penalty) options.repetition_penalty = cfg.repetition_penalty;

    const inferStart = performance.now();
    let result;
    try {
      if (cfg.silenceSplit) {
        const segs = splitBySilence(pcm, 16000);
        const allChunks = [];
        const texts = [];
        for (const [sStart, sEnd] of segs) {
          const slice = pcm.slice(Math.floor(sStart * 16000), Math.floor(sEnd * 16000));
          const sub = await transcriber(slice, { ...options });
          if (sub.text?.trim()) texts.push(sub.text.trim());
          for (const c of sub.chunks || []) {
            const [c0, c1] = c.timestamp || [null, null];
            allChunks.push({
              timestamp: [
                Number.isFinite(c0) ? +(sStart + c0).toFixed(2) : null,
                Number.isFinite(c1) ? +(sStart + c1).toFixed(2) : null,
              ],
              text: c.text,
              segmentBounds: [+sStart.toFixed(2), +sEnd.toFixed(2)],
            });
          }
        }
        result = { text: texts.join(' '), chunks: allChunks, segmentCount: segs.length };
      } else {
        result = await transcriber(pcm, options);
      }
    } finally {
      if (cfg.disposeAfter !== false) {
        try {
          await transcriber.dispose?.();
        } catch {}
      }
    }
    const inferMs = performance.now() - inferStart;
    const heapAfterInference = performance.memory?.usedJSHeapSize ?? null;
    const accuracy = window.__wer(clip.reference, result.text || '');
    const realTimeFactor = inferMs / 1000 / durationSeconds;
    const limit = clip.language === 'english' ? 0.25 : clip.language === 'tamil' ? 0.40 : 0.45;
    const ts = timestampStructure(result.chunks, durationSeconds);

    return {
      date: new Date().toISOString(),
      configId: cfg.id,
      model: cfg.model,
      library: '@huggingface/transformers@3.8.1',
      backend: cfg.backend,
      dtype: cfg.dtype,
      language: clip.language,
      file: { name: clip.url.split('/').pop(), bytes: fileBytes, type: 'audio/wav' },
      durationSeconds,
      decodeMs,
      loadMs,
      inferMs,
      totalMs: performance.now() - startTotal,
      realTimeFactor,
      heapBefore,
      heapAfterDecode,
      heapAfterInference,
      modelFiles,
      inferenceOptions: options,
      silenceSplit: !!cfg.silenceSplit,
      reference: clip.reference,
      result,
      accuracy,
      provenance: clip.sources,
      composite: clip.composite,
      naturalCodeSwitching: clip.naturalCodeSwitching,
      outcome: 'completed',
      acceptance: {
        wer: accuracy.wordErrorRate <= limit ? 'PASS' : 'FAIL',
        werThreshold: limit,
        rtf: realTimeFactor <= 2 ? 'PASS' : 'FAIL',
        timestampStructure: ts,
        timestampAccuracy: 'UNTESTED',
      },
    };
  };

  window.__inspectCaches = async () => {
    const names = await caches.keys();
    const out = {};
    for (const name of names) {
      const cache = await caches.open(name);
      const keys = await cache.keys();
      const items = [];
      for (const req of keys) {
        const resp = await cache.match(req);
        const buf = resp ? await resp.clone().arrayBuffer() : null;
        items.push({ url: req.url, bytes: buf ? buf.byteLength : null });
      }
      out[name] = items;
    }
    return out;
  };
};

async function createFreshPage(context, baseUrl) {
  const page = await context.newPage();
  const tracker = await attachNetworkTracker(context, page);
  page.on('pageerror', (err) => console.error('[pageerror]', err.message));
  page.on('crash', () => console.error('[page CRASHED]'));
  await page.goto(`${baseUrl}/index.html`, { waitUntil: 'networkidle' });
  await page.evaluate(BROWSER_HELPERS_SOURCE);
  return { page, tracker };
}

async function runWithMemorySampling(fn) {
  let peakWs = 0;
  let peakPriv = 0;
  let active = true;
  const poller = (async () => {
    while (active) {
      const m = await sampleChromeMemory();
      if (m && m.workingSetMB) {
        if (m.workingSetMB > peakWs) peakWs = m.workingSetMB;
        if (m.privateMB > peakPriv) peakPriv = m.privateMB;
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  })();
  try {
    const result = await fn();
    active = false;
    await poller;
    const after = await sampleChromeMemory();
    if (after?.workingSetMB > peakWs) peakWs = after.workingSetMB;
    if (after?.privateMB > peakPriv) peakPriv = after.privateMB;
    return { result, peakMemory: { workingSetMB: peakWs, privateMB: peakPriv } };
  } finally {
    active = false;
  }
}

async function main() {
  const profileDir = path.join(os.tmpdir(), 'focusrecorder-phase1a-profile');
  fs.mkdirSync(profileDir, { recursive: true });

  const srv = await startServer(POC_DIR);
  const port = srv.address().port;
  const baseUrl = `http://localhost:${port}`;
  console.log('Serving PoC at', baseUrl, 'using profileDir:', profileDir);

  const manifest = JSON.parse(fs.readFileSync(path.join(POC_DIR, 'samples/human/manifest.json'), 'utf8'));
  const baseOutPath = path.join(RESULTS_DIR, 'base-human-benchmark-2026-12-22.json');
  const diagOutPath = path.join(RESULTS_DIR, 'phase1a-diagnostics.json');
  const auditOutPath = path.join(RESULTS_DIR, 'phase1a-audit.json');

  const audit = {
    startedAt: new Date().toISOString(),
    baseBenchmarkFile: baseOutPath,
    peakOsMemoryBase: { webgpu: { wsMB: 0, privMB: 0 }, wasm: { wsMB: 0, privMB: 0 } },
    cacheSizes: null,
    diagnostics: [],
    edgeCases: [],
    cachePersistenceAfterRestart: null,
    networkAudit: null,
  };

  let context = await chromium.launchPersistentContext(profileDir, {
    channel: 'chrome',
    headless: true,
    acceptDownloads: true,
  });

  try {
    let { page, tracker } = await createFreshPage(context, baseUrl);

    // Save Transformers.js ASR pipeline source
    const asrSrc = await page.evaluate(() => window.__transformers.AutomaticSpeechRecognitionPipeline.prototype._call.toString());
    fs.writeFileSync(path.join(RESULTS_DIR, 'transformers-asr-source.txt'), asrSrc, 'utf8');

    // Phase 1: Whisper Base 30/5 on all 9 human clips x WebGPU + WASM (18 runs)
    console.log('--- Phase 1: Whisper Base 30/5 Benchmark (18 runs) ---');
    const baseReport = {
      date: new Date().toISOString(),
      type: 'licensed-human-composites-base',
      model: 'Xenova/whisper-base',
      chunking: '30/5',
      runs: [],
    };

    for (const clip of manifest) {
      for (const backend of ['webgpu', 'wasm']) {
        const cfg = {
          id: `base-30-5-${backend}`,
          model: 'Xenova/whisper-base',
          backend,
          dtype: backend === 'webgpu' ? 'fp32' : 'q8',
          chunk_length_s: 30,
          stride_length_s: 5,
          disposeAfter: true,
        };
        try {
          const { result: run, peakMemory } = await runWithMemorySampling(() =>
            page.evaluate(({ clip, cfg }) => window.__runSingle(clip, cfg), { clip, cfg })
          );
          run.peakOsMemory = peakMemory;
          if (peakMemory.workingSetMB > audit.peakOsMemoryBase[backend].wsMB) audit.peakOsMemoryBase[backend].wsMB = peakMemory.workingSetMB;
          if (peakMemory.privateMB > audit.peakOsMemoryBase[backend].privMB) audit.peakOsMemoryBase[backend].privMB = peakMemory.privateMB;
          baseReport.runs.push(run);
          console.log(
            `[Base ${backend}] ${run.file.name}: WER=${(run.accuracy.wordErrorRate * 100).toFixed(1)}% RTF=${run.realTimeFactor.toFixed(3)} TS=${run.acceptance.timestampStructure.status} OS_WS=${peakMemory.workingSetMB}MB Heap=${(run.heapAfterInference / 1048576).toFixed(0)}MB`
          );
        } catch (err) {
          console.error(`[Base ${backend}] ${clip.url} ERROR:`, err.message);
          baseReport.runs.push({
            configId: cfg.id,
            model: cfg.model,
            backend,
            language: clip.language,
            file: { name: clip.url.split('/').pop() },
            outcome: 'failed',
            error: err.message,
          });
          if (page.isClosed()) {
            console.log('Reopening crashed/closed page...');
            ({ page, tracker } = await createFreshPage(context, baseUrl));
          }
        }
        fs.writeFileSync(baseOutPath, JSON.stringify(baseReport, null, 2));
      }
    }

    // Phase 2: Tamil & Mixed Hallucination, Missing Speech & Chunking Investigation
    console.log('--- Phase 2: Tamil & Mixed Diagnostics ---');
    const diagClips = manifest.filter((x) => x.language === 'tamil' || x.language === 'auto');
    const diagConfigs = [
      { id: 'base-none-webgpu', model: 'Xenova/whisper-base', backend: 'webgpu', dtype: 'fp32', disposeAfter: true },
      { id: 'base-none-wasm-q8', model: 'Xenova/whisper-base', backend: 'wasm', dtype: 'q8', disposeAfter: true },
      { id: 'base-20-4-webgpu', model: 'Xenova/whisper-base', backend: 'webgpu', dtype: 'fp32', chunk_length_s: 20, stride_length_s: 4, disposeAfter: true },
      { id: 'base-20-4-wasm-q8', model: 'Xenova/whisper-base', backend: 'wasm', dtype: 'q8', chunk_length_s: 20, stride_length_s: 4, disposeAfter: true },
      { id: 'base-30-5-wasm-fp32', model: 'Xenova/whisper-base', backend: 'wasm', dtype: 'fp32', chunk_length_s: 30, stride_length_s: 5, disposeAfter: true },
      { id: 'base-30-5-norepeat-wasm-q8', model: 'Xenova/whisper-base', backend: 'wasm', dtype: 'q8', chunk_length_s: 30, stride_length_s: 5, no_repeat_ngram_size: 4, repetition_penalty: 1.15, disposeAfter: true },
      { id: 'base-silence-split-webgpu', model: 'Xenova/whisper-base', backend: 'webgpu', dtype: 'fp32', silenceSplit: true, disposeAfter: true },
      { id: 'base-silence-split-wasm-q8', model: 'Xenova/whisper-base', backend: 'wasm', dtype: 'q8', silenceSplit: true, disposeAfter: true },
      { id: 'tiny-none-webgpu', model: 'Xenova/whisper-tiny', backend: 'webgpu', dtype: 'fp32', disposeAfter: true },
      { id: 'tiny-none-wasm-q8', model: 'Xenova/whisper-tiny', backend: 'wasm', dtype: 'q8', disposeAfter: true },
      { id: 'tiny-30-5-wasm-fp32', model: 'Xenova/whisper-tiny', backend: 'wasm', dtype: 'fp32', chunk_length_s: 30, stride_length_s: 5, disposeAfter: true },
      { id: 'tiny-silence-split-webgpu', model: 'Xenova/whisper-tiny', backend: 'webgpu', dtype: 'fp32', silenceSplit: true, disposeAfter: true },
    ];

    for (const cfg of diagConfigs) {
      console.log(`Diagnostic: ${cfg.id}`);
      for (const clip of diagClips) {
        try {
          const run = await page.evaluate(({ clip, cfg }) => window.__runSingle(clip, cfg), { clip, cfg });
          audit.diagnostics.push(run);
          console.log(
            `  ${run.file.name} -> WER=${(run.accuracy.wordErrorRate * 100).toFixed(1)}% RTF=${run.realTimeFactor.toFixed(3)} TS=${run.acceptance.timestampStructure.status} chunks=${run.result?.chunks?.length ?? 0}`
          );
        } catch (err) {
          console.error(`  ${clip.url} ERROR:`, err.message);
          audit.diagnostics.push({ configId: cfg.id, file: clip.url.split('/').pop(), error: err.message });
          if (page.isClosed()) {
            ({ page, tracker } = await createFreshPage(context, baseUrl));
          }
        }
        fs.writeFileSync(diagOutPath, JSON.stringify(audit.diagnostics, null, 2));
      }
    }

    // Measure exact cached sizes of all downloaded model files (Tiny & Base)
    audit.cacheSizes = await page.evaluate(() => window.__inspectCaches());
    audit.networkAudit = summarizeNetwork(tracker.snapshot());

    // Phase 3: Edge cases (silence WAV, audio-free WebM, audio WebM)
    console.log('--- Phase 3: Silence & WebM Edge Cases ---');
    const edgeDir = path.join(RESULTS_DIR, '_edge_tmp');
    fs.mkdirSync(edgeDir, { recursive: true });
    await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '4', path.join(edgeDir, 'silence-4s.wav')]);
    await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=160x120:r=10', '-t', '3', '-c:v', 'libvpx', path.join(edgeDir, 'video-only.webm')]);
    await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', path.join(POC_DIR, 'samples/english-1.wav'), '-t', '4', '-c:a', 'libopus', path.join(edgeDir, 'audio-4s.webm')]);

    for (const fileName of ['silence-4s.wav', 'video-only.webm', 'audio-4s.webm']) {
      const b64 = fs.readFileSync(path.join(edgeDir, fileName)).toString('base64');
      const edgeOut = await page.evaluate(async ({ b64, fileName }) => {
        const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const ctx = new AudioContext({ sampleRate: 16000 });
        let decoded = false, dur = 0, decodeErr = null, pcm = null;
        try {
          const audio = await ctx.decodeAudioData(bin.buffer);
          decoded = true;
          dur = audio.duration;
          pcm = audio.getChannelData(0);
        } catch (e) {
          decodeErr = e.message || String(e);
        } finally {
          await ctx.close();
        }
        let inferOut = null;
        if (decoded && pcm) {
          const p = await window.__transformers.pipeline('automatic-speech-recognition', 'Xenova/whisper-base', {
            device: 'webgpu',
            dtype: 'fp32',
          });
          try {
            inferOut = await p(pcm, { task: 'transcribe', language: 'english', return_timestamps: true });
          } finally {
            await p.dispose?.();
          }
        }
        return { name: fileName, decoded, dur, decodeErr, inferOut };
      }, { b64, fileName });
      audit.edgeCases.push(edgeOut);
      console.log(`  ${fileName}: decoded=${edgeOut.decoded} dur=${edgeOut.dur} err=${edgeOut.decodeErr} text=${JSON.stringify(edgeOut.inferOut?.text)}`);
    }
    fs.rmSync(edgeDir, { recursive: true, force: true });

    // Close context completely to verify persistent cache across browser restart
    await context.close();
    context = null;

    // Phase 4: Restart browser and verify cache reuse + zero external model network transfer
    console.log('--- Phase 4: Cache Persistence Across Browser Restart ---');
    context = await chromium.launchPersistentContext(profileDir, {
      channel: 'chrome',
      headless: true,
    });
    ({ page, tracker } = await createFreshPage(context, baseUrl));
    const restartRuns = [];
    for (const backend of ['webgpu', 'wasm']) {
      const cfg = {
        id: `restart-check-${backend}`,
        model: 'Xenova/whisper-base',
        backend,
        dtype: backend === 'webgpu' ? 'fp32' : 'q8',
        chunk_length_s: 30,
        stride_length_s: 5,
        disposeAfter: true,
      };
      const run = await page.evaluate(({ clip, cfg }) => window.__runSingle(clip, cfg), { clip: manifest[0], cfg });
      restartRuns.push({
        backend,
        loadMs: +run.loadMs.toFixed(1),
        inferMs: +run.inferMs.toFixed(1),
        wer: run.accuracy.wordErrorRate,
      });
    }
    const restartNet = summarizeNetwork(tracker.snapshot());
    audit.cachePersistenceAfterRestart = {
      runs: restartRuns,
      externalRequestCount: restartNet.externalRequestCount,
      externalTransferredBytes: restartNet.externalTransferredBytes,
      modelFilesFetched: Object.keys(restartNet.modelFiles),
      nonGetCount: restartNet.nonGetCount,
    };
    console.log(
      'Restart check -> externalReq:',
      restartNet.externalRequestCount,
      'externalBytes:',
      restartNet.externalTransferredBytes,
      'modelFilesFetched:',
      Object.keys(restartNet.modelFiles).length
    );

    audit.finishedAt = new Date().toISOString();
    fs.writeFileSync(auditOutPath, JSON.stringify(audit, null, 2));
    console.log('SUITE COMPLETE! Audit written to', auditOutPath);
  } finally {
    if (context) await context.close();
    srv.close();
  }
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
