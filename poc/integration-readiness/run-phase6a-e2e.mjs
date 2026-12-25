import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { startPocServer } from '../ocr/server.mjs';

const execFileAsync = promisify(execFile);
const require = createRequire(path.resolve(process.cwd(), 'package.json'));
const { chromium } = require('playwright');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const POC_ROOT = path.resolve(__dirname, '..');
const RESULTS_DIR = path.join(__dirname, 'results');
const FIXTURES_DIR = path.join(__dirname, 'fixtures');
const VENDOR_DIR = path.join(__dirname, 'vendor-cache');
const PROFILE_TAG = 'focusrecorder-phase6a-e2e-profile';

const CHROME_ARGS = [
  '--disable-quic',
  '--enable-features=SharedArrayBuffer',
  '--no-first-run',
  '--no-default-browser-check',
];

const VENDOR_MANIFEST = [
  // Transformers.js + ONNX Runtime WASM
  {
    rel: 'transformers/transformers.min.js',
    url: 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/transformers.min.js',
  },
  {
    rel: 'transformers/ort-wasm-simd-threaded.jsep.wasm',
    url: 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/ort-wasm-simd-threaded.jsep.wasm',
  },
  {
    rel: 'transformers/ort-wasm-simd-threaded.jsep.mjs',
    url: 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/ort-wasm-simd-threaded.jsep.mjs',
  },
  // Whisper Base (q8) model files
  ...[
    'config.json',
    'preprocessor_config.json',
    'generation_config.json',
    'tokenizer_config.json',
    'tokenizer.json',
    'onnx/encoder_model_quantized.onnx',
    'onnx/decoder_model_merged_quantized.onnx',
  ].map((file) => ({
    rel: `models/Xenova/whisper-base/${file}`,
    url: `https://huggingface.co/Xenova/whisper-base/resolve/main/${file}`,
  })),
  // Tesseract.js 5.1.1 + Core + English traineddata
  {
    rel: 'tesseract/tesseract.min.js',
    url: 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js',
  },
  {
    rel: 'tesseract/worker.min.js',
    url: 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js',
  },
  {
    rel: 'tesseract/core/tesseract-core-simd-lstm.wasm.js',
    url: 'https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.0/tesseract-core-simd-lstm.wasm.js',
  },
  {
    rel: 'tesseract/core/tesseract-core-lstm.wasm.js',
    url: 'https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.0/tesseract-core-lstm.wasm.js',
  },
  {
    rel: 'tesseract/lang/eng.traineddata.gz',
    url: 'https://tessdata.projectnaptha.com/4.0.0/eng.traineddata.gz',
  },
];

