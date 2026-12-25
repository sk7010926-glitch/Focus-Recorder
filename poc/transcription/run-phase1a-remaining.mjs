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

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wav': 'audio/wav',
};

function startServer(rootDir, port = 8766) {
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
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve(srv)));
}

async function sampleChromeMemoryDetailed(runStartedAfterIso) {
  try {
    const cmd = `$all = Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'chrome' }; $roots = @($all | Where-Object { $_.CommandLine -like '*focusrecorder-phase1a-profile*' } | Select-Object -ExpandProperty ProcessId); $pids = [System.Collections.Generic.HashSet[int]]::new(); foreach($r in $roots){ [void]$pids.Add([int]$r) }; $changed = $true; while($changed){ $changed = $false; foreach($p in $all){ if($pids.Contains([int]$p.ParentProcessId) -and -not $pids.Contains([int]$p.ProcessId)){ [void]$pids.Add([int]$p.ProcessId); $changed = $true } } }; $matched = @($all | Where-Object { $pids.Contains([int]$_.ProcessId) }); $matched | ForEach-Object { $t = if($_.CommandLine -match '--type=([^\\s]+)'){$matches[1]}else{'browser'}; [pscustomobject]@{ pid=$_.ProcessId; type=$t; wsMB=[math]::Round($_.WorkingSetSize/1MB,1); privMB=[math]::Round($_.PrivatePageCount/1MB,1) } } | ConvertTo-Json -Compress`;
    const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-Command', cmd], { timeout: 6000 });
    const parsed = JSON.parse(stdout || '[]');
    const procs = Array.isArray(parsed) ? parsed : [parsed];
    return {
      procs,
      totalWsMB: +procs.reduce((s, p) => s + (p.wsMB || 0), 0).toFixed(1),
      totalPrivMB: +procs.reduce((s, p) => s + (p.privMB || 0), 0).toFixed(1),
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
    pending.set(ev.requestId, { url: ev.request.url, method: ev.request.method, type: ev.type, status: null, encodedBytes: 0, contentLength: null, fromDiskCache: false });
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
    snapshot: () => [...events, ...pending.values()],
    reset: () => { events.length = 0; },
  };
}

function summarizeNetwork(events) {
  const nonGet = events.filter((e) => e.method !== 'GET');
  const external = events.filter((e) => !e.url.startsWith('http://127.0.0.1') && !e.url.startsWith('http://localhost') && !e.url.startsWith('blob:') && !e.url.startsWith('data:'));
  return {
    totalRequests: events.length,
    nonGetCount: nonGet.length,
    nonGetUrls: nonGet.map((e) => `${e.method} ${e.url}`),
    externalRequestCount: external.length,
    externalTransferredBytes: external.reduce((s, e) => s + (e.encodedBytes || 0), 0),
    externalUrls: external.map((e) => ({ url: e.url.split('?')[0], status: e.status, encodedBytes: e.encodedBytes, contentLength: e.contentLength })),
  };
}

const HELPERS = async () => {
  const { wer } = await import('./metrics.mjs');
  const transformers = await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1');
  window.__wer = wer;
  window.__transformers = transformers;

  function resample(data, rate) {
    if (rate === 16000) return data;
    const n = Math.round((data.length * 16000) / rate);
    const result = new Float32Array(n);
    const ratio = rate / 16000;
    for (let i = 0; i < n; i++) {
      const x = i * ratio, k = Math.floor(x), f = x - k;
      result[i] = (data[k] ?? 0) * (1 - f) + (data[k + 1] ?? data[k] ?? 0) * f;
    }
    return result;
  }

  window.__runClip = async (clip, cfg) => {
    const resp = await fetch(clip.url);
    const buf = await resp.arrayBuffer();
    const ctx = new AudioContext();
    let pcm;
    try {
      const audio = await ctx.decodeAudioData(buf);
      const mono = new Float32Array(audio.length);
      for (let c = 0; c < audio.numberOfChannels; c++) {
        const ch = audio.getChannelData(c);
        for (let i = 0; i < mono.length; i++) mono[i] += ch[i] / audio.numberOfChannels;
      }
      pcm = resample(mono, audio.sampleRate);
    } finally {
      await ctx.close();
    }
    const dur = pcm.length / 16000;
    const tLoad = performance.now();
    const p = await transformers.pipeline('automatic-speech-recognition', cfg.model, { device: cfg.backend, dtype: cfg.dtype });
    const loadMs = performance.now() - tLoad;
    const opts = { task: 'transcribe', return_timestamps: true };
    if (clip.language !== 'auto') opts.language = clip.language;
    if (cfg.chunk_length_s) {
      opts.chunk_length_s = cfg.chunk_length_s;
      opts.stride_length_s = cfg.stride_length_s;
    }
    const tInfer = performance.now();
    let result;
    try {
      result = await p(pcm, opts);
    } finally {
      try { await p.dispose?.(); } catch {}
    }
    const inferMs = performance.now() - tInfer;
    const acc = wer(clip.reference, result.text || '');
    const chunks = result.chunks;
    let tsStatus = 'PASS', tsReason = null;
    if (!Array.isArray(chunks) || !chunks.length) { tsStatus = 'UNTESTED'; tsReason = 'No chunks'; }
    else {
      let prev = 0;
      for (const c of chunks) {
        const [a, b] = c.timestamp || [];
        if (!Number.isFinite(a) || !Number.isFinite(b) || a < prev || b < a || b > dur + 1) {
          tsStatus = 'FAIL'; tsReason = `Invalid [${a}, ${b}]`; break;
        }
        prev = b;
      }
    }
    return {
      configId: cfg.id, model: cfg.model, backend: cfg.backend, dtype: cfg.dtype,
      file: clip.url.split('/').pop(), language: clip.language,
      durationSeconds: dur, loadMs, inferMs, rtf: inferMs / 1000 / dur,
      wer: acc.wordErrorRate, referenceWords: acc.referenceWords,
      timestampStructure: { status: tsStatus, reason: tsReason, count: chunks?.length ?? 0 },
      heapAfter: performance.memory?.usedJSHeapSize ?? null,
      result,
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

async function main() {
  const profileDir = path.join(os.tmpdir(), 'focusrecorder-phase1a-profile');
  fs.mkdirSync(profileDir, { recursive: true });
  const srv = await startServer(POC_DIR, 8766);
  const baseUrl = `http://localhost:${srv.address().port}`;
  const manifest = JSON.parse(fs.readFileSync(path.join(POC_DIR, 'samples/human/manifest.json'), 'utf8'));
  const tamilAndMixed = manifest.filter((x) => x.language === 'tamil' || x.language === 'auto');
  const tamilOnly = manifest.filter((x) => x.language === 'tamil');

  const out = {
    startedAt: new Date().toISOString(),
    memoryAuditDetailed: [],
    tinyDiagnostics: [],
    edgeCases: [],
    cacheSizes: null,
    cachePersistenceAfterRestart: null,
    networkAudit: null,
  };

  let context = await chromium.launchPersistentContext(profileDir, { channel: 'chrome', headless: true });
  try {
    let page = await context.newPage();
    let tracker = await attachNetworkTracker(context, page);
    await page.goto(`${baseUrl}/index.html`, { waitUntil: 'networkidle' });
    await page.evaluate(HELPERS);

    // 1. Inspect _call_whisper & WhisperTokenizer._decode_asr source
    const internalSrc = await page.evaluate(() => ({
      callWhisper: window.__transformers.AutomaticSpeechRecognitionPipeline.prototype._call_whisper.toString(),
      decodeAsr: window.__transformers.WhisperTokenizer?.prototype?._decode_asr?.toString() || null,
    }));
    fs.writeFileSync(path.join(RESULTS_DIR, 'transformers-whisper-internals.json'), JSON.stringify(internalSrc, null, 2));

    // 2. Detailed per-process memory audit during Base WebGPU & Base WASM (clean single Chrome instance)
    console.log('--- 1. Detailed Per-Process Memory Audit (Base WebGPU vs WASM) ---');
    for (const backend of ['webgpu', 'wasm']) {
      let peakMem = null;
      let running = true;
      const poller = (async () => {
        while (running) {
          const m = await sampleChromeMemoryDetailed();
          if (m && (!peakMem || m.totalWsMB > peakMem.totalWsMB)) peakMem = m;
          await new Promise((r) => setTimeout(r, 1000));
        }
      })();
      const run = await page.evaluate(({ clip, cfg }) => window.__runClip(clip, cfg), {
        clip: manifest[0],
        cfg: { id: `mem-base-${backend}`, model: 'Xenova/whisper-base', backend, dtype: backend === 'webgpu' ? 'fp32' : 'q8', chunk_length_s: 30, stride_length_s: 5 },
      });
      running = false;
      await poller;
      out.memoryAuditDetailed.push({ backend, rtf: run.rtf, heapAfterMB: +(run.heapAfter / 1048576).toFixed(1), peakMem });
      console.log(`Memory [${backend}]: totalWS=${peakMem?.totalWsMB}MB totalPriv=${peakMem?.totalPrivMB}MB procs=${JSON.stringify(peakMem?.procs)}`);
    }

    // 3. Tiny Diagnostics (no-chunking WebGPU & WASM on Tamil+Mixed; fp32 WASM on Tamil)
    console.log('--- 2. Tiny Diagnostics (no-chunking & WASM fp32) ---');
    const tinyConfigs = [
      { id: 'tiny-none-webgpu', model: 'Xenova/whisper-tiny', backend: 'webgpu', dtype: 'fp32', clips: tamilAndMixed },
      { id: 'tiny-none-wasm-q8', model: 'Xenova/whisper-tiny', backend: 'wasm', dtype: 'q8', clips: tamilAndMixed },
      { id: 'tiny-30-5-wasm-fp32', model: 'Xenova/whisper-tiny', backend: 'wasm', dtype: 'fp32', chunk_length_s: 30, stride_length_s: 5, clips: tamilOnly },
    ];
    for (const cfg of tinyConfigs) {
      console.log(`Config: ${cfg.id}`);
      for (const clip of cfg.clips) {
        const res = await page.evaluate(({ clip, cfg }) => window.__runClip(clip, cfg), { clip, cfg });
        out.tinyDiagnostics.push(res);
        console.log(`  ${res.file} -> WER=${(res.wer * 100).toFixed(1)}% RTF=${res.rtf.toFixed(3)} TS=${res.timestampStructure.status} chunks=${res.result.chunks?.length}`);
      }
    }

    // 4. Edge cases (silence WAV, audio-free WebM, audio WebM)
    console.log('--- 3. Edge Cases (silence & WebM) ---');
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
          decoded = true; dur = audio.duration; pcm = audio.getChannelData(0);
        } catch (e) {
          decodeErr = e.message || String(e);
        } finally {
          await ctx.close();
        }
        let inferOut = null;
        if (decoded && pcm) {
          const p = await window.__transformers.pipeline('automatic-speech-recognition', 'Xenova/whisper-base', { device: 'webgpu', dtype: 'fp32' });
          try {
            inferOut = await p(pcm, { task: 'transcribe', language: 'english', return_timestamps: true });
          } finally {
            await p.dispose?.();
          }
        }
        return { name: fileName, decoded, dur, decodeErr, inferOut };
      }, { b64, fileName });
      out.edgeCases.push(edgeOut);
      console.log(`  ${fileName}: decoded=${edgeOut.decoded} dur=${edgeOut.dur} err=${edgeOut.decodeErr} text=${JSON.stringify(edgeOut.inferOut?.text)}`);
    }
    fs.rmSync(edgeDir, { recursive: true, force: true });

    // 5. Inspect all cached model file sizes (Base + Tiny)
    out.cacheSizes = await page.evaluate(() => window.__inspectCaches());
    out.networkAudit = summarizeNetwork(tracker.snapshot());

    await context.close();
    context = null;

    // 6. Restart browser & verify cache persistence (0 external bytes for models)
    console.log('--- 4. Cache Persistence Across Browser Restart ---');
    context = await chromium.launchPersistentContext(profileDir, { channel: 'chrome', headless: true });
    page = await context.newPage();
    tracker = await attachNetworkTracker(context, page);
    await page.goto(`${baseUrl}/index.html`, { waitUntil: 'networkidle' });
    await page.evaluate(HELPERS);

    const restartRuns = [];
    for (const backend of ['webgpu', 'wasm']) {
      const r = await page.evaluate(({ clip, cfg }) => window.__runClip(clip, cfg), {
        clip: manifest[0],
        cfg: { id: `restart-${backend}`, model: 'Xenova/whisper-base', backend, dtype: backend === 'webgpu' ? 'fp32' : 'q8', chunk_length_s: 30, stride_length_s: 5 },
      });
      restartRuns.push({ backend, loadMs: +r.loadMs.toFixed(1), inferMs: +r.inferMs.toFixed(1), wer: r.wer });
    }
    const restartNet = summarizeNetwork(tracker.snapshot());
    out.cachePersistenceAfterRestart = { runs: restartRuns, ...restartNet };
    console.log('Restart check -> externalReq:', restartNet.externalRequestCount, 'externalBytes:', restartNet.externalTransferredBytes, 'nonGet:', restartNet.nonGetCount);

    out.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(RESULTS_DIR, 'phase1a-remaining-audit.json'), JSON.stringify(out, null, 2));
    console.log('SAVED phase1a-remaining-audit.json');
  } finally {
    if (context) await context.close();
    srv.close();
  }
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
