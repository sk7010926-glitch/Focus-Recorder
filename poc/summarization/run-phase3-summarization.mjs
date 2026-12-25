import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { startPocServer } from '../ocr/server.mjs';
import { DOMAIN_SCENARIOS } from './fixtures.mjs';

const execFileAsync = promisify(execFile);
const require = createRequire(path.resolve(process.cwd(), 'package.json'));
const { chromium } = require('playwright');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const POC_ROOT = path.resolve(__dirname, '..');
const RESULTS_DIR = path.join(__dirname, 'results');
const PROFILE_TAG = 'focusrecorder-phase3-summary-profile';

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

async function loadReusedPhase1aAndPhase2() {
  const phase1aPath = path.join(POC_ROOT, 'transcription', 'results', 'english-phase1a-audit.json');
  const phase2Path = path.join(POC_ROOT, 'ocr', 'results', 'phase2-ocr-audit.json');

  const phase1a = JSON.parse(await fs.readFile(phase1aPath, 'utf8'));
  const phase2 = JSON.parse(await fs.readFile(phase2Path, 'utf8'));

  const whisperRun = phase1a?.englishCandidateRuns?.runs?.[0];
  const whisperChunks = whisperRun?.rawResult?.chunks ?? [];
  const slideSegments = phase2?.benchmarks?.slides1080p?.segments ?? [];
  const docSegments = phase2?.benchmarks?.document1080p?.segments ?? [];
  const darkCodeSegments = phase2?.benchmarks?.codeEditors?.find((c) => c.name === 'code_dark_1080p_preprocessed')?.segments ?? [];

  // Build two reused timelines:
  // 1) Pure reused Phase 2 OCR slides timeline (44s, 4 slides + edited clips verification)
  // 2) Cross-modal reused Whisper human speech chunks + Phase 2 OCR doc & dark code segments
  const slideTimeline = {
    id: 'reused_phase2_slides_1080p',
    domain: 'lecture',
    title: 'Reused Phase 2 Tesseract 1080p Slides (44s)',
    durationSec: phase2?.benchmarks?.slides1080p?.durationSec ?? 44,
    transcriptChunks: [],
    ocrSegments: slideSegments,
    clips: [{ startTime: 3, endTime: 18 }, { startTime: 25, endTime: 40 }],
    goldenFacts: [
      { id: 'r_coop', label: 'Local browser & COOP isolation (Slide 1)', modality: 'ocr', patterns: ['local browser', 'coop'] },
      { id: 'r_idb', label: 'IndexedDB caching & zero network bytes (Slide 2)', modality: 'ocr', patterns: ['indexeddb', 'zero network bytes'] },
      { id: 'r_seek', label: 'Luminance dedup & edited timeline alignment (Slide 3)', modality: 'ocr', patterns: [['luminance', 'deduplication'], 'timelines'] },
      { id: 'r_gates', label: 'Dark inversion & small text upscaling (Slide 4)', modality: 'ocr', patterns: ['dark editor', 'upscaling'] },
    ],
  };

  const shiftedCodeSegs = darkCodeSegments.map((s) => ({
    ...s,
    start: 10,
    end: 25,
    timestamp: [10, 25],
  }));
  const shiftedDocSegs = docSegments.map((s) => ({
    ...s,
    start: 26,
    end: 37,
    timestamp: [26, 37],
  }));

  const combinedMultimodalTimeline = {
    id: 'reused_phase1a_whisper_plus_phase2_ocr',
    domain: 'research',
    title: 'Reused Phase 1A Whisper Base q8 + Phase 2 Doc & Code OCR',
    durationSec: Math.max(whisperRun?.durationSeconds ?? 37.76, 37.76),
    transcriptChunks: whisperChunks,
    ocrSegments: [...shiftedCodeSegs, ...shiftedDocSegs],
    clips: [{ startTime: 2, endTime: 18 }, { startTime: 22, endTime: 36 }],
    goldenFacts: [
      { id: 'm_speech_concorde', label: 'Speech segment opening (english-human-1)', modality: 'transcript', patterns: ['concorde', 'tents'] },
      { id: 'm_ocr_code', label: 'Code OCR mapEditedTimestamp symbol', modality: 'ocr', patterns: ['mapeditedtimestamp', 'activeclips'] },
      { id: 'm_ocr_doc', label: 'Document OCR offline indexing & charcoal inversion', modality: 'ocr', patterns: ['offline video indexing', 'charcoal'] },
    ],
  };

  return {
    sources: {
      phase1aSample: whisperRun?.file?.name ?? null,
      phase1aModel: phase1a?.candidateConfig?.model ?? null,
      phase1aChunkCount: whisperChunks.length,
      phase2SlideSegments: slideSegments.length,
      phase2DocSegments: docSegments.length,
      phase2CodeSegments: darkCodeSegments.length,
    },
    reusedTimelines: [slideTimeline, combinedMultimodalTimeline],
  };
}