async function ensureSameOriginVendorAssets() {
  const manifestSizes = [];
  for (const item of VENDOR_MANIFEST) {
    const dest = path.join(VENDOR_DIR, item.rel);
    const stat = await fs.stat(dest).catch(() => null);
    if (stat && stat.isFile() && stat.size > 0) {
      manifestSizes.push({ asset: item.rel, bytes: stat.size });
      continue;
    }
    await fs.mkdir(path.dirname(dest), { recursive: true });
    console.log(`[Phase6A] Staging same-origin vendor asset: ${item.rel}`);
    let buf = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      try {
        const res = await fetch(item.url, { redirect: 'follow' });
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${item.url}`);
        buf = Buffer.from(await res.arrayBuffer());
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        console.log(`[Phase6A] Retry ${attempt}/4 for ${item.rel}: ${err?.message ?? err}`);
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
    if (!buf) throw lastErr ?? new Error(`Failed staging ${item.url}`);
    const tmpDest = `${dest}.part`;
    await fs.writeFile(tmpDest, buf);
    await fs.rename(tmpDest, dest);
    manifestSizes.push({ asset: item.rel, bytes: buf.length });
  }
  const totalBytes = manifestSizes.reduce((a, b) => a + b.bytes, 0);
  const largestFile = manifestSizes.reduce((mx, cur) => (cur.bytes > mx.bytes ? cur : mx), { asset: '', bytes: 0 });
  return {
    fileCount: manifestSizes.length,
    totalMiB: Number((totalBytes / 1048576).toFixed(2)),
    largestFile: { asset: largestFile.asset, MiB: Number((largestFile.bytes / 1048576).toFixed(2)) },
    files: manifestSizes,
  };
}

async function sampleWindowsChromeMemory(profileTag) {
  if (process.platform !== 'win32') return null;
  const psScript = `
    $procs = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine, WorkingSetSize, PrivatePageCount
    $roots = $procs | Where-Object { $_.CommandLine -like "*${profileTag}*" }
    $selected = @{}
    foreach ($r in $roots) { $selected[$r.ProcessId] = $r }
    $changed = $true
    while ($changed) {
      $changed = $false
      foreach ($p in $procs) {
        if (-not $selected.ContainsKey($p.ProcessId) -and $selected.ContainsKey($p.ParentProcessId)) {
          $selected[$p.ProcessId] = $p
          $changed = $true
        }
      }
    }
    $totalWS = ($selected.Values | Measure-Object -Property WorkingSetSize -Sum).Sum
    $totalPriv = ($selected.Values | Measure-Object -Property PrivatePageCount -Sum).Sum
    $rendererWS = ($selected.Values | Where-Object { $_.CommandLine -match '--type=renderer' } | Measure-Object -Property WorkingSetSize -Sum).Sum
    [PSCustomObject]@{
      processCount = $selected.Count
      totalWorkingSetMB = [math]::Round($totalWS / 1MB, 2)
      totalPrivateMB = [math]::Round($totalPriv / 1MB, 2)
      rendererWorkingSetMB = [math]::Round($rendererWS / 1MB, 2)
    } | ConvertTo-Json -Compress
  `;
  const { stdout } = await execFileAsync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    psScript,
  ]);
  return JSON.parse(stdout.trim());
}

const SLIDE_SPECS = [
  {
    durationSec: 10,
    dark: false,
    title: 'Phase 6A Local AI Architecture',
    body: [
      'Audio decoded locally at 16 kHz inside Chromium.',
      'Sequential workers prevent WASM memory overlap.',
      'Strict COOP and COEP isolation enabled cleanly.',
    ],
    textForGt: 'Phase 6A Local AI Architecture Audio decoded locally at 16 kHz inside Chromium. Sequential workers prevent WASM memory overlap. Strict COOP and COEP isolation enabled cleanly.',
  },
  {
    durationSec: 10,
    dark: true,
    code: [
      'export function mapEditedTimestamp(origSec, activeClips) {',
      '  if (!Number.isFinite(origSec) || origSec < 0) return null;',
      '  let offset = 0;',
      '  return offset + origSec;',
      '}',
    ],
    textForGt: 'export function mapEditedTimestamp(origSec, activeClips) { if (!Number.isFinite(origSec) || origSec < 0) return null; let offset = 0; return offset + origSec; }',
  },
  {
    durationSec: 10,
    dark: false,
    title: 'Offline Video Indexing and Multimodal Alignment',
    body: [
      'Downsampled luminance grids skip static frames.',
      'Delayed speech links slides to spoken explanations.',
      'All transcripts and notes stay local inside IndexedDB.',
    ],
    textForGt: 'Offline Video Indexing and Multimodal Alignment Downsampled luminance grids skip static frames. Delayed speech links slides to spoken explanations. All transcripts and notes stay local inside IndexedDB.',
  },
  {
    durationSec: 7.76,
    dark: false,
    title: 'Phase 6A Integration Readiness Targets',
    body: [
      'English WER <= 25% on recorded clips.',
      'Peak Chrome memory stays bounded <= 2 GB.',
      'Zero external network requests allowed offline.',
    ],
    textForGt: 'Phase 6A Integration Readiness Targets English WER <= 25% on recorded clips. Peak Chrome memory stays bounded <= 2 GB. Zero external network requests allowed offline.',
  },
];

function escapeHtml(s) {
  return String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function buildE2ESlideHtml(spec) {
  if (spec.code) {
    return `<!doctype html><html><body style="margin:0;width:1920px;height:1080px;background:#1e1e1e;color:#d4d4d4;font-family:Consolas,'Courier New',monospace;padding:120px 140px;box-sizing:border-box;">
      <div style="background:#252526;border:1px solid #3c3c3c;border-radius:10px;padding:48px 56px;">
        <pre style="margin:0;font-family:Consolas,'Courier New',monospace;font-size:26px;line-height:1.6;">${escapeHtml(spec.code.join('\n'))}</pre>
      </div>
    </body></html>`;
  }
  return `<!doctype html><html><body style="margin:0;width:1920px;height:1080px;background:#f8fafc;color:#0f172a;font-family:Arial,Helvetica,sans-serif;padding:120px 150px;box-sizing:border-box;">
    <div style="font-size:44px;font-weight:700;margin-bottom:44px;border-bottom:4px solid #2563eb;padding-bottom:18px;">${escapeHtml(spec.title)}</div>
    <ul style="margin:0;padding-left:42px;font-size:30px;line-height:1.75;">
      ${spec.body.map((b) => `<li style="margin-bottom:18px;">${escapeHtml(b)}</li>`).join('')}
    </ul>
  </body></html>`;
}

async function ensureAudiovisualE2EVideo(page) {
  const outWebm = path.join(FIXTURES_DIR, 'e2e-session-1080p.webm');
  const existing = await fs.stat(outWebm).catch(() => null);
  if (existing && existing.size > 10000) return outWebm;

  await fs.mkdir(FIXTURES_DIR, { recursive: true });
  const wavPath = path.join(POC_ROOT, 'transcription', 'samples', 'human', 'english-human-1.wav');

  const args = ['-y'];
  const filters = [];
  for (let i = 0; i < SLIDE_SPECS.length; i += 1) {
    const png = path.join(FIXTURES_DIR, `e2e-slide-${i + 1}.png`);
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.setContent(buildE2ESlideHtml(SLIDE_SPECS[i]), { waitUntil: 'load' });
    await page.screenshot({ path: png, type: 'png' });
    args.push('-loop', '1', '-framerate', '10', '-t', String(SLIDE_SPECS[i].durationSec), '-i', png);
    filters.push(`[${i}:v]`);
  }
  args.push('-i', wavPath);

  args.push(
    '-filter_complex', `${filters.join('')}concat=n=${SLIDE_SPECS.length}:v=1:a=0,format=yuv420p[v]`,
    '-map', '[v]',
    '-map', `${SLIDE_SPECS.length}:a:0`,
    '-r', '10',
    '-c:v', 'libvpx',
    '-deadline', 'realtime',
    '-cpu-used', '8',
    '-crf', '10',
    '-b:v', '4M',
    '-g', '5',
    '-keyint_min', '5',
    '-auto-alt-ref', '0',
    '-c:a', 'libopus',
    '-b:a', '64k',
    '-shortest',
    outWebm,
  );
  await execFileAsync('ffmpeg', args);
  return outWebm;
}

function getVendorMime(relPath) {
  if (relPath.endsWith('.js') || relPath.endsWith('.mjs')) return 'application/javascript; charset=utf-8';
  if (relPath.endsWith('.wasm')) return 'application/wasm';
  if (relPath.endsWith('.json')) return 'application/json; charset=utf-8';
  if (relPath.endsWith('.gz')) return 'application/gzip';
  return 'application/octet-stream';
}

const STRICT_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "connect-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
].join('; ');

async function main() {
  await fs.mkdir(RESULTS_DIR, { recursive: true });
  const vendorManifest = await ensureSameOriginVendorAssets();

  const humanManifest = JSON.parse(await fs.readFile(path.join(POC_ROOT, 'transcription', 'samples', 'human', 'manifest.json'), 'utf8'));
  const speechRef = humanManifest[0]?.reference ?? '';
  const ocrRef = SLIDE_SPECS.map((s) => s.textForGt).join(' ');
  const goldenFacts = [
    { id: 'e2e_concorde', modality: 'transcript', patterns: ['concord', 'tents'] },
    { id: 'e2e_coop', modality: 'ocr', patterns: ['sequential workers', 'coop'] },
    { id: 'e2e_code', modality: 'ocr', patterns: ['mapeditedtimestamp', 'origsec'] },
    { id: 'e2e_targets', modality: 'ocr', patterns: ['25%', '2 gb'] },
  ];

  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), `${PROFILE_TAG}-`));

  // Start local COOP/COEP + Strict CSP + same-origin /vendor static server
  const server = await startPocServer({
    port: 0,
    extraRoutes: async (req, res, urlObj, reqPath) => {
      if (reqPath.startsWith('/vendor/')) {
        const rel = reqPath.slice('/vendor/'.length);
        const target = path.resolve(VENDOR_DIR, rel);
        if (!target.startsWith(VENDOR_DIR)) {
          res.writeHead(403);
          res.end('Forbidden');
          return true;
        }
        const stat = await fs.stat(target).catch(() => null);
        if (!stat || !stat.isFile()) {
          res.writeHead(404);
          res.end('Not Found');
          return true;
        }
        const data = await fs.readFile(target);
        res.writeHead(200, {
          'Content-Type': getVendorMime(rel),
          'Content-Length': data.length,
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Cross-Origin-Embedder-Policy': 'require-corp',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'Cache-Control': 'public, max-age=31536000, immutable',
        });
        res.end(data);
        return true;
      }

      if (reqPath === '/integration-readiness/index.html') {
        const htmlPath = path.join(__dirname, 'index.html');
        const data = await fs.readFile(htmlPath);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': data.length,
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Cross-Origin-Embedder-Policy': 'require-corp',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'Content-Security-Policy': STRICT_CSP,
          'Cache-Control': 'no-store',
        });
        res.end(data);
        return true;
      }
      return false;
    },
  });

  const appUrl = `${server.baseUrl}/integration-readiness/index.html`;
  let context = null;

  try {
    context = await chromium.launchPersistentContext(profileDir, {
      channel: 'chrome',
      headless: true,
      args: CHROME_ARGS,
    });

    const genPage = await context.newPage();
    await ensureAudiovisualE2EVideo(genPage);
    await genPage.close();

    // Stage 1: Cold same-origin E2E pipeline run + memory profiling between stages
    const page = await context.newPage();
    page.setDefaultTimeout(240000);
    const cspErrors = [];
    page.on('pageerror', (err) => {
      console.error('[Phase6A Browser PageError]', err?.message ?? err);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        console.error('[Phase6A Browser ConsoleError]', msg.text());
        if (/content security policy|refused to/i.test(msg.text())) {
          cspErrors.push(msg.text());
        }
      }
    });

    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    const coldReqs = [];
    cdp.on('Network.requestWillBeSent', (ev) => {
      coldReqs.push({
        url: ev.request.url,
        method: ev.request.method,
        isExternal: !ev.request.url.startsWith(server.baseUrl) && !ev.request.url.startsWith('blob:') && !ev.request.url.startsWith('data:'),
      });
    });

    await page.goto(appUrl, { waitUntil: 'networkidle' });
    const crossOriginIsolated = await page.evaluate(() => window.crossOriginIsolated === true);
    const memBaseline = await sampleWindowsChromeMemory(PROFILE_TAG);

    const stageMemory = {};
    await page.exposeFunction('__recordStageMemory', async (stageName) => {
      stageMemory[stageName] = await sampleWindowsChromeMemory(PROFILE_TAG);
    });

    // Background polling sampler during active Whisper & Tesseract stages to capture peak WorkingSet
    let samplingActive = true;
    const peakSamples = [];
    const samplerPromise = (async () => {
      while (samplingActive) {
        const snap = await sampleWindowsChromeMemory(PROFILE_TAG).catch(() => null);
        if (snap) peakSamples.push(snap);
        await new Promise((r) => setTimeout(r, 800));
      }
    })();

    const clips = [
      { id: 'c1', startTime: 3, endTime: 16 },
      { id: 'c2', startTime: 16, endTime: 24 }, // contiguous split at 16s
      { id: 'c3', startTime: 28, endTime: 37 }, // deleted gap [24..28]
    ];

    console.log('[Phase6A] Running full E2E pipeline on 1080p audiovisual WebM...');
    const e2eResult = await page.evaluate(
      async ({ videoUrl, clipsArg, sRef, oRef, facts }) => {
        const progressEvents = [];
        const res = await window.__focusE2E.runEndToEndPipeline({
          recordingId: 'e2e-real-session',
          videoUrl,
          clips: clipsArg,
          speechReference: sRef,
          ocrReference: oRef,
          goldenFacts: facts,
          knownDurationSec: 37.76,
          sampleIntervalSec: 1.0,
          onProgress: (p) => progressEvents.push(p),
          onStageHook: async (hookName) => {
            await window.__recordStageMemory(hookName);
          },
        });
        const navAudit = res.ok
          ? await window.__focusE2E.verifyVideoNavigation(
            videoUrl,
            res.results.synthesis.multimodalNotes.items,
            clipsArg,
          )
          : null;
        return { res, navAudit, progressCount: progressEvents.length, lastProgress: progressEvents.at(-1) };
      },
      {
        videoUrl: '/integration-readiness/fixtures/e2e-session-1080p.webm',
        clipsArg: clips,
        sRef: speechRef,
        oRef: ocrRef,
        facts: goldenFacts,
      },
    );

    samplingActive = false;
    await samplerPromise;

    const peakObserved = peakSamples.reduce(
      (best, cur) => (cur.totalWorkingSetMB > best.totalWorkingSetMB ? cur : best),
      { totalWorkingSetMB: 0, rendererWorkingSetMB: 0, totalPrivateMB: 0 },
    );

    // Stage 2: Cancellation test (abort mid-ASR, verify cleanup and idle scheduler)
    console.log('[Phase6A] Verifying mid-stage AbortController cancellation...');
    const cancelTest = await page.evaluate(async ({ videoUrl }) => {
      const ctrl = new AbortController();
      const promise = window.__focusE2E.runEndToEndPipeline({
        recordingId: 'e2e-cancel-session',
        videoUrl,
        signal: ctrl.signal,
        knownDurationSec: 37.76,
      });
      setTimeout(() => ctrl.abort('User clicked cancel'), 1200);
      const outcome = await promise;
      return {
        outcomeStatus: outcome.status,
        recoverable: outcome.recoverable,
        schedulerState: window.__focusE2E.scheduler.getState(),
      };
    }, { videoUrl: '/integration-readiness/fixtures/e2e-session-1080p.webm' });

    const memAfterCancel = await sampleWindowsChromeMemory(PROFILE_TAG);

    // Stage 3: Fault isolation & recovery test (inject failure in OCR, confirm clean next run)
    console.log('[Phase6A] Verifying stage error recovery...');
    const errorRecoveryTest = await page.evaluate(async ({ videoUrl }) => {
      const failed = await window.__focusE2E.runEndToEndPipeline({
        recordingId: 'e2e-fail-session',
        videoUrl,
        injectFailureStage: 'ocr',
        knownDurationSec: 37.76,
      });
      // Immediately enqueue a pure audio-free silence/fallback or no-crash check on empty recovery
      const recovered = await window.__focusE2E.scheduler.enqueue('e2e-post-error-ok', [
        { name: 'verify', async run() { return { recovered: true }; } },
      ]);
      return {
        failedStatus: failed.status,
        failedStage: failed.failedStage,
        failedRecoverable: failed.recoverable,
        preservedAsrChunks: failed.partialResults?.asr?.chunks?.length ?? 0,
        recoveredOk: recovered.ok,
        schedulerState: window.__focusE2E.scheduler.getState(),
      };
    }, { videoUrl: '/integration-readiness/fixtures/e2e-session-1080p.webm' });

    await context.close();
    context = null;

    // Stage 4: True offline-origin enforcement check on persistent restart
    console.log('[Phase6A] Verifying strict offline execution (blocking all non-localhost origins)...');
    context = await chromium.launchPersistentContext(profileDir, {
      channel: 'chrome',
      headless: true,
      args: CHROME_ARGS,
    });
    const offlinePage = await context.newPage();
    offlinePage.setDefaultTimeout(180000);
    await offlinePage.route('**/*', (route) => {
      const url = route.request().url();
      if (url.startsWith(server.baseUrl) || url.startsWith('blob:') || url.startsWith('data:')) {
        return route.continue();
      }
      return route.abort('internetdisconnected');
    });

    const offlineCdp = await context.newCDPSession(offlinePage);
    await offlineCdp.send('Network.enable');
    const offlineReqs = [];
    offlineCdp.on('Network.requestWillBeSent', (ev) => {
      offlineReqs.push({
        url: ev.request.url,
        method: ev.request.method,
        isExternal: !ev.request.url.startsWith(server.baseUrl) && !ev.request.url.startsWith('blob:') && !ev.request.url.startsWith('data:'),
      });
    });

    await offlinePage.goto(appUrl, { waitUntil: 'networkidle' });
    const offlineRun = await offlinePage.evaluate(
      async ({ videoUrl, clipsArg, facts }) => {
        const res = await window.__focusE2E.runEndToEndPipeline({
          recordingId: 'e2e-offline-session',
          videoUrl,
          clips: clipsArg,
          goldenFacts: facts,
          knownDurationSec: 37.76,
          sampleIntervalSec: 2.0,
        });
        return {
          ok: res.ok,
          status: res.status,
          asrLoadMs: res.results?.asr?.loadMs,
          asrChunks: res.results?.asr?.chunks?.length ?? 0,
          ocrSegments: res.results?.ocr?.segments?.length ?? 0,
          factCoverage: res.results?.synthesis?.multimodalQuality?.factCoverage ?? null,
          totalElapsedMs: res.totalElapsedMs,
        };
      },
      { videoUrl: '/integration-readiness/fixtures/e2e-session-1080p.webm', clipsArg: clips, facts: goldenFacts },
    );

    await context.close();
    context = null;

    const r = e2eResult.res;
    const report = {
      generatedAt: new Date().toISOString(),
      environment: {
        node: process.version,
        platform: process.platform,
        crossOriginIsolated,
        strictCspEnforced: true,
        cspViolations: cspErrors,
      },
      sameOriginAssetBundle: vendorManifest,
      memory: {
        baseline: memBaseline,
        peakObserved,
        stageHooks: stageMemory,
        afterCancellation: memAfterCancel,
      },
      privacy: {
        coldExternalRequests: coldReqs.filter((x) => x.isExternal).length,
        coldNonGetRequests: coldReqs.filter((x) => x.method !== 'GET').length,
        offlineExternalRequests: offlineReqs.filter((x) => x.isExternal).length,
        offlineNonGetRequests: offlineReqs.filter((x) => x.method !== 'GET').length,
      },
      e2ePipeline: {
        ok: r.ok,
        totalElapsedMs: r.totalElapsedMs,
        completedStages: r.completedStages,
        progressCount: e2eResult.progressCount,
        asr: {
          chunks: r.results?.asr?.chunks?.length ?? 0,
          wer: r.results?.asr?.asrWer?.wordErrorRate ?? null,
          loadMs: r.results?.asr?.loadMs ?? null,
          inferMs: r.results?.asr?.inferMs ?? null,
        },
        ocr: {
          sampledFrames: r.results?.ocr?.sampledFrames ?? 0,
          ocrExecutedFrames: r.results?.ocr?.ocrExecutedFrames ?? 0,
          dedupSkipRate: r.results?.ocr?.dedupSkipRate ?? 0,
          cer: r.results?.ocr?.ocrAccuracy?.cer?.charErrorRate ?? null,
          wer: r.results?.ocr?.ocrAccuracy?.wer?.wordErrorRate ?? null,
          totalWallMs: r.results?.ocr?.totalWallMs ?? null,
        },
        summaryBullets: r.results?.synthesis?.summary?.bullets?.length ?? 0,
        automaticNotesTopics: r.results?.synthesis?.automaticNotes?.topics?.length ?? 0,
        multimodalNotes: {
          topics: r.results?.synthesis?.multimodalNotes?.topics?.length ?? 0,
          items: r.results?.synthesis?.multimodalNotes?.items?.length ?? 0,
          provenanceCounts: r.results?.synthesis?.multimodalNotes?.provenanceCounts ?? {},
          quality: r.results?.synthesis?.multimodalQuality ?? null,
        },
        realVideoNavigation: e2eResult.navAudit,
      },
      resilienceChecks: {
        cancellation: cancelTest,
        errorRecovery: errorRecoveryTest,
        offlineRun,
      },
    };

    const outPath = path.join(RESULTS_DIR, 'phase6a-e2e-audit.json');
    await fs.writeFile(outPath, JSON.stringify(report, null, 2), 'utf8');
    console.log(`[Phase6A] E2E benchmark complete. Results written to ${outPath}`);
  } finally {
    if (context) await context.close().catch(() => {});
    await server.close().catch(() => {});
    await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
