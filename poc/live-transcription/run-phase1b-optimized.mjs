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

const POC_ROOT = path.resolve('poc');
const LIVE_DIR = path.join(POC_ROOT, 'live-transcription');
const TRANS_DIR = path.join(POC_ROOT, 'transcription');
const RESULTS_DIR = path.join(TRANS_DIR, 'results');
const TMP_DIR = path.join(LIVE_DIR, '_tmp_1b_opt');
fs.mkdirSync(RESULTS_DIR, { recursive: true });
fs.mkdirSync(TMP_DIR, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wav': 'audio/wav',
};

function startServer(rootDir, port = 8773) {
  const srv = http.createServer((req, res) => {
    const cleanUrl = (req.url || '/').split('?')[0];
    const rel = cleanUrl === '/' ? 'live-transcription/index.html' : cleanUrl.replace(/^\/+/, '');
    const filePath = path.resolve(rootDir, rel);
    if (!filePath.startsWith(rootDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404);
      return res.end('Not found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    });
    fs.createReadStream(filePath).pipe(res);
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve(srv)));
}

async function sampleChromeMemory(profileToken) {
  try {
    const cmd = `$all = Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'chrome' }; $roots = @($all | Where-Object { $_.CommandLine -like '*${profileToken}*' } | Select-Object -ExpandProperty ProcessId); $pids = [System.Collections.Generic.HashSet[int]]::new(); foreach($r in $roots){ [void]$pids.Add([int]$r) }; $changed = $true; while($changed){ $changed = $false; foreach($p in $all){ if($pids.Contains([int]$p.ParentProcessId) -and -not $pids.Contains([int]$p.ProcessId)){ [void]$pids.Add([int]$p.ProcessId); $changed = $true } } }; $matched = @($all | Where-Object { $pids.Contains([int]$_.ProcessId) }); $matched | ForEach-Object { $t = if($_.CommandLine -match '--type=([^\\s]+)'){$matches[1]}else{'browser'}; [pscustomobject]@{ pid=$_.ProcessId; type=$t; wsMB=[math]::Round($_.WorkingSetSize/1MB,1); privMB=[math]::Round($_.PrivatePageCount/1MB,1) } } | ConvertTo-Json -Compress`;
    const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-Command', cmd], { timeout: 6000 });
    const parsed = JSON.parse(stdout || '[]');
    const procs = Array.isArray(parsed) ? parsed : [parsed];
    const renderers = procs.filter((p) => p.type === 'renderer');
    return {
      maxRendererWsMB: renderers.length ? Math.max(...renderers.map((r) => r.wsMB || 0)) : 0,
      maxRendererPrivMB: renderers.length ? Math.max(...renderers.map((r) => r.privMB || 0)) : 0,
      totalWsMB: +procs.reduce((s, p) => s + (p.wsMB || 0), 0).toFixed(1),
      totalPrivMB: +procs.reduce((s, p) => s + (p.privMB || 0), 0).toFixed(1),
    };
  } catch {
    return null;
  }
}

async function runWithMemorySampling(profileToken, fn, intervalMs = 1500) {
  let peak = null;
  const timeline = [];
  let active = true;
  const poller = (async () => {
    while (active) {
      const m = await sampleChromeMemory(profileToken);
      if (m) {
        timeline.push({ t: new Date().toISOString(), ...m });
        if (!peak || m.totalWsMB > peak.totalWsMB) peak = m;
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  })();
  try {
    const result = await fn();
    active = false;
    await poller;
    const after = await sampleChromeMemory(profileToken);
    return { result, peakMem: peak, afterMem: after, memoryTimeline: timeline };
  } finally {
    active = false;
  }
}

async function ffprobeDuration(filePath) {
  const { stdout } = await execFileAsync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', filePath]);
  return parseFloat(stdout.trim());
}

async function build10MinFixture(manifest) {
  const eng1 = path.join(TRANS_DIR, 'samples/human/english-human-1.wav');
  const eng2 = path.join(TRANS_DIR, 'samples/human/english-human-2.wav');
  const eng3 = path.join(TRANS_DIR, 'samples/human/english-human-3.wav');
  const engRefs = manifest.filter((x) => x.language === 'english').map((x) => x.reference);
  // 6x (37.76 + 32.17 + 31.11) = 606.24s (> 10 minutes!)
  const files = [];
  const refs = [];
  for (let i = 0; i < 6; i++) {
    files.push(eng1, eng2, eng3);
    refs.push(...engRefs);
  }
  const listPath = path.join(TMP_DIR, 'long-10m.txt');
  fs.writeFileSync(listPath, files.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
  const wav10m = path.join(TMP_DIR, 'live-long-10m.wav');
  await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-ar', '16000', '-ac', '1', wav10m]);
  const dur = await ffprobeDuration(wav10m);
  console.log(`Built 10-minute fixture: ${dur.toFixed(2)}s`);
  return { wav10m, dur, ref10m: refs.join(' ') };
}

async function runLiveClip(page, { audioUrl, model, numThreads = 4, reference = '', recordCanvas = true, recycleEverySec = 0 }) {
  return page.evaluate(async ({ audioUrl, model, numThreads, reference, recordCanvas, recycleEverySec }) => {
    document.getElementById('model').value = model;
    document.getElementById('threads').value = String(numThreads);
    const resp = await fetch(audioUrl);
    const buf = await resp.arrayBuffer();
    const feedCtx = new AudioContext();
    const decoded = await feedCtx.decodeAudioData(buf);
    const dest = feedCtx.createMediaStreamDestination();
    const src = feedCtx.createBufferSource();
    src.buffer = decoded;
    src.connect(dest);

    const session = await window.__phase1bLive.startLiveCapture({
      sourceType: 'optimized-stream',
      mediaStream: dest.stream,
      referenceText: reference,
      recordCanvas,
      videoWidth: 1920,
      videoHeight: 1080,
      fps: 30,
      numThreads,
      recycleEverySec,
    });

    session.resetClock();
    const ended = new Promise((res) => { src.onended = res; });
    src.start(0);
    await ended;
    await new Promise((r) => setTimeout(r, 700));
    const report = await session.stop();
    await feedCtx.close();
    return report;
  }, { audioUrl, model, numThreads, reference, recordCanvas, recycleEverySec });
}

function computeBoundaryAccuracy(runs, gtByFile) {
  let matched = 0;
  let total = 0;
  const perClip = [];
  for (const r of runs) {
    const chunks = r.committedChunks || [];
    const starts = chunks.map((c) => c.timestamp[0]);
    const ends = chunks.map((c) => c.timestamp[1]);
    const gt = gtByFile[r.file] || [];
    let cMatched = 0;
    const cTotal = gt.length * 2;
    for (const u of gt) {
      if (starts.length && Math.min(...starts.map((s) => Math.abs(s - u.start))) <= 2.0) cMatched++;
      if (ends.length && Math.min(...ends.map((e) => Math.abs(e - u.end))) <= 2.0) cMatched++;
    }
    matched += cMatched;
    total += cTotal;
    perClip.push({ file: r.file, matched: cMatched, total: cTotal, pct: +((100 * cMatched) / cTotal).toFixed(1) });
  }
  return { matchedWithin2s: matched, totalBoundaries: total, pctWithin2s: +((100 * matched) / total).toFixed(1), perClip };
}

async function main() {
  const profileToken = 'focusrecorder-phase1b-opt-profile';
  const profileDir = path.join(os.tmpdir(), profileToken);
  fs.mkdirSync(profileDir, { recursive: true });

  const manifest = JSON.parse(fs.readFileSync(path.join(TRANS_DIR, 'samples/human/manifest.json'), 'utf8'));
  const englishClips = manifest.filter((x) => x.language === 'english');
  const ph1a = JSON.parse(fs.readFileSync(path.join(RESULTS_DIR, 'english-phase1a-audit.json'), 'utf8'));
  const gtByFile = Object.fromEntries(ph1a.boundaryAccuracy.details.map((d) => [d.file, d.diffs]));
  const longFixture = await build10MinFixture(manifest);

  const srv = await startServer(POC_ROOT, 8773);
  const baseUrl = 'http://localhost:8773';

  const clipsOnly = process.argv.includes('--clips-only');
  const longTinyOnly = process.argv.includes('--long-tiny');
  const outPath = path.join(RESULTS_DIR, 'phase1b-optimized-audit.json');
  const existingAudit = (clipsOnly || longTinyOnly) && fs.existsSync(outPath) ? JSON.parse(fs.readFileSync(outPath, 'utf8')) : null;
  const audit = {
    startedAt: new Date().toISOString(),
    baseline30fpsOff: existingAudit?.baseline30fpsOff ?? null,
    models: existingAudit?.models ?? {},
    boundaryComparison: existingAudit?.boundaryComparison ?? {},
    longSession10Min: existingAudit?.longSession10Min ?? null,
    longSession10MinTiny: existingAudit?.longSession10MinTiny ?? null,
  };

  // Run each configuration in a fresh browser context (same cached profileDir) so memory measurements are untainted
  async function withCleanContext(fn) {
    const ctx = await chromium.launchPersistentContext(profileDir, { channel: 'chrome', headless: true, args: ['--disable-quic'] });
    try {
      const page = await ctx.newPage();
      page.on('pageerror', (e) => console.error('[pageerror]', e.message));
      page.on('requestfailed', (r) => console.error('[reqfailed]', r.url(), r.failure()?.errorText));
      await page.goto(`${baseUrl}/live-transcription/index.html`, { waitUntil: 'networkidle' });
      return await fn(page, ctx);
    } finally {
      await ctx.close();
    }
  }

  try {
    // 1. Baseline 30fps 1080p Capture (Live OFF)
    if (!audit.baseline30fpsOff) {
      console.log('--- 1. Baseline 1080p 30fps Capture (Live OFF) ---');
    audit.baseline30fpsOff = await withCleanContext((page) =>
      runWithMemorySampling(profileToken, () =>
        page.evaluate(async () => {
          const resp = await fetch('/transcription/samples/human/english-human-1.wav');
          const buf = await resp.arrayBuffer();
          const feedCtx = new AudioContext();
          const decoded = await feedCtx.decodeAudioData(buf);
          const dest = feedCtx.createMediaStreamDestination();
          const src = feedCtx.createBufferSource();
          src.buffer = decoded;
          src.connect(dest);

          const canvas = document.createElement('canvas');
          canvas.width = 1920; canvas.height = 1080;
          const ctx2d = canvas.getContext('2d');
          const cs = canvas.captureStream(30);
          const track = cs.getVideoTracks()[0];
          let frameCount = 0, jankyFrames = 0;
          let lastAt = performance.now();
          const recStart = performance.now();
          const timer = setInterval(() => {
            const now = performance.now();
            if (frameCount > 2 && now - lastAt > 73) jankyFrames++;
            lastAt = now;
            frameCount++;
            ctx2d.fillStyle = '#141a24';
            ctx2d.fillRect(0, 0, 1920, 1080);
            ctx2d.fillStyle = '#58a6ff';
            ctx2d.fillRect((frameCount * 16) % 1800, 120, 120, 80);
            track.requestFrame?.();
          }, 1000 / 30);
          const combined = new MediaStream([track, ...dest.stream.getAudioTracks()]);
          const mr = new MediaRecorder(combined, { mimeType: 'video/webm;codecs=vp8,opus', videoBitsPerSecond: 6_000_000 });
          const blobs = [];
          let recorderErrors = 0;
          mr.ondataavailable = (e) => { if (e.data?.size) blobs.push(e.data); };
          mr.onerror = () => { recorderErrors++; };
          const stopped = new Promise((r) => { mr.onstop = r; });
          mr.start(1000);
          const ended = new Promise((r) => { src.onended = r; });
          src.start(0);
          await ended;
          clearInterval(timer);
          const stopAt = performance.now();
          mr.requestData?.();
          mr.stop();
          await stopped;
          cs.getTracks().forEach((t) => t.stop());
          await feedCtx.close();
          const elapsedSec = (stopAt - recStart) / 1000;
          return { recordedBytes: new Blob(blobs).size, elapsedSec: +elapsedSec.toFixed(3), frameCount, avgFps: +(frameCount / elapsedSec).toFixed(2), jankyFrames, recorderErrors };
        })
      )
    );
      console.log('  Baseline 30fps OFF:', JSON.stringify(audit.baseline30fpsOff.result), 'peakMem:', audit.baseline30fpsOff.peakMem);
    }

    // Pre-warm Base and Tiny models in Cache Storage before timed benchmarks
    console.log('--- Pre-warming Base and Tiny models in persistent cache ---');
    await withCleanContext((page) =>
      page.evaluate(async () => {
        for (const m of ['Xenova/whisper-base', 'Xenova/whisper-tiny']) {
          const w = new Worker('./live-worker.js', { type: 'module' });
          await new Promise((res, rej) => {
            w.onmessage = (e) => {
              if (e.data?.type === 'ready') res();
              else if (e.data?.type === 'error') rej(new Error(e.data.message));
            };
            w.onerror = (e) => rej(new Error(e?.message || 'worker err'));
            w.postMessage({ type: 'init', model: m, numThreads: 4 });
          });
          w.terminate();
        }
      })
    );
    console.log('  Models cached!');

    // 2. Compare Optimized Base (q8, 4 threads) vs Optimized Tiny (q8, 4 threads) in clean sessions
    const configs = [
      { id: 'base-q8-t4', model: 'Xenova/whisper-base', numThreads: 4 },
      { id: 'tiny-q8-t4', model: 'Xenova/whisper-tiny', numThreads: 4 },
    ];
    if (!longTinyOnly) {
      for (const cfg of configs) {
        console.log(`--- 2. Optimized Live 1080p Benchmark: ${cfg.id} ---`);
        const runs = [];
        for (const clip of englishClips) {
          const exec = await withCleanContext((page) =>
            runWithMemorySampling(profileToken, () =>
              runLiveClip(page, {
                audioUrl: `/transcription/${clip.url}`,
                model: cfg.model,
                numThreads: cfg.numThreads,
                reference: clip.reference,
                recordCanvas: true,
              })
            )
          );
          const r = exec.result;
          const partials = r.partialLatenciesMs || [];
          const avgPart = partials.length ? +(partials.reduce((a, b) => a + b, 0) / partials.length).toFixed(1) : 0;
          const maxPart = partials.length ? Math.max(...partials) : 0;
          const entry = {
            file: clip.url.split('/').pop(),
            wer: r.accuracy?.wordErrorRate,
            sustainedWallRtf: r.sustainedWallRtf,
            finalWindowRtf: r.finalWindowRtf,
            partialCount: partials.length,
            avgPartialMs: avgPart,
            maxPartialMs: maxPart,
            committedChunks: r.committedChunks,
            recordingImpact: r.recordingImpact,
            maxMainThreadLagMs: r.maxMainThreadLagMs,
            controllerStats: r.controllerStats,
            peakMem: exec.peakMem,
            afterMem: exec.afterMem,
          };
          runs.push(entry);
          console.log(
            `  [${cfg.id}] ${entry.file}: WER=${(entry.wer * 100).toFixed(1)}% wallRTF=${entry.sustainedWallRtf} winRTF=${entry.finalWindowRtf} maxPart=${maxPart}ms FPS=${entry.recordingImpact.avgFps} jank=${entry.recordingImpact.jankyFrames} rendWS=${exec.peakMem?.maxRendererWsMB}MB totWS=${exec.peakMem?.totalWsMB}MB`
          );
        }
        audit.models[cfg.id] = runs;
        audit.boundaryComparison[cfg.id] = computeBoundaryAccuracy(runs, gtByFile);
        console.log(`  [${cfg.id}] Boundary accuracy:`, JSON.stringify(audit.boundaryComparison[cfg.id]));
      }
    }

    // 3. Pick best candidate for 10-minute (606s) continuous 1080p recording validation
    const scoreCfg = (id) => {
      const runs = audit.models[id];
      const maxWer = Math.max(...runs.map((r) => r.wer));
      const maxRtf = Math.max(...runs.map((r) => r.sustainedWallRtf));
      const maxPart = Math.max(...runs.map((r) => r.maxPartialMs));
      const maxTotWs = Math.max(...runs.map((r) => r.peakMem?.totalWsMB || 0));
      const maxRendWs = Math.max(...runs.map((r) => r.peakMem?.maxRendererWsMB || 0));
      return { id, maxWer, maxRtf, maxPart, maxRendWs, maxTotWs, passesAllStrict: maxWer <= 0.25 && maxRtf <= 0.5 && maxPart <= 3500 && maxTotWs <= 2048 };
    };
    const sBase = scoreCfg('base-q8-t4');
    const sTiny = scoreCfg('tiny-q8-t4');
    console.log('Candidate summary:', JSON.stringify({ sBase, sTiny }));

    // Use Base if it passes WER/RTF/partial/renderer<=2GB (or if Tiny also fails WER); use Tiny if Tiny passes WER and Base exceeds memory/RTF
    const winner = sTiny.passesAllStrict ? { model: 'Xenova/whisper-tiny', numThreads: 4, id: 'tiny-q8-t4' }
      : (sBase.maxWer <= 0.25 && sBase.maxRtf < 1.0 && sBase.maxPart <= 3500) ? { model: 'Xenova/whisper-base', numThreads: 4, id: 'base-q8-t4' }
      : sTiny.maxWer <= 0.25 ? { model: 'Xenova/whisper-tiny', numThreads: 4, id: 'tiny-q8-t4' }
      : { model: 'Xenova/whisper-base', numThreads: 4, id: 'base-q8-t4' };

    if (!clipsOnly) {
      const targetCfg = longTinyOnly ? { model: 'Xenova/whisper-tiny', numThreads: 4, id: 'tiny-q8-t4' } : winner;
      console.log(`--- 3. Continuous 10-Minute (606.24s) 1080p Recording Validation (${targetCfg.id}, recycleEverySec=180) ---`);
      const long10Exec = await withCleanContext((page) =>
        runWithMemorySampling(
          profileToken,
          () =>
            runLiveClip(page, {
              audioUrl: '/live-transcription/_tmp_1b_opt/live-long-10m.wav',
              model: targetCfg.model,
              numThreads: targetCfg.numThreads,
              reference: longFixture.ref10m,
              recordCanvas: true,
              recycleEverySec: 180,
            }),
          10000
        )
      );
      const lr = long10Exec.result;
      const lp = lr.partialLatenciesMs || [];
      const longSummary = {
        configId: targetCfg.id,
        model: targetCfg.model,
        durationSeconds: longFixture.dur,
        wer: lr.accuracy?.wordErrorRate,
        sustainedWallRtf: lr.sustainedWallRtf,
        finalWindowRtf: lr.finalWindowRtf,
        avgPartialMs: lp.length ? +(lp.reduce((a, b) => a + b, 0) / lp.length).toFixed(1) : 0,
        maxPartialMs: lp.length ? Math.max(...lp) : 0,
        committedChunkCount: lr.committedChunks.length,
        timestampsMonotonic: lr.committedChunks.every((c, idx, arr) => c.timestamp[0] <= c.timestamp[1] && (idx === 0 || c.timestamp[0] >= arr[idx - 1].timestamp[1] - 0.01)),
        workerRecycleCount: lr.workerRecycleCount,
        recordingImpact: lr.recordingImpact,
        maxMainThreadLagMs: lr.maxMainThreadLagMs,
        controllerStats: lr.controllerStats,
        peakMem: long10Exec.peakMem,
        afterMem: long10Exec.afterMem,
        memoryTimeline: long10Exec.memoryTimeline,
      };
      if (longTinyOnly) audit.longSession10MinTiny = longSummary;
      else audit.longSession10Min = longSummary;
      console.log(
        `  10-min [${targetCfg.id}]: WER=${(lr.accuracy.wordErrorRate * 100).toFixed(1)}% wallRTF=${lr.sustainedWallRtf} maxPart=${longSummary.maxPartialMs}ms FPS=${lr.recordingImpact.avgFps} jank=${lr.recordingImpact.jankyFrames} err=${lr.recordingImpact.recorderErrors} recycles=${lr.workerRecycleCount} peakRendWS=${long10Exec.peakMem?.maxRendererWsMB}MB peakTotWS=${long10Exec.peakMem?.totalWsMB}MB`
      );
    }

    audit.finishedAt = new Date().toISOString();
    fs.writeFileSync(outPath, JSON.stringify(audit, null, 2));
    console.log('SAVED', outPath);
  } finally {
    srv.close();
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