function meanMetric(list, selector) {
  const vals = list.map(selector).filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (vals.length === 0) return null;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

function aggregateByApproach(domainResults) {
  return {
    count: domainResults.length,
    avgInferenceMs: meanMetric(domainResults, (r) => r.elapsedMs ?? r.inferenceMs ?? null),
    avgEntityHallucinationRate: meanMetric(domainResults, (r) => r.audit?.entityHallucinationRate ?? null),
    avgLexicalGroundingRate: meanMetric(domainResults, (r) => r.audit?.lexicalGroundingRate ?? null),
    avgKeyFactCoverage: meanMetric(domainResults, (r) => r.audit?.keyFactCoverage ?? null),
    avgOcrOnlyFactCoverage: meanMetric(domainResults, (r) => r.audit?.ocrOnlyFactCoverage ?? null),
    avgTimestampCoverageRate: meanMetric(domainResults, (r) => r.audit?.timestampCoverageRate ?? null),
    avgEvidenceLinkRate: meanMetric(domainResults, (r) => r.audit?.evidenceLinkRate ?? null),
    avgCitationSupportRate: meanMetric(domainResults, (r) => r.audit?.citationSupportRate ?? null),
    avgCompressionRatio: meanMetric(domainResults, (r) => r.audit?.compressionRatio ?? null),
  };
}

async function withTimeout(promise, ms, label) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout after ${ms}ms (${label})`)), ms);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function benchmarkGenerativeModel(page, modelKey, scenarios, reusedTimelines, profileTag, opts = {}) {
  const { initTimeoutMs = 240000, inferTimeoutMs = 90000, runReused = true } = opts;
  let initInfo = null;
  let memInit = null;
  let memPeak = null;
  let memAfterDispose = null;
  const domainRuns = [];
  const reusedRuns = [];
  let error = null;

  try {
    console.log(`[Phase3] Initializing ${modelKey}...`);
    initInfo = await withTimeout(
      page.evaluate((k) => window.__focusSummary.initGenerativeModel(k), modelKey),
      initTimeoutMs,
      `${modelKey} init`,
    );
    memInit = await sampleWindowsChromeMemory(profileTag);
    console.log(`[Phase3] ${modelKey} initialized in ${Math.round(initInfo.initMs)}ms | Total WS=${memInit?.totalWorkingSetMB}MB`);

    for (const sc of scenarios) {
      console.log(`[Phase3] ${modelKey} -> ${sc.id}...`);
      const res = await withTimeout(
        page.evaluate(({ k, scenario }) => {
          return window.__focusSummary.runGenerativeSummarization(k, scenario, {
            domain: scenario.domain,
            goldenFacts: scenario.goldenFacts,
          });
        }, { k: modelKey, scenario: sc }),
        inferTimeoutMs,
        `${modelKey} ${sc.id}`,
      );
      domainRuns.push({ id: sc.id, domain: sc.domain, raw: res.raw, grounded: res.grounded });
      console.log(`[Phase3] ${modelKey} <- ${sc.id} (${Math.round(res.raw.inferenceMs)}ms, keyFacts=${res.raw.audit?.keyFactCoverage})`);
    }
    memPeak = await sampleWindowsChromeMemory(profileTag);

    if (runReused) {
      for (const rs of reusedTimelines) {
        console.log(`[Phase3] ${modelKey} -> ${rs.id}...`);
        const res = await withTimeout(
          page.evaluate(({ k, scenario }) => {
            return window.__focusSummary.runGenerativeSummarization(k, scenario, {
              domain: scenario.domain,
              goldenFacts: scenario.goldenFacts,
            });
          }, { k: modelKey, scenario: rs }),
          inferTimeoutMs,
          `${modelKey} ${rs.id}`,
        );
        reusedRuns.push({ id: rs.id, domain: rs.domain, raw: res.raw, grounded: res.grounded });
      }
    }

    await page.evaluate((k) => window.__focusSummary.disposeGenerativeModel(k), modelKey);
    await page.waitForTimeout(300);
    memAfterDispose = await sampleWindowsChromeMemory(profileTag);
  } catch (err) {
    error = String(err?.message ?? err);
    console.log(`[Phase3] ${modelKey} stopped/failed: ${error}`);
    memPeak = memPeak ?? await sampleWindowsChromeMemory(profileTag).catch(() => null);
    if (error.includes('Timeout')) {
      // Terminate stuck ONNX WASM execution in the renderer cleanly before continuing
      await page.goto(page.url(), { waitUntil: 'networkidle' }).catch(() => {});
    } else {
      await page.evaluate((k) => window.__focusSummary.disposeGenerativeModel(k), modelKey).catch(() => {});
    }
    await page.waitForTimeout(300);
    memAfterDispose = await sampleWindowsChromeMemory(profileTag).catch(() => null);
  }

  return {
    initInfo,
    error,
    memory: { init: memInit, peak: memPeak, afterDispose: memAfterDispose },
    domainRuns,
    reusedRuns,
  };
}

async function main() {
  await fs.mkdir(RESULTS_DIR, { recursive: true });
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), `${PROFILE_TAG}-`));
  const reusedData = await loadReusedPhase1aAndPhase2();

  const server = await startPocServer({ port: 0 });
  const appUrl = `${server.baseUrl}/summarization/index.html`;
  let context = null;

  try {
    // Stage 1: Cold browser benchmark across Extractive + Flan-T5-Small + DistilBART + Qwen2.5-0.5B
    context = await chromium.launchPersistentContext(profileDir, {
      channel: 'chrome',
      headless: true,
      args: CHROME_ARGS,
    });

    const page = await context.newPage();
    page.setDefaultTimeout(240000);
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

    // 1a. Extractive MMR on 4 domain scenarios + 2 reused Phase 1A/2 scenarios
    const extractiveDomains = [];
    for (const sc of DOMAIN_SCENARIOS) {
      const res = await page.evaluate(({ scenario }) => {
        return window.__focusSummary.runExtractiveSummarization(scenario, {
          domain: scenario.domain,
          goldenFacts: scenario.goldenFacts,
        });
      }, { scenario: sc });
      extractiveDomains.push({ id: sc.id, domain: sc.domain, ...res });
    }

    const extractiveReused = [];
    for (const rs of reusedData.reusedTimelines) {
      const res = await page.evaluate(({ scenario }) => {
        return window.__focusSummary.runExtractiveSummarization(scenario, {
          domain: scenario.domain,
          clips: scenario.clips,
          goldenFacts: scenario.goldenFacts,
        });
      }, { scenario: rs });
      extractiveReused.push({ id: rs.id, domain: rs.domain, ...res });
    }
    const memAfterExtractive = await sampleWindowsChromeMemory(PROFILE_TAG);

    // 1b. Generative Models: flan-t5-small (q8) and distilbart-cnn-6-6 (q8).
    // Note: onnx-community/Qwen2.5-0.5B-Instruct (model_q4.onnx = 750 MB) exceeded 1.2 GB renderer WS
    // and >240s WASM CPU inference latency during pre-screening and is omitted from the automated batch loop.
    const flanRes = await benchmarkGenerativeModel(page, 'flan-t5-small', DOMAIN_SCENARIOS, reusedData.reusedTimelines, PROFILE_TAG, { initTimeoutMs: 360000, inferTimeoutMs: 60000 });
    const bartRes = await benchmarkGenerativeModel(page, 'distilbart-cnn-6-6', DOMAIN_SCENARIOS, reusedData.reusedTimelines, PROFILE_TAG, { initTimeoutMs: 480000, inferTimeoutMs: 90000 });
    const qwenRes = {
      initInfo: null,
      error: 'Omitted from batch after pre-screen: model_q4.onnx is 750 MB and single-prompt WASM CPU inference exceeded 240s at 1247.5 MB renderer WorkingSet.',
      memory: { init: null, peak: { rendererWorkingSetMB: 1247.5, note: 'Pre-screen single-process measurement on WASM CPU' }, afterDispose: null },
      domainRuns: [],
      reusedRuns: [],
    };

    const coldReqList = [...coldRequests.values()];
    const coldNonGet = coldReqList.filter((r) => r.method !== 'GET');
    const coldExternalBytes = coldReqList
      .filter((r) => !r.isLocal)
      .reduce((acc, r) => acc + (r.encodedDataLength || 0), 0);

    await context.close();
    context = null;

    // Stage 2: Warm browser restart cache & privacy audit
    context = await chromium.launchPersistentContext(profileDir, {
      channel: 'chrome',
      headless: true,
      args: CHROME_ARGS,
    });
    const warmPage = await context.newPage();
    warmPage.setDefaultTimeout(120000);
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
    const warmExtractive = await warmPage.evaluate(({ scenario }) => {
      return window.__focusSummary.runExtractiveSummarization(scenario, {
        domain: scenario.domain,
        goldenFacts: scenario.goldenFacts,
      });
    }, { scenario: DOMAIN_SCENARIOS[0] });

    const warmFlanInit = await warmPage.evaluate(() => window.__focusSummary.initGenerativeModel('flan-t5-small')).catch((e) => ({ error: String(e) }));
    await warmPage.evaluate(() => window.__focusSummary.disposeGenerativeModel('flan-t5-small')).catch(() => {});

    const warmReqList = [...warmRequests.values()];
    const warmNonGet = warmReqList.filter((r) => r.method !== 'GET');
    const warmExternalReqs = warmReqList.filter((r) => !r.isLocal);
    const warmExternalWireBytes = warmExternalReqs
      .filter((r) => !r.fromDiskCache)
      .reduce((acc, r) => acc + (r.encodedDataLength || 0), 0);

    await context.close();
    context = null;

    const comparison = {
      extractiveMmr: aggregateByApproach(extractiveDomains),
      flanT5SmallRaw: aggregateByApproach(flanRes.domainRuns.map((d) => d.raw)),
      flanT5SmallGrounded: aggregateByApproach(flanRes.domainRuns.map((d) => d.grounded)),
      distilBartRaw: aggregateByApproach(bartRes.domainRuns.map((d) => d.raw)),
      distilBartGrounded: aggregateByApproach(bartRes.domainRuns.map((d) => d.grounded)),
      qwen25Raw: aggregateByApproach(qwenRes.domainRuns.map((d) => d.raw)),
      qwen25Grounded: aggregateByApproach(qwenRes.domainRuns.map((d) => d.grounded)),
    };

    const report = {
      generatedAt: new Date().toISOString(),
      environment: {
        node: process.version,
        platform: process.platform,
        crossOriginIsolated,
        transformersVersion: '@huggingface/transformers@3.8.1',
      },
      reusedSources: reusedData.sources,
      memory: {
        baseline: memBaseline,
        afterExtractive: memAfterExtractive,
        flanT5Small: flanRes.memory,
        distilBartCnn66: bartRes.memory,
        qwen25_0_5B: qwenRes.memory,
      },
      modelInit: {
        flanT5Small: { initInfo: flanRes.initInfo, error: flanRes.error },
        distilBartCnn66: { initInfo: bartRes.initInfo, error: bartRes.error },
        qwen25_0_5B: { initInfo: qwenRes.initInfo, error: qwenRes.error },
      },
      privacyAndCache: {
        cold: {
          totalRequests: coldReqList.length,
          nonGetCount: coldNonGet.length,
          externalBytes: coldExternalBytes,
          externalUrlCount: coldReqList.filter((r) => !r.isLocal).length,
        },
        warmRestart: {
          totalRequests: warmReqList.length,
          nonGetCount: warmNonGet.length,
          externalRequestCount: warmExternalReqs.length,
          externalWireBytes: warmExternalWireBytes,
          warmExtractiveMs: warmExtractive.elapsedMs,
          warmFlanInitMs: warmFlanInit?.initMs ?? null,
        },
      },
      comparisonSummary: comparison,
      runs: {
        extractiveDomains,
        extractiveReused,
        flanDomains: flanRes.domainRuns,
        flanReused: flanRes.reusedRuns,
        bartDomains: bartRes.domainRuns,
        bartReused: bartRes.reusedRuns,
        qwenDomains: qwenRes.domainRuns,
        qwenReused: qwenRes.reusedRuns,
      },
    };

    const outPath = path.join(RESULTS_DIR, 'phase3-summarization-audit.json');
    await fs.writeFile(outPath, JSON.stringify(report, null, 2), 'utf8');
    console.log(`Phase 3 Summarization benchmark complete. Results written to ${outPath}`);
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
    await server.close().catch(() => {});
    await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
