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
const TMP_DIR = path.join(LIVE_DIR, '_tmp_1b');
fs.mkdirSync(RESULTS_DIR, { recursive: true });
fs.mkdirSync(TMP_DIR, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
};

function startServer(rootDir, port = 8769) {
  const srv = http.createServer((req, res) => {
    const cleanUrl = (req.url || '/').split('?')[0];
    const rel = cleanUrl === '/' ? 'live-transcription/index.html' : cleanUrl.replace(/^\/+/, '');
    const filePath = path.resolve(rootDir, rel);
    if (!filePath.startsWith(rootDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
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
    const maxRendererWsMB = renderers.length ? Math.max(...renderers.map((r) => r.wsMB || 0)) : 0;
    const maxRendererPrivMB = renderers.length ? Math.max(...renderers.map((r) => r.privMB || 0)) : 0;
    return {
      procs: procs.filter((p) => p.wsMB > 5),
      maxRendererWsMB,
      maxRendererPrivMB,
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
        timeline.push({ t: new Date().toISOString(), maxRendererWsMB: m.maxRendererWsMB, totalWsMB: m.totalWsMB, totalPrivMB: m.totalPrivMB });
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

async function attachNetworkTracker(context, page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  const pending = new Map();
  const events = [];
  cdp.on('Network.requestWillBeSent', (ev) => {
    pending.set(ev.requestId, { url: ev.request.url, method: ev.request.method, status: null, encodedBytes: 0 });
  });
  cdp.on('Network.responseReceived', (ev) => {
    const item = pending.get(ev.requestId);
    if (item) item.status = ev.response.status;
  });
  cdp.on('Network.loadingFinished', (ev) => {
    const item = pending.get(ev.requestId);
    if (!item) return;
    item.encodedBytes = ev.encodedDataLength || 0;
    events.push(item);
    pending.delete(ev.requestId);
  });
  return { snapshot: () => [...events, ...pending.values()] };
}

async function ffprobeDuration(filePath) {
  const { stdout } = await execFileAsync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', filePath]);
  return parseFloat(stdout.trim());
}

async function buildFixtures(manifest) {
  console.log('--- Building Phase 1B audio fixtures (silence+speech, 202s long clip) ---');
  const eng1 = path.join(TRANS_DIR, 'samples/human/english-human-1.wav');
  const eng2 = path.join(TRANS_DIR, 'samples/human/english-human-2.wav');
  const eng3 = path.join(TRANS_DIR, 'samples/human/english-human-3.wav');

  // 10s speech + 10s silence + 10s speech = 30s WAV
  const sil10 = path.join(TMP_DIR, 'sil10.wav');
  const segA = path.join(TMP_DIR, 'segA.wav');
  const segB = path.join(TMP_DIR, 'segB.wav');
  await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '10', sil10]);
  await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', eng1, '-t', '10', segA]);
  await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', eng2, '-t', '10', segB]);
  const silList = path.join(TMP_DIR, 'sil-list.txt');
  fs.writeFileSync(silList, `file '${segA.replace(/'/g, "'\\''")}'\nfile '${sil10.replace(/'/g, "'\\''")}'\nfile '${segB.replace(/'/g, "'\\''")}'\n`);
  const speechSilenceWav = path.join(TMP_DIR, 'live-speech-silence.wav');
  await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', silList, '-ar', '16000', '-ac', '1', speechSilenceWav]);

  // 3.37-minute (202.08s) continuous long session WAV (2x english-human-1,2,3)
  const engRefs = manifest.filter((x) => x.language === 'english').map((x) => x.reference);
  const longRef = [...engRefs, ...engRefs].join(' ');
  const longList = path.join(TMP_DIR, 'long-live.txt');
  fs.writeFileSync(longList, [eng1, eng2, eng3, eng1, eng2, eng3].map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
  const longWav = path.join(TMP_DIR, 'live-long-202s.wav');
  await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', longList, '-ar', '16000', '-ac', '1', longWav]);
  const longDur = await ffprobeDuration(longWav);
  console.log(`  202s long fixture duration: ${longDur.toFixed(2)}s`);

  return { speechSilenceWav, longWav, longDur, longRef };
}

async function runRealTimeStreamTest(page, { audioUrl, model, reference = '', recordCanvas = true }) {
  return page.evaluate(async ({ audioUrl, model, reference, recordCanvas }) => {
    document.getElementById('model').value = model;
    const resp = await fetch(audioUrl);
    const buf = await resp.arrayBuffer();
    const feedCtx = new AudioContext();
    const decoded = await feedCtx.decodeAudioData(buf);
    const dest = feedCtx.createMediaStreamDestination();
    const src = feedCtx.createBufferSource();
    src.buffer = decoded;
    src.connect(dest);

    const session = await window.__phase1bLive.startLiveCapture({
      sourceType: 'simulated-stream',
      mediaStream: dest.stream,
      referenceText: reference,
      recordCanvas,
      videoWidth: 1920,
      videoHeight: 1080,
      fps: 30,
    });

    const ended = new Promise((res) => { src.onended = res; });
    src.start(0);
    await ended;
    // Allow 0.8s tail silence for VAD silence commit
    await new Promise((r) => setTimeout(r, 850));
    const report = await session.stop();
    await feedCtx.close();
    return report;
  }, { audioUrl, model, reference, recordCanvas });
}

async function main() {
  const profileToken = 'focusrecorder-phase1b-profile';
  const profileDir = path.join(os.tmpdir(), profileToken);
  fs.mkdirSync(profileDir, { recursive: true });

  const manifest = JSON.parse(fs.readFileSync(path.join(TRANS_DIR, 'samples/human/manifest.json'), 'utf8'));
  const englishClips = manifest.filter((x) => x.language === 'english');
  const fixtures = await buildFixtures(manifest);

  const srv = await startServer(POC_ROOT, 8769);
  const baseUrl = 'http://localhost:8769';
  const eng1Abs = path.join(TRANS_DIR, 'samples/human/english-human-1.wav');

  const audit = {
    startedAt: new Date().toISOString(),
    baselineCaptureOff: null,
    realMicPauseResumeStop: null,
    audioFreeScreenCapture: null,
    screenWithAudioCapture: null,
    liveModels: {},
    silenceHallucinationTest: null,
    backpressureTest: null,
    longSession3Min: null,
    networkPrivacy: null,
  };

  let context = await chromium.launchPersistentContext(profileDir, {
    channel: 'chrome',
    headless: true,
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${eng1Abs}`,
    ],
  });

  try {
    const page = await context.newPage();
    const tracker = await attachNetworkTracker(context, page);
    page.on('pageerror', (err) => console.error('[pageerror]', err.message));
    await page.goto(`${baseUrl}/live-transcription/index.html`, { waitUntil: 'networkidle' });

    // 1. Baseline 1080p 30fps MediaRecorder Capture (Live Transcription OFF)
    console.log('--- 1. Baseline 1080p MediaRecorder (Live Transcription OFF) ---');
    const baseExec = await runWithMemorySampling(profileToken, () =>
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
        canvas.width = 1920;
        canvas.height = 1080;
        const ctx2d = canvas.getContext('2d');
        let frameCount = 0, jankyFrames = 0, drawActive = true;
        let lastAt = performance.now();
        const recStart = performance.now();
        const loop = () => {
          if (!drawActive) return;
          const now = performance.now();
          if (frameCount > 2 && now - lastAt > 50) jankyFrames++;
          lastAt = now;
          frameCount++;
          ctx2d.fillStyle = '#141a24';
          ctx2d.fillRect(0, 0, 1920, 1080);
          ctx2d.fillStyle = '#58a6ff';
          ctx2d.fillRect((frameCount * 8) % 1800, 120, 120, 80);
          requestAnimationFrame(loop);
        };
        requestAnimationFrame(loop);
        const cs = canvas.captureStream(30);
        const combined = new MediaStream([...cs.getVideoTracks(), ...dest.stream.getAudioTracks()]);
        const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp8,opus') ? 'video/webm;codecs=vp8,opus' : 'video/webm';
        const mr = new MediaRecorder(combined, { mimeType: mime, videoBitsPerSecond: 6_000_000 });
        const blobs = [];
        let errors = 0;
        mr.ondataavailable = (e) => { if (e.data?.size) blobs.push(e.data); };
        mr.onerror = () => { errors++; };
        const stopped = new Promise((r) => { mr.onstop = r; });
        mr.start(1000);
        const ended = new Promise((r) => { src.onended = r; });
        src.start(0);
        await ended;
        drawActive = false;
        const stopAt = performance.now();
        mr.requestData?.();
        mr.stop();
        await stopped;
        cs.getTracks().forEach((t) => t.stop());
        await feedCtx.close();
        const elapsedSec = (stopAt - recStart) / 1000;
        return {
          mime,
          recordedBytes: new Blob(blobs, { type: mime }).size,
          elapsedSec: +elapsedSec.toFixed(3),
          frameCount,
          avgFps: +(frameCount / elapsedSec).toFixed(2),
          jankyFrames,
          recorderErrors: errors,
        };
      })
    );
    audit.baselineCaptureOff = { ...baseExec.result, peakMem: baseExec.peakMem };
    console.log('  Baseline OFF:', JSON.stringify(baseExec.result), 'peakRendererWS:', baseExec.peakMem?.maxRendererWsMB, 'totalWS:', baseExec.peakMem?.totalWsMB);

    // 2. Real getUserMedia Mic Capture + Pause / Resume / Stop / Worker Cleanup
    console.log('--- 2. Real getUserMedia Mic + Pause / Resume / Stop / Cleanup ---');
    const micExec = await runWithMemorySampling(profileToken, async () => {
      await page.selectOption('#model', 'Xenova/whisper-base');
      await page.click('#startMic');
      let lastSt = '';
      const stPoll = setInterval(async () => {
        try {
          const st = await page.textContent('#status');
          if (st && st !== lastSt) { console.log('  [mic status]', st); lastSt = st; }
        } catch {}
      }, 2500);
      try {
        await page.waitForFunction(() => {
          const st = document.getElementById('status')?.textContent || '';
          if (st.includes('error')) throw new Error(st);
          return st.startsWith('Live transcription active');
        }, null, { timeout: 360000 });
      } finally {
        clearInterval(stPoll);
      }
      await new Promise((r) => setTimeout(r, 12000));
      await page.click('#pauseBtn');
      await new Promise((r) => setTimeout(r, 3500));
      const pausedStats = await page.evaluate(() => window.__phase1bLive.getStats());
      await page.click('#resumeBtn');
      await new Promise((r) => setTimeout(r, 8000));
      await page.click('#stopBtn');
      await page.waitForFunction(() => document.getElementById('status')?.textContent === 'Stopped & Worker terminated', null, { timeout: 45000 });
      return { pausedStats, report: await page.evaluate(() => window.__phase1bLive.getLastReport()) };
    });
    await new Promise((r) => setTimeout(r, 1200));
    const postMicMem = await sampleChromeMemory(profileToken);
    audit.realMicPauseResumeStop = {
      pausedFramesIgnored: micExec.result.report.controllerStats.pausedFramesIgnored,
      committedText: micExec.result.report.committedText,
      committedChunks: micExec.result.report.committedChunks,
      loadMs: micExec.result.report.loadMs,
      peakMem: micExec.peakMem,
      afterWorkerTerminateMem: postMicMem,
    };
    console.log('  Mic pause/resume/stop -> pausedIgnored:', micExec.result.report.controllerStats.pausedFramesIgnored, 'chunks:', micExec.result.report.committedChunks.length, 'peakRendWS:', micExec.peakMem?.maxRendererWsMB, 'afterTerminateRendWS:', postMicMem?.maxRendererWsMB);

    // 3. Audio-Free Screen Capture + Screen-with-Audio Capture Checks
    console.log('--- 3. Audio-Free Screen & Screen+Audio Capture Checks ---');
    audit.audioFreeScreenCapture = await page.evaluate(async () => {
      const c = document.createElement('canvas');
      c.width = 640; c.height = 360;
      const s = c.captureStream(15);
      const out = await window.__phase1bLive.startLiveCapture({ sourceType: 'screen', mediaStream: s });
      s.getTracks().forEach((t) => t.stop());
      return out;
    });
    console.log('  Audio-free screen -> outcome:', audit.audioFreeScreenCapture.outcome);

    audit.screenWithAudioCapture = await page.evaluate(async () => {
      const resp = await fetch('/transcription/samples/human/english-human-1.wav');
      const buf = await resp.arrayBuffer();
      const ctx = new AudioContext();
      const decoded = await ctx.decodeAudioData(buf);
      const dest = ctx.createMediaStreamDestination();
      const src = ctx.createBufferSource();
      src.buffer = decoded;
      src.connect(dest);
      const c = document.createElement('canvas');
      c.width = 1280; c.height = 720;
      const cs = c.captureStream(15);
      const combined = new MediaStream([...cs.getVideoTracks(), ...dest.stream.getAudioTracks()]);
      const session = await window.__phase1bLive.startLiveCapture({ sourceType: 'screen', mediaStream: combined, recordCanvas: false });
      src.start(0);
      await new Promise((r) => setTimeout(r, 8500));
      src.stop();
      const rep = await session.stop();
      cs.getTracks().forEach((t) => t.stop());
      await ctx.close();
      return { outcome: rep.outcome, committedText: rep.committedText, chunks: rep.committedChunks.length };
    });
    console.log('  Screen+audio -> outcome:', audit.screenWithAudioCapture.outcome, 'chunks:', audit.screenWithAudioCapture.chunks);

    // 4. Head-to-Head Live Benchmark: Whisper Base q8 WASM vs Whisper Tiny q8 WASM (with 1080p MediaRecorder ON)
    for (const model of ['Xenova/whisper-base', 'Xenova/whisper-tiny']) {
      console.log(`--- 4. Live 1080p Benchmark: ${model} (q8 WASM) ---`);
      const modelRuns = [];
      for (const clip of englishClips) {
        const url = `/transcription/${clip.url}`;
        const exec = await runWithMemorySampling(profileToken, () =>
          runRealTimeStreamTest(page, { audioUrl: url, model, reference: clip.reference, recordCanvas: true })
        );
        const r = exec.result;
        const partials = r.partialLatenciesMs || [];
        const maxPartialMs = partials.length ? Math.max(...partials) : 0;
        const avgPartialMs = partials.length ? +(partials.reduce((a, b) => a + b, 0) / partials.length).toFixed(1) : 0;
        modelRuns.push({
          file: clip.url.split('/').pop(),
          loadMs: r.loadMs,
          wer: r.accuracy?.wordErrorRate,
          sustainedWallRtf: r.sustainedWallRtf,
          finalWindowRtf: r.finalWindowRtf,
          partialCount: partials.length,
          avgPartialMs,
          maxPartialMs,
          committedChunks: r.committedChunks,
          recordingImpact: r.recordingImpact,
          maxMainThreadLagMs: r.maxMainThreadLagMs,
          controllerStats: r.controllerStats,
          peakMem: exec.peakMem,
          afterMem: exec.afterMem,
        });
        console.log(
          `  [${model}] ${clip.url.split('/').pop()}: WER=${(r.accuracy.wordErrorRate * 100).toFixed(1)}% wallRTF=${r.sustainedWallRtf} avgPartial=${avgPartialMs}ms maxPartial=${maxPartialMs}ms FPS=${r.recordingImpact.avgFps} jank=${r.recordingImpact.jankyFrames} rendWS=${exec.peakMem?.maxRendererWsMB}MB totWS=${exec.peakMem?.totalWsMB}MB`
        );
      }
      audit.liveModels[model] = modelRuns;
    }

    // 5. Silence + Speech Hallucination Guard Test (10s speech + 10s silence + 10s speech)
    console.log('--- 5. Live Silence & Hallucination Guard Test (30s) ---');
    const silExec = await runWithMemorySampling(profileToken, () =>
      runRealTimeStreamTest(page, {
        audioUrl: '/live-transcription/_tmp_1b/live-speech-silence.wav',
        model: 'Xenova/whisper-base',
        reference: '',
        recordCanvas: false,
      })
    );
    const silRep = silExec.result;
    const ghostInSilence = silRep.committedChunks.filter((c) => c.timestamp[0] >= 10.5 && c.timestamp[1] <= 19.5);
    audit.silenceHallucinationTest = {
      committedChunks: silRep.committedChunks,
      ghostChunksInside10to19_5s: ghostInSilence.length,
      silentFramesSkipped: silRep.controllerStats.silentFramesSkipped,
      committedText: silRep.committedText,
    };
    console.log('  Silence test -> ghostInSilence:', ghostInSilence.length, 'silentFramesSkipped:', silRep.controllerStats.silentFramesSkipped, 'chunks:', silRep.committedChunks.map((c) => c.timestamp));

    // 6. Backpressure & Bounded Queue Stress Test (rapid burst 60s of speech frames)
    console.log('--- 6. Backpressure & Bounded Queue Stress Test ---');
    audit.backpressureTest = await page.evaluate(async () => {
      const { StreamingWindowController } = await import('./streaming-engine.mjs');
      const ctrl = new StreamingWindowController({ maxBufferedFrames: 120, maxPendingJobs: 2, partialIntervalSec: 1.0, maxWindowSec: 8.0 });
      const pcm = new Float32Array(1600).fill(0.05);
      let peakBuffered = 0;
      let peakPending = 0;
      for (let i = 0; i < 600; i++) {
        const jobs = ctrl.pushFrame({ pcm, rms: 0.05, peak: 0.05, startSec: i * 0.1, endSec: (i + 1) * 0.1 });
        for (const j of jobs) ctrl.enqueueJob(j);
        if (ctrl.frames.length > peakBuffered) peakBuffered = ctrl.frames.length;
        if (ctrl.pendingJobs.length > peakPending) peakPending = ctrl.pendingJobs.length;
      }
      return {
        peakBufferedFrames: peakBuffered,
        maxBufferedLimit: ctrl.maxBufferedFrames,
        peakPendingJobs: peakPending,
        maxPendingLimit: ctrl.maxPendingJobs,
        stats: ctrl.stats,
      };
    });
    console.log('  Backpressure -> peakBuf:', audit.backpressureTest.peakBufferedFrames, '<=120, peakPending:', audit.backpressureTest.peakPendingJobs, '<=2, coalesced:', audit.backpressureTest.stats.partialCoalesced);

    // 7. Long-Session Live Stability (~202s = 3.37 min continuous capture + 1080p MediaRecorder)
    // Choose Base if Base passed WER<=25%, sustainedWallRtf<1.0, and avgPartialMs<=3500; else Tiny
    const baseRuns = audit.liveModels['Xenova/whisper-base'];
    const baseMaxAvgPartial = Math.max(...baseRuns.map((r) => r.avgPartialMs));
    const baseMaxRtf = Math.max(...baseRuns.map((r) => r.sustainedWallRtf));
    const longModel = baseMaxRtf < 1.0 && baseMaxAvgPartial <= 3500 ? 'Xenova/whisper-base' : 'Xenova/whisper-tiny';
    console.log(`--- 7. Long-Session Live Stability (202s continuous capture + 1080p MediaRecorder, model=${longModel}) ---`);

    const longExec = await runWithMemorySampling(
      profileToken,
      () => runRealTimeStreamTest(page, { audioUrl: '/live-transcription/_tmp_1b/live-long-202s.wav', model: longModel, reference: fixtures.longRef, recordCanvas: true }),
      5000
    );
    await new Promise((r) => setTimeout(r, 1200));
    const postLongMem = await sampleChromeMemory(profileToken);
    const lr = longExec.result;
    audit.longSession3Min = {
      model: longModel,
      durationSeconds: fixtures.longDur,
      wer: lr.accuracy?.wordErrorRate,
      sustainedWallRtf: lr.sustainedWallRtf,
      finalWindowRtf: lr.finalWindowRtf,
      avgPartialMs: lr.partialLatenciesMs.length ? +(lr.partialLatenciesMs.reduce((a, b) => a + b, 0) / lr.partialLatenciesMs.length).toFixed(1) : 0,
      maxPartialMs: lr.partialLatenciesMs.length ? Math.max(...lr.partialLatenciesMs) : 0,
      committedChunkCount: lr.committedChunks.length,
      timestampsMonotonic: lr.committedChunks.every((c, idx, arr) => c.timestamp[0] <= c.timestamp[1] && (idx === 0 || c.timestamp[0] >= arr[idx - 1].timestamp[1] - 0.01)),
      recordingImpact: lr.recordingImpact,
      maxMainThreadLagMs: lr.maxMainThreadLagMs,
      controllerStats: lr.controllerStats,
      peakMem: longExec.peakMem,
      afterTerminateMem: postLongMem,
      memoryTimeline: longExec.memoryTimeline,
    };
    console.log(
      `  Long 202s [${longModel}]: WER=${(lr.accuracy.wordErrorRate * 100).toFixed(1)}% wallRTF=${lr.sustainedWallRtf} chunks=${lr.committedChunks.length} FPS=${lr.recordingImpact.avgFps} jank=${lr.recordingImpact.jankyFrames} peakRendWS=${longExec.peakMem?.maxRendererWsMB}MB afterTerminateRendWS=${postLongMem?.maxRendererWsMB}MB`
    );

    const netEvents = tracker.snapshot();
    audit.networkPrivacy = {
      totalRequests: netEvents.length,
      nonGetCount: netEvents.filter((e) => e.method !== 'GET').length,
    };
    audit.finishedAt = new Date().toISOString();

    const outPath = path.join(RESULTS_DIR, 'phase1b-live-audit.json');
    fs.writeFileSync(outPath, JSON.stringify(audit, null, 2));
    console.log('ALL PHASE 1B BENCHMARKS COMPLETE! Saved to', outPath);
  } finally {
    await context.close();
    srv.close();
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
