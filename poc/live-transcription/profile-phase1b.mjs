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
const TRANS_DIR = path.join(POC_ROOT, 'transcription');
const MIME = { '.html':'text/html;charset=utf-8', '.mjs':'application/javascript;charset=utf-8', '.js':'application/javascript;charset=utf-8', '.wav':'audio/wav' };

function startServer(rootDir, port = 8772) {
  const srv = http.createServer((req, res) => {
    const rel = (req.url || '/').split('?')[0].replace(/^\/+/, '');
    const fp = path.resolve(rootDir, rel);
    if (!fs.existsSync(fp) || fs.statSync(fp).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    });
    fs.createReadStream(fp).pipe(res);
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve(srv)));
}

async function sampleMem(token) {
  const cmd = `$all = Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'chrome' }; $roots = @($all | Where-Object { $_.CommandLine -like '*${token}*' } | Select-Object -ExpandProperty ProcessId); $pids = [System.Collections.Generic.HashSet[int]]::new(); foreach($r in $roots){ [void]$pids.Add([int]$r) }; $changed = $true; while($changed){ $changed = $false; foreach($p in $all){ if($pids.Contains([int]$p.ParentProcessId) -and -not $pids.Contains([int]$p.ProcessId)){ [void]$pids.Add([int]$p.ProcessId); $changed = $true } } }; $matched = @($all | Where-Object { $pids.Contains([int]$_.ProcessId) }); $matched | ForEach-Object { $t = if($_.CommandLine -match '--type=([^\\s]+)'){$matches[1]}else{'browser'}; [pscustomobject]@{ pid=$_.ProcessId; type=$t; wsMB=[math]::Round($_.WorkingSetSize/1MB,1); privMB=[math]::Round($_.PrivatePageCount/1MB,1) } } | ConvertTo-Json -Compress`;
  const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-Command', cmd], { timeout: 6000 });
  const parsed = JSON.parse(stdout || '[]');
  const procs = Array.isArray(parsed) ? parsed : [parsed];
  const rends = procs.filter((p) => p.type === 'renderer');
  return {
    maxRendererWsMB: rends.length ? Math.max(...rends.map((r) => r.wsMB || 0)) : 0,
    maxRendererPrivMB: rends.length ? Math.max(...rends.map((r) => r.privMB || 0)) : 0,
    totalWsMB: +procs.reduce((s, p) => s + (p.wsMB || 0), 0).toFixed(1),
    totalPrivMB: +procs.reduce((s, p) => s + (p.privMB || 0), 0).toFixed(1),
  };
}

async function main() {
  const token = 'focusrecorder-1b-profile';
  const dir = path.join(os.tmpdir(), token);
  fs.mkdirSync(dir, { recursive: true });
  const srv = await startServer(POC_ROOT, 8772);
  const ctx = await chromium.launchPersistentContext(dir, { channel: 'chrome', headless: true });

  try {
    const page = await ctx.newPage();
    await page.goto('http://localhost:8772/live-transcription/index.html', { waitUntil: 'networkidle' });

    // 1. Profile Baseline 1080p 30fps (timer-driven matching useRecorder.js) for 15s
    let peakBase30 = await sampleMem(token);
    let polling = true;
    const poller30 = (async () => { while (polling) { const m = await sampleMem(token); if (m.totalWsMB > peakBase30.totalWsMB) peakBase30 = m; await new Promise((r) => setTimeout(r, 800)); } })();
    const base30 = await page.evaluate(async () => {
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
      let frames = 0;
      const timer = setInterval(() => {
        frames++;
        ctx2d.fillStyle = '#141a24';
        ctx2d.fillRect(0, 0, 1920, 1080);
        ctx2d.fillStyle = '#58a6ff';
        ctx2d.fillRect((frames * 8) % 1800, 120, 120, 80);
        track.requestFrame?.();
      }, 1000 / 30);
      const combined = new MediaStream([track, ...dest.stream.getAudioTracks()]);
      const mr = new MediaRecorder(combined, { mimeType: 'video/webm;codecs=vp8,opus', videoBitsPerSecond: 6_000_000 });
      const blobs = [];
      mr.ondataavailable = (e) => { if (e.data?.size) blobs.push(e.data); };
      const stopped = new Promise((r) => { mr.onstop = r; });
      mr.start(1000);
      src.start(0);
      await new Promise((r) => setTimeout(r, 15000));
      clearInterval(timer);
      src.stop();
      mr.stop();
      await stopped;
      cs.getTracks().forEach((t) => t.stop());
      await feedCtx.close();
      return { frames, fps: +(frames / 15).toFixed(2), bytes: new Blob(blobs).size };
    });
    polling = false;
    await poller30;
    console.log('1. Baseline 1080p 30fps (15s):', base30, 'mem:', peakBase30);

    // 2. Profile numThreads (1, 2, 4) across Base q8 and Tiny q8 on windows [2s, 4s, 8s, 12s]
    for (const model of ['Xenova/whisper-base', 'Xenova/whisper-tiny']) {
      for (const threads of [1, 2, 4]) {
        const p2 = await ctx.newPage();
        await p2.goto('http://localhost:8772/live-transcription/index.html', { waitUntil: 'networkidle' });
        let peakM = await sampleMem(token);
        let runPoll = true;
        const pl = (async () => { while (runPoll) { const m = await sampleMem(token); if (m.totalWsMB > peakM.totalWsMB) peakM = m; await new Promise((r) => setTimeout(r, 600)); } })();

        const res = await p2.evaluate(async ({ model, threads }) => {
          const resp = await fetch('/transcription/samples/human/english-human-1.wav');
          const ab = await resp.arrayBuffer();
          const actx = new AudioContext({ sampleRate: 16000 });
          const audio = await actx.decodeAudioData(ab);
          const full = audio.getChannelData(0).slice();
          await actx.close();

          const wCode = `
            import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';
            env.backends.onnx.wasm.numThreads = ${threads};
            let p = null;
            self.onmessage = async (e) => {
              if (!p) p = await pipeline('automatic-speech-recognition', '${model}', { device: 'wasm', dtype: 'q8' });
              const t0 = performance.now();
              const out = await p(e.data.pcm, { task: 'transcribe', language: 'english', return_timestamps: true });
              self.postMessage({ sec: e.data.sec, ms: +(performance.now() - t0).toFixed(0), text: out.text.trim() });
            };
            self.postMessage({ workerReady: true });
          `;
          const wUrl = URL.createObjectURL(new Blob([wCode], { type: 'application/javascript' }));
          const w = new Worker(wUrl, { type: 'module' });
          await new Promise((res) => { w.onmessage = (e) => { if (e.data?.workerReady) res(); }; });
          const stats = [];
          for (const sec of [2, 4, 8, 12]) {
            const slice = full.slice(0, sec * 16000);
            const r = await new Promise((res) => {
              w.onmessage = (e) => res(e.data);
              w.postMessage({ sec, pcm: slice }, [slice.buffer]);
            });
            stats.push({ sec: r.sec, ms: r.ms, rtf: +(r.ms / 1000 / r.sec).toFixed(3), len: r.text.length });
          }
          w.terminate();
          URL.revokeObjectURL(wUrl);
          return stats;
        }, { model, threads });
        runPoll = false;
        await pl;
        await p2.close();
        await new Promise((r) => setTimeout(r, 1000));
        console.log(`2. ${model} threads=${threads}:`, JSON.stringify(res), 'peakMem:', peakM);
      }
    }
  } finally {
    await ctx.close();
    srv.close();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
