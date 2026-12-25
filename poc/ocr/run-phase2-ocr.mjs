import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { startPocServer } from './server.mjs';
import { evaluateOcrAccuracy } from './ocr-metrics.mjs';

const execFileAsync = promisify(execFile);
const require = createRequire(path.resolve(process.cwd(), 'package.json'));
const { chromium } = require('playwright');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RESULTS_DIR = path.join(__dirname, 'results');
const FIXTURES_DIR = path.join(__dirname, 'fixtures');
const PROFILE_TAG = 'focusrecorder-phase2-ocr-profile';

const CHROME_ARGS = [
  '--disable-quic',
  '--enable-features=SharedArrayBuffer',
  '--no-first-run',
  '--no-default-browser-check',
];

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
    $list = $selected.Values | ForEach-Object {
      $role = 'other'
      if ($_.CommandLine -match '--type=renderer') { $role = 'renderer' }
      elseif ($_.CommandLine -match '--type=gpu-process') { $role = 'gpu' }
      elseif ($_.CommandLine -match '--type=utility') { $role = 'utility' }
      elseif ($_.CommandLine -like "*${profileTag}*") { $role = 'browser' }
      [PSCustomObject]@{
        pid = $_.ProcessId
        role = $role
        workingSetMB = [math]::Round($_.WorkingSetSize / 1MB, 2)
        privateMB = [math]::Round($_.PrivatePageCount / 1MB, 2)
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
      processes = @($list)
    } | ConvertTo-Json -Depth 4 -Compress
  `;
  const { stdout } = await execFileAsync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    psScript,
  ]);
  return JSON.parse(stdout.trim());
}

const SLIDE_DECK = [
  {
    durationSec: 11,
    title: 'Architecture Review: Local Processing Pipeline',
    bullets: [
      'All captured frames stay strictly inside the local browser runtime.',
      'Zero paid cloud APIs or external inference servers are required.',
      'COOP and COEP isolation preserve full multi-threaded WASM support.',
    ],
  },
  {
    durationSec: 11,
    title: 'Privacy Guarantees and IndexedDB Caching',
    bullets: [
      'Trained language data downloads once and persists inside IndexedDB.',
      'Warm browser restarts execute optical recognition with zero network bytes.',
      'Worker termination releases temporary buffers after every recording.',
    ],
  },
  {
    durationSec: 11,
    title: 'Frame Sampling, Deduplication and Seek Mapping',
    bullets: [
      'Downsampled luminance grids detect static holds and slide transitions.',
      'Duplicate frames skip inference while preserving accurate segment spans.',
      'Timestamp intervals align directly with FocusRecorder edited timelines.',
    ],
  },
  {
    durationSec: 11,
    title: 'Phase 2 Optical Character Recognition Benchmarks',
    bullets: [
      'Slides and documents require ten percent or lower character error rate.',
      'Dark editor themes invert background luminance prior to recognition.',
      'Small user interface text uses high quality upscaling at lower scales.',
    ],
  },
];

const DENSE_DOCUMENT = {
  heading: 'FocusRecorder Engineering Note: Offline Video Indexing',
  paragraphs: [
    'Modern screen recordings combine high-density slide presentations, documentation pages, and source code editors across varying monitor resolutions. Extracting searchable text locally allows users to jump directly to key moments without uploading proprietary screens to external servers.',
    'Because static slides remain unchanged for ten seconds or longer, naive per-frame optical character recognition wastes CPU cycles and inflates processing time. Comparing compact thirty-two by eighteen luminance grids identifies unchanging intervals early so Tesseract only evaluates frames after genuine visual transitions.',
    'For dark integrated development environments, bright syntax tokens over charcoal backgrounds degrade default thresholding inside legacy recognition stages. Inverting dark frames and stretching intensity percentiles restores dark characters over a clean neutral canvas while preserving punctuation and indentation.',
  ],
};

const CODE_SNIPPET_LINES = [
  'export function mapEditedTimestamp(origSec, activeClips) {',
  '  if (!Number.isFinite(origSec) || origSec < 0) return null;',
  '  let editedOffset = 0;',
  '  for (const clip of activeClips) {',
  '    if (origSec >= clip.startTime && origSec <= clip.endTime) {',
  '      return Number((editedOffset + (origSec - clip.startTime)).toFixed(3));',
  '    }',
  '    editedOffset += clip.endTime - clip.startTime;',
  '  }',
  '  return null;',
  '}',
];

function escapeHtml(s) {
  return String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function buildSlideHtml(slide) {
  return `<!doctype html><html><body style="margin:0;width:1920px;height:1080px;background:#f8fafc;color:#0f172a;font-family:Arial,Helvetica,sans-serif;display:flex;flex-direction:column;justify-content:center;padding:110px 140px;box-sizing:border-box;">
    <div style="font-size:46px;font-weight:700;margin-bottom:48px;color:#0f172a;border-bottom:4px solid #2563eb;padding-bottom:20px;">${escapeHtml(slide.title)}</div>
    <ul style="margin:0;padding-left:44px;font-size:30px;line-height:1.75;color:#1e293b;">
      ${slide.bullets.map((b) => `<li style="margin-bottom:22px;">${escapeHtml(b)}</li>`).join('')}
    </ul>
  </body></html>`;
}

function buildDocumentHtml() {
  return `<!doctype html><html><body style="margin:0;width:1920px;height:1080px;background:#ffffff;color:#111827;font-family:Georgia, 'Times New Roman', serif;padding:100px 160px;box-sizing:border-box;">
    <h1 style="font-family:Arial,Helvetica,sans-serif;font-size:38px;margin:0 0 36px 0;color:#111827;">${escapeHtml(DENSE_DOCUMENT.heading)}</h1>
    ${DENSE_DOCUMENT.paragraphs.map((p) => `<p style="font-size:24px;line-height:1.65;margin:0 0 28px 0;color:#1f2937;">${escapeHtml(p)}</p>`).join('')}
  </body></html>`;
}

function syntaxHighlightJs(line, dark) {
  const colors = dark
    ? { kw: '#569cd6', fn: '#dcdcaa', num: '#b5cea8', str: '#ce9178', fg: '#d4d4d4' }
    : { kw: '#0000ff', fn: '#795e26', num: '#098658', str: '#a31515', fg: '#1f2328' };

  const tokens = line.split(/(\b(?:export|function|if|return|let|for|const|of|null)\b|\b(?:mapEditedTimestamp|Number|isFinite|toFixed)\b|\b\d+(?:\.\d+)?\b)/g);
  return tokens.map((tok) => {
    if (!tok) return '';
    if (/^(export|function|if|return|let|for|const|of|null)$/.test(tok)) {
      return `<span style="color:${colors.kw};">${escapeHtml(tok)}</span>`;
    }
    if (/^(mapEditedTimestamp|Number|isFinite|toFixed)$/.test(tok)) {
      return `<span style="color:${colors.fn};">${escapeHtml(tok)}</span>`;
    }
    if (/^\d+(?:\.\d+)?$/.test(tok)) {
      return `<span style="color:${colors.num};">${escapeHtml(tok)}</span>`;
    }
    return `<span style="color:${colors.fg};">${escapeHtml(tok)}</span>`;
  }).join('');
}

function buildCodeHtml({ dark, width = 1920, height = 1080, fontSizePx = 22 }) {
  const bg = dark ? '#1e1e1e' : '#ffffff';
  const chrome = dark ? '#252526' : '#f3f4f6';
  const border = dark ? '#3c3c3c' : '#d1d5db';
  const fg = dark ? '#d4d4d4' : '#1f2328';
  const paddingX = Math.round(width * 0.06);
  const paddingY = Math.round(height * 0.08);
  return `<!doctype html><html><body style="margin:0;width:${width}px;height:${height}px;background:${bg};color:${fg};font-family:Consolas,'Courier New',monospace;padding:${paddingY}px ${paddingX}px;box-sizing:border-box;">
    <div style="background:${chrome};border:1px solid ${border};border-radius:10px;padding:${Math.round(height * 0.04)}px ${Math.round(width * 0.04)}px;">
      <pre style="margin:0;font-family:Consolas,'Courier New',monospace;font-size:${fontSizePx}px;line-height:1.55;white-space:pre;">${CODE_SNIPPET_LINES.map((l) => syntaxHighlightJs(l, dark)).join('\n')}</pre>
    </div>
  </body></html>`;
}

function buildSmallTextHtml(fontSizePx) {
  const text = `UI Configuration Panel (${fontSizePx}px): Local worker pools allocate bounded WASM memory pages while maintaining deterministic frame timestamps across every chapter segment.`;
  return {
    text,
    html: `<!doctype html><html><body style="margin:0;width:1920px;height:1080px;background:#ffffff;color:#111827;font-family:Arial,Helvetica,sans-serif;padding:120px 160px;box-sizing:border-box;">
      <div style="max-width:1100px;border:1px solid #cbd5e1;padding:32px;border-radius:8px;background:#f8fafc;">
        <p style="margin:0;font-size:${fontSizePx}px;line-height:1.55;color:#0f172a;">${escapeHtml(text)}</p>
      </div>
    </body></html>`,
  };
}

function buildResolutionFrameHtml(width, height) {
  const scale = width / 1920;
  const h1Size = Math.round(44 * scale);
  const bodySize = Math.round(28 * scale);
  const padY = Math.round(110 * scale);
  const padX = Math.round(140 * scale);
  const text = `FocusRecorder Resolution Benchmark: Clear headings and structured technical paragraphs verify optical accuracy at ${width} by ${height} screen capture resolution.`;
  return {
    text,
    html: `<!doctype html><html><body style="margin:0;width:${width}px;height:${height}px;background:#ffffff;color:#0f172a;font-family:Arial,Helvetica,sans-serif;padding:${padY}px ${padX}px;box-sizing:border-box;">
      <div style="font-size:${h1Size}px;font-weight:700;margin-bottom:${Math.round(32 * scale)}px;color:#0f172a;">FocusRecorder Resolution Benchmark</div>
      <p style="font-size:${bodySize}px;line-height:1.6;margin:0;color:#1e293b;">Clear headings and structured technical paragraphs verify optical accuracy at ${width} by ${height} screen capture resolution.</p>
    </body></html>`,
  };
}

function buildBlankHtml(dark = false) {
  const bg = dark ? '#0b0e14' : '#ffffff';
  return `<!doctype html><html><body style="margin:0;width:1920px;height:1080px;background:${bg};"></body></html>`;
}

async function renderHtmlPng(page, html, width, height, outPath) {
  await page.setViewportSize({ width, height });
  await page.setContent(html, { waitUntil: 'load' });
  await page.screenshot({ path: outPath, type: 'png' });
}

async function encodeImageSequenceToWebm(segments, outPath) {
  // segments: [{ pngPath, durationSec }]
  // Use loop + concat filter + frequent keyframes (-g 5) so <video> duration and seeking are exact.
  const args = ['-y'];
  const filterParts = [];
  for (let i = 0; i < segments.length; i += 1) {
    args.push('-loop', '1', '-framerate', '10', '-t', String(segments[i].durationSec), '-i', segments[i].pngPath);
    filterParts.push(`[${i}:v]`);
  }
  const concatExpr = segments.length > 1
    ? `${filterParts.join('')}concat=n=${segments.length}:v=1:a=0,format=yuv420p[v]`
    : '[0:v]format=yuv420p[v]';

  args.push(
    '-filter_complex', concatExpr,
    '-map', '[v]',
    '-r', '10',
    '-c:v', 'libvpx',
    '-deadline', 'realtime',
    '-cpu-used', '8',
    '-crf', '10',
    '-b:v', '4M',
    '-g', '5',
    '-keyint_min', '5',
    '-auto-alt-ref', '0',
    outPath,
  );
  await execFileAsync('ffmpeg', args);
}

async function runSingleBenchmark(page, name, videoRelUrl, groundTruthText, options = {}) {
  const result = await page.evaluate(
    async ({ videoUrl, gtText, opts }) => {
      return window.__focusOcr.processVideo(videoUrl, {
        ...opts,
        groundTruthText: gtText,
      });
    },
    { videoUrl: videoRelUrl, gtText: groundTruthText, opts: options },
  );
  return { name, ...result };
}

function summarizeRun(r) {
  return {
    name: r.name,
    width: r.width,
    height: r.height,
    durationSec: r.durationSec,
    preprocessingEnabled: r.preprocessingEnabled,
    deduplicationEnabled: r.deduplicationEnabled,
    sampledFrames: r.sampledFrames,
    ocrExecutedFrames: r.ocrExecutedFrames,
    dedupSkippedFrames: r.dedupSkippedFrames,
    dedupSkipRate: r.dedupSkipRate,
    workerInitMs: r.workerInitMs,
    totalWallMs: r.totalWallMs,
    avgOcrPerFrameMs: r.avgOcrPerFrameMs,
    rtf: r.rtf,
    cer: r.accuracy?.cer?.charErrorRate ?? null,
    wer: r.accuracy?.wer?.wordErrorRate ?? null,
    codeWer: r.accuracy?.codeWer?.wordErrorRate ?? null,
    segmentCount: r.segments?.length ?? 0,
    timestampValid: r.timestampVerification?.valid ?? null,
    crossOriginIsolated: r.crossOriginIsolated,
    jsHeapUsedMB: r.jsHeapUsedBytes ? Number((r.jsHeapUsedBytes / 1048576).toFixed(2)) : null,
    segments: r.segments,
    combinedText: r.combinedText,
  };
}

async function main() {
  await fs.mkdir(RESULTS_DIR, { recursive: true });
  await fs.mkdir(FIXTURES_DIR, { recursive: true });

  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), `${PROFILE_TAG}-`));
  const netLog = [];
  const server = await startPocServer({ port: 0 });
  const appUrl = `${server.baseUrl}/ocr/index.html`;

  let context = null;
  try {
    // Stage 1: Generate deterministic HTML-rendered PNG fixtures and WebM videos in Chrome + FFmpeg
    context = await chromium.launchPersistentContext(profileDir, {
      channel: 'chrome',
      headless: true,
      args: CHROME_ARGS,
    });
    const genPage = await context.newPage();

    const slidePaths = [];
    for (let i = 0; i < SLIDE_DECK.length; i += 1) {
      const p = path.join(FIXTURES_DIR, `slide-${i + 1}.png`);
      await renderHtmlPng(genPage, buildSlideHtml(SLIDE_DECK[i]), 1920, 1080, p);
      slidePaths.push({ pngPath: p, durationSec: SLIDE_DECK[i].durationSec });
    }
    const slidesWebm = path.join(FIXTURES_DIR, 'slides-1080p.webm');
    await encodeImageSequenceToWebm(slidePaths, slidesWebm);

    const docPng = path.join(FIXTURES_DIR, 'document-1080p.png');
    await renderHtmlPng(genPage, buildDocumentHtml(), 1920, 1080, docPng);
    const docWebm = path.join(FIXTURES_DIR, 'document-1080p.webm');
    await encodeImageSequenceToWebm([{ pngPath: docPng, durationSec: 4 }], docWebm);

    const codeLightPng = path.join(FIXTURES_DIR, 'code-light-1080p.png');
    await renderHtmlPng(genPage, buildCodeHtml({ dark: false, width: 1920, height: 1080, fontSizePx: 22 }), 1920, 1080, codeLightPng);
    const codeLightWebm = path.join(FIXTURES_DIR, 'code-light-1080p.webm');
    await encodeImageSequenceToWebm([{ pngPath: codeLightPng, durationSec: 4 }], codeLightWebm);

    const codeDarkPng = path.join(FIXTURES_DIR, 'code-dark-1080p.png');
    await renderHtmlPng(genPage, buildCodeHtml({ dark: true, width: 1920, height: 1080, fontSizePx: 22 }), 1920, 1080, codeDarkPng);
    const codeDarkWebm = path.join(FIXTURES_DIR, 'code-dark-1080p.webm');
    await encodeImageSequenceToWebm([{ pngPath: codeDarkPng, durationSec: 4 }], codeDarkWebm);

    const smallSizes = [10, 11, 12];
    const smallSpecs = [];
    for (const sz of smallSizes) {
      const built = buildSmallTextHtml(sz);
      const png = path.join(FIXTURES_DIR, `small-${sz}px-1080p.png`);
      await renderHtmlPng(genPage, built.html, 1920, 1080, png);
      const webm = path.join(FIXTURES_DIR, `small-${sz}px-1080p.webm`);
      await encodeImageSequenceToWebm([{ pngPath: png, durationSec: 3 }], webm);
      smallSpecs.push({ sz, text: built.text, url: `/ocr/fixtures/small-${sz}px-1080p.webm` });
    }

    const resList = [
      { label: '720p', w: 1280, h: 720 },
      { label: '1080p', w: 1920, h: 1080 },
      { label: '4k', w: 3840, h: 2160 },
    ];
    const resSpecs = [];
    for (const r of resList) {
      const built = buildResolutionFrameHtml(r.w, r.h);
      const png = path.join(FIXTURES_DIR, `res-${r.label}.png`);
      await renderHtmlPng(genPage, built.html, r.w, r.h, png);
      const webm = path.join(FIXTURES_DIR, `res-${r.label}.webm`);
      await encodeImageSequenceToWebm([{ pngPath: png, durationSec: 3 }], webm);
      resSpecs.push({ ...r, text: built.text, url: `/ocr/fixtures/res-${r.label}.webm` });
    }

    const blankPng = path.join(FIXTURES_DIR, 'blank-1080p.png');
    await renderHtmlPng(genPage, buildBlankHtml(true), 1920, 1080, blankPng);
    const blankWebm = path.join(FIXTURES_DIR, 'blank-1080p.webm');
    await encodeImageSequenceToWebm([{ pngPath: blankPng, durationSec: 4 }], blankWebm);

    await genPage.close();

    // Stage 2: Cold session OCR benchmarks with CDP network & memory audit
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');

    const coldRequests = new Map();
    cdp.on('Network.requestWillBeSent', (ev) => {
      coldRequests.set(ev.requestId, {
        url: ev.request.url,
        method: ev.request.method,
        isLocal: ev.request.url.startsWith(server.baseUrl) || ev.request.url.startsWith('blob:') || ev.request.url.startsWith('data:'),
      });
    });
    cdp.on('Network.responseReceived', (ev) => {
      const item = coldRequests.get(ev.requestId);
      if (item) {
        item.status = ev.response.status;
        item.fromDiskCache = ev.response.fromDiskCache === true;
        item.fromServiceWorker = ev.response.fromServiceWorker === true;
      }
    });
    cdp.on('Network.loadingFinished', (ev) => {
      const item = coldRequests.get(ev.requestId);
      if (item) {
        item.encodedDataLength = ev.encodedDataLength;
      }
    });

    await page.goto(appUrl, { waitUntil: 'networkidle' });
    const crossOriginIsolated = await page.evaluate(() => window.crossOriginIsolated === true);
    const memBaseline = await sampleWindowsChromeMemory(PROFILE_TAG);

    const initTelemetry = await page.evaluate(() => window.__focusOcr.initWorker());
    const memAfterInit = await sampleWindowsChromeMemory(PROFILE_TAG);

    // 2a. Slides 1080p (44s, 4 slides x 11s)
    const slidesGt = SLIDE_DECK.map((s) => `${s.title} ${s.bullets.join(' ')}`).join(' ');
    const slidesRun = await runSingleBenchmark(page, 'slides_1080p', '/ocr/fixtures/slides-1080p.webm', slidesGt, {
      sampleIntervalSec: 1.0,
      deduplicate: true,
      preprocess: true,
      knownDurationSec: 44,
    });

    // Compute per-slide transition timing accuracy & missed transitions
    const expectedTransitions = [0, 11, 22, 33];
    const transitionChecks = expectedTransitions.map((expStart, idx) => {
      const expectedText = `${SLIDE_DECK[idx].title} ${SLIDE_DECK[idx].bullets.join(' ')}`;
      const matched = slidesRun.segments.find((seg) => Math.abs(seg.start - expStart) <= 1.0);
      const slideAcc = matched ? evaluateOcrAccuracy(expectedText, matched.text) : null;
      return {
        slideIndex: idx + 1,
        expectedStartSec: expStart,
        matchedStartSec: matched ? matched.start : null,
        deltaSec: matched ? Number((matched.start - expStart).toFixed(3)) : null,
        within1Sec: Boolean(matched),
        cer: slideAcc?.cer?.charErrorRate ?? null,
        wer: slideAcc?.wer?.wordErrorRate ?? null,
      };
    });

    // 2b. Dense Document 1080p
    const docGt = `${DENSE_DOCUMENT.heading} ${DENSE_DOCUMENT.paragraphs.join(' ')}`;
    const docRun = await runSingleBenchmark(page, 'document_1080p', '/ocr/fixtures/document-1080p.webm', docGt, {
      sampleIntervalSec: 2.0,
      deduplicate: true,
      preprocess: true,
      knownDurationSec: 4,
    });

    // 2c. Code Editor Light vs Dark (raw vs preprocessed)
    const codeGt = CODE_SNIPPET_LINES.join('\n');
    const codeLightRaw = await runSingleBenchmark(page, 'code_light_1080p_raw', '/ocr/fixtures/code-light-1080p.webm', codeGt, {
      sampleIntervalSec: 2.0,
      deduplicate: true,
      preprocess: false,
      knownDurationSec: 4,
    });
    const codeLightPrep = await runSingleBenchmark(page, 'code_light_1080p_preprocessed', '/ocr/fixtures/code-light-1080p.webm', codeGt, {
      sampleIntervalSec: 2.0,
      deduplicate: true,
      preprocess: true,
      smallTextBoost: false,
      knownDurationSec: 4,
    });
    const codeDarkRaw = await runSingleBenchmark(page, 'code_dark_1080p_raw', '/ocr/fixtures/code-dark-1080p.webm', codeGt, {
      sampleIntervalSec: 2.0,
      deduplicate: true,
      preprocess: false,
      knownDurationSec: 4,
    });
    const codeDarkPrep = await runSingleBenchmark(page, 'code_dark_1080p_preprocessed', '/ocr/fixtures/code-dark-1080p.webm', codeGt, {
      sampleIntervalSec: 2.0,
      deduplicate: true,
      preprocess: true,
      smallTextBoost: false,
      knownDurationSec: 4,
    });

    // 2d. Small text 10px / 11px / 12px (raw vs preprocessed 2x boost)
    const smallRuns = [];
    for (const sp of smallSpecs) {
      const raw = await runSingleBenchmark(page, `small_${sp.sz}px_raw`, sp.url, sp.text, {
        sampleIntervalSec: 3.0,
        deduplicate: false,
        preprocess: false,
        knownDurationSec: 3,
      });
      const prep = await runSingleBenchmark(page, `small_${sp.sz}px_preprocessed_2x`, sp.url, sp.text, {
        sampleIntervalSec: 3.0,
        deduplicate: false,
        preprocess: true,
        smallTextBoost: true,
        knownDurationSec: 3,
      });
      smallRuns.push(summarizeRun(raw), summarizeRun(prep));
    }

    // 2e. Multi-resolution 720p, 1080p, 4K
    const resRuns = [];
    for (const rp of resSpecs) {
      if (rp.label === '720p') {
        const raw720 = await runSingleBenchmark(page, 'resolution_720p_raw', rp.url, rp.text, {
          sampleIntervalSec: 3.0,
          deduplicate: false,
          preprocess: false,
          knownDurationSec: 3,
        });
        resRuns.push(summarizeRun(raw720));
      }
      const prepRes = await runSingleBenchmark(page, `resolution_${rp.label}_preprocessed`, rp.url, rp.text, {
        sampleIntervalSec: 3.0,
        deduplicate: false,
        preprocess: true,
        knownDurationSec: 3,
      });
      resRuns.push(summarizeRun(prepRes));
    }
    const memPeakDuringOcr = await sampleWindowsChromeMemory(PROFILE_TAG);

    // 2f. Edited timeline seek mapping & blank video edge case
    const editedClips = [
      { startTime: 3, endTime: 18 },
      { startTime: 25, endTime: 40 },
    ];
    const editedResult = await page.evaluate(
      async ({ videoUrl, clips }) => {
        const ocrRes = await window.__focusOcr.processVideo(videoUrl, {
          sampleIntervalSec: 1.0,
          deduplicate: true,
          preprocess: true,
          clips,
          knownDurationSec: 44,
        });
        const seekCheck = await window.__focusOcr.verifyVideoSeekPositions(videoUrl, ocrRes.editedTimeline);
        return {
          segmentCount: ocrRes.segments.length,
          editedTimeline: ocrRes.editedTimeline,
          seekCheck,
        };
      },
      { videoUrl: '/ocr/fixtures/slides-1080p.webm', clips: editedClips },
    );

    const blankRun = await runSingleBenchmark(page, 'blank_dark_1080p', '/ocr/fixtures/blank-1080p.webm', null, {
      sampleIntervalSec: 1.0,
      deduplicate: true,
      preprocess: true,
      knownDurationSec: 4,
    });

    // Terminate worker and measure memory cleanup
    const terminateRes = await page.evaluate(() => window.__focusOcr.terminateWorker());
    await page.waitForTimeout(400);
    const memAfterTerminate = await sampleWindowsChromeMemory(PROFILE_TAG);

    const coldReqList = [...coldRequests.values()];
    const coldExternalBytes = coldReqList
      .filter((r) => !r.isLocal)
      .reduce((acc, r) => acc + (r.encodedDataLength || 0), 0);
    const coldNonGet = coldReqList.filter((r) => r.method !== 'GET');

    await context.close();
    context = null;

    // Stage 3: Warm restart cache & zero-external-byte audit
    context = await chromium.launchPersistentContext(profileDir, {
      channel: 'chrome',
      headless: true,
      args: CHROME_ARGS,
    });
    const warmPage = await context.newPage();
    const warmCdp = await context.newCDPSession(warmPage);
    await warmCdp.send('Network.enable');

    const warmRequests = new Map();
    warmCdp.on('Network.requestWillBeSent', (ev) => {
      warmRequests.set(ev.requestId, {
        url: ev.request.url,
        method: ev.request.method,
        isLocal: ev.request.url.startsWith(server.baseUrl) || ev.request.url.startsWith('blob:') || ev.request.url.startsWith('data:'),
      });
    });
    warmCdp.on('Network.responseReceived', (ev) => {
      const item = warmRequests.get(ev.requestId);
      if (item) {
        item.status = ev.response.status;
        item.fromDiskCache = ev.response.fromDiskCache === true;
      }
    });
    warmCdp.on('Network.loadingFinished', (ev) => {
      const item = warmRequests.get(ev.requestId);
      if (item) {
        item.encodedDataLength = ev.encodedDataLength;
      }
    });

    await warmPage.goto(appUrl, { waitUntil: 'networkidle' });
    const warmDocRun = await runSingleBenchmark(warmPage, 'warm_restart_document_1080p', '/ocr/fixtures/document-1080p.webm', docGt, {
      sampleIntervalSec: 2.0,
      deduplicate: true,
      preprocess: true,
      knownDurationSec: 4,
    });
    const warmIndexedDbs = await warmPage.evaluate(async () => {
      if (!indexedDB?.databases) return [];
      return indexedDB.databases();
    });
    const warmReqList = [...warmRequests.values()];
    const warmExternalReqs = warmReqList.filter((r) => !r.isLocal);
    const warmExternalWireBytes = warmExternalReqs
      .filter((r) => !r.fromDiskCache)
      .reduce((acc, r) => acc + (r.encodedDataLength || 0), 0);
    const warmNonGet = warmReqList.filter((r) => r.method !== 'GET');

    await context.close();
    context = null;

    const report = {
      generatedAt: new Date().toISOString(),
      environment: {
        node: process.version,
        platform: process.platform,
        crossOriginIsolated,
        tesseractVersion: '5.1.1',
      },
      memory: {
        baseline: memBaseline,
        afterInit: memAfterInit,
        peakDuringOcr: memPeakDuringOcr,
        afterTerminate: memAfterTerminate,
        workerInit: initTelemetry,
        workerTerminate: terminateRes,
      },
      privacyAndCache: {
        cold: {
          totalRequests: coldReqList.length,
          nonGetCount: coldNonGet.length,
          externalUrls: coldReqList.filter((r) => !r.isLocal).map((r) => ({ url: r.url, status: r.status, encodedDataLength: r.encodedDataLength })),
          externalBytes: coldExternalBytes,
        },
        warmRestart: {
          totalRequests: warmReqList.length,
          nonGetCount: warmNonGet.length,
          externalRequests: warmExternalReqs,
          externalWireBytes: warmExternalWireBytes,
          indexedDbDatabases: warmIndexedDbs,
          docAccuracy: summarizeRun(warmDocRun).cer,
          workerInitMs: warmDocRun.workerInitMs,
        },
      },
      benchmarks: {
        slides1080p: {
          ...summarizeRun(slidesRun),
          transitionChecks,
          transitionsWithin1SecRate: transitionChecks.filter((t) => t.within1Sec).length / transitionChecks.length,
          missedTransitions: transitionChecks.filter((t) => !t.within1Sec).length,
        },
        document1080p: summarizeRun(docRun),
        codeEditors: [
          summarizeRun(codeLightRaw),
          summarizeRun(codeLightPrep),
          summarizeRun(codeDarkRaw),
          summarizeRun(codeDarkPrep),
        ],
        smallText: smallRuns,
        resolutions: resRuns,
        editedVideoSeek: editedResult,
        blankVideo: summarizeRun(blankRun),
      },
    };

    const outFile = path.join(RESULTS_DIR, 'phase2-ocr-audit.json');
    await fs.writeFile(outFile, JSON.stringify(report, null, 2), 'utf8');
    console.log(`Phase 2 OCR benchmark complete. Results written to ${outFile}`);
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
    await server.close().catch(() => {});
    await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
