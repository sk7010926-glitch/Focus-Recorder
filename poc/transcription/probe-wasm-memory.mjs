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
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wav': 'audio/wav',
};

function startServer(rootDir, { port = 8768, coopCoep = true } = {}) {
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
    const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream' };
    if (coopCoep) {
      headers['Cross-Origin-Opener-Policy'] = 'same-origin';
      headers['Cross-Origin-Embedder-Policy'] = 'require-corp';
      headers['Cross-Origin-Resource-Policy'] = 'cross-origin';
    }
    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve(srv)));
}

async function sampleChromeMemory(profileToken) {
  const cmd = `$all = Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'chrome' }; $roots = @($all | Where-Object { $_.CommandLine -like '*${profileToken}*' } | Select-Object -ExpandProperty ProcessId); $pids = [System.Collections.Generic.HashSet[int]]::new(); foreach($r in $roots){ [void]$pids.Add([int]$r) }; $changed = $true; while($changed){ $changed = $false; foreach($p in $all){ if($pids.Contains([int]$p.ParentProcessId) -and -not $pids.Contains([int]$p.ProcessId)){ [void]$pids.Add([int]$p.ProcessId); $changed = $true } } }; $matched = @($all | Where-Object { $pids.Contains([int]$_.ProcessId) }); $matched | ForEach-Object { $t = if($_.CommandLine -match '--type=([^\\s]+)'){$matches[1]}else{'browser'}; [pscustomobject]@{ pid=$_.ProcessId; type=$t; wsMB=[math]::Round($_.WorkingSetSize/1MB,1); privMB=[math]::Round($_.PrivatePageCount/1MB,1) } } | ConvertTo-Json -Compress`;
  const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-Command', cmd], { timeout: 6000 });
  const parsed = JSON.parse(stdout || '[]');
  const procs = Array.isArray(parsed) ? parsed : [parsed];
  return {
    procs: procs.filter((p) => p.wsMB > 5),
    totalWsMB: +procs.reduce((s, p) => s + (p.wsMB || 0), 0).toFixed(1),
    totalPrivMB: +procs.reduce((s, p) => s + (p.privMB || 0), 0).toFixed(1),
  };
}

async function runScenario({ profileToken, coopCoep, mode }) {
  const profileDir = path.join(os.tmpdir(), profileToken);
  const srv = await startServer(POC_DIR, { port: 8768, coopCoep });
  const context = await chromium.launchPersistentContext(profileDir, { channel: 'chrome', headless: true });
  try {
    const page = await context.newPage();
    await page.goto('http://localhost:8768/index.html', { waitUntil: 'networkidle' });
    const baseMem = await sampleChromeMemory(profileToken);
    console.log(`[${mode}] baseline: WS=${baseMem.totalWsMB}MB Priv=${baseMem.totalPrivMB}MB`);

    let peak = baseMem;
    let polling = true;
    const poller = (async () => {
      while (polling) {
        const m = await sampleChromeMemory(profileToken);
        if (m.totalWsMB > peak.totalWsMB) peak = m;
        await new Promise((r) => setTimeout(r, 800));
      }
    })();

    const res = await page.evaluate(async ({ mode }) => {
      const urls = ['samples/human/english-human-1.wav', 'samples/human/english-human-2.wav', 'samples/human/english-human-3.wav'];
      async function loadPcm(url) {
        const buf = await (await fetch(url)).arrayBuffer();
        const ctx = new AudioContext({ sampleRate: 16000 });
        const a = await ctx.decodeAudioData(buf);
        const pcm = a.getChannelData(0).slice();
        await ctx.close();
        return pcm;
      }

      if (mode === 'worker-terminate') {
        const workerCode = `
          import { pipeline } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';
          let p = null;
          self.onmessage = async (e) => {
            if (e.data.cmd === 'run') {
              if (!p) p = await pipeline('automatic-speech-recognition', 'Xenova/whisper-base', { device: 'wasm', dtype: 'q8' });
              const t0 = performance.now();
              const out = await p(e.data.pcm, { task: 'transcribe', language: 'english', chunk_length_s: 30, stride_length_s: 5, return_timestamps: true });
              self.postMessage({ ms: performance.now() - t0, textLen: out.text.length });
            } else if (e.data.cmd === 'dispose') {
              await p?.dispose?.();
              p = null;
              self.postMessage({ disposed: true });
            }
          };
        `;
        const wUrl = URL.createObjectURL(new Blob([workerCode], { type: 'application/javascript' }));
        const w = new Worker(wUrl, { type: 'module' });
        const callWorker = (msg, transfer = []) =>
          new Promise((resolve, reject) => {
            w.onmessage = (ev) => resolve(ev.data);
            w.onerror = (err) => reject(err);
            w.postMessage(msg, transfer);
          });
        const times = [];
        for (const u of urls) {
          const pcm = await loadPcm(u);
          times.push(await callWorker({ cmd: 'run', pcm }, [pcm.buffer]));
        }
        await callWorker({ cmd: 'dispose' });
        w.terminate();
        URL.revokeObjectURL(wUrl);
        return { times, heapAfter: +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) };
      } else {
        const { pipeline, env } = await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1');
        const p = await pipeline('automatic-speech-recognition', 'Xenova/whisper-base', { device: 'wasm', dtype: 'q8' });
        const times = [];
        for (const u of urls) {
          const pcm = await loadPcm(u);
          const t0 = performance.now();
          const out = await p(pcm, { task: 'transcribe', language: 'english', chunk_length_s: 30, stride_length_s: 5, return_timestamps: true });
          times.push({ ms: +(performance.now() - t0).toFixed(0), textLen: out.text.length });
        }
        await p.dispose?.();
        return { threads: env?.backends?.onnx?.wasm?.numThreads, times, heapAfter: +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) };
      }
    }, { mode });

    polling = false;
    await poller;
    await new Promise((r) => setTimeout(r, 1500));
    const afterMem = await sampleChromeMemory(profileToken);
    console.log(`[${mode}] res:`, JSON.stringify(res));
    console.log(`[${mode}] PEAK: WS=${peak.totalWsMB}MB Priv=${peak.totalPrivMB}MB procs=${JSON.stringify(peak.procs)}`);
    console.log(`[${mode}] AFTER: WS=${afterMem.totalWsMB}MB Priv=${afterMem.totalPrivMB}MB procs=${JSON.stringify(afterMem.procs)}`);
  } finally {
    await context.close();
    srv.close();
  }
}

async function main() {
  const token = 'focusrecorder-wasm-mem-probe';
  const dir = path.join(os.tmpdir(), token);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  // Run 1: COOP/COEP singleton
  await runScenario({ profileToken: token, coopCoep: true, mode: 'coop-singleton' });
  // Run 2: COOP/COEP worker + terminate
  await runScenario({ profileToken: token, coopCoep: true, mode: 'worker-terminate' });
  // Run 3: Non-COEP (single-threaded WASM) singleton
  await runScenario({ profileToken: token, coopCoep: false, mode: 'no-coop-singleton' });
  fs.rmSync(dir, { recursive: true, force: true });
}

main().catch((e) => { console.error(e); process.exit(1); });
