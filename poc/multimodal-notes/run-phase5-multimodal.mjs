import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { startPocServer } from '../ocr/server.mjs';
import { DOMAIN_SCENARIOS } from '../summarization/fixtures.mjs';
import { HOLDOUT_SCENARIOS, EDGE_CASE_SCENARIOS } from '../notes/holdout-fixtures.mjs';
import { PHASE5_SCENARIOS } from './multimodal-fixtures.mjs';

const execFileAsync = promisify(execFile);
const require = createRequire(path.resolve(process.cwd(), 'package.json'));
const { chromium } = require('playwright');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const POC_ROOT = path.resolve(__dirname, '..');
const RESULTS_DIR = path.join(__dirname, 'results');
const PROFILE_TAG = 'focusrecorder-phase5-multimodal-profile';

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

async function ensureSeekTestVideo() {
  const realSlideWebm = path.join(POC_ROOT, 'ocr', 'fixtures', 'slides-1080p.webm');
  const exists = await fs.stat(realSlideWebm).then((s) => s.isFile()).catch(() => false);
  if (exists) {
    return { url: '/ocr/fixtures/slides-1080p.webm', reusedPhase2Video: true };
  }
  const fallbackWebm = path.join(RESULTS_DIR, '_seek-test-44s.webm');
  await execFileAsync('ffmpeg', [
    '-y',
    '-f', 'lavfi',
    '-i', 'color=c=#1e293b:s=640x360:r=10:d=44',
    '-c:v', 'libvpx',
    '-g', '5',
    '-keyint_min', '5',
    fallbackWebm,
  ]);
  return { url: '/multimodal-notes/results/_seek-test-44s.webm', reusedPhase2Video: false };
}

async function loadReusedPhase1aAndPhase2() {
  const phase1a = JSON.parse(await fs.readFile(path.join(POC_ROOT, 'transcription', 'results', 'english-phase1a-audit.json'), 'utf8'));
  const phase2 = JSON.parse(await fs.readFile(path.join(POC_ROOT, 'ocr', 'results', 'phase2-ocr-audit.json'), 'utf8'));

  const whisperRun = phase1a?.englishCandidateRuns?.runs?.[0];
  const whisperChunks = whisperRun?.rawResult?.chunks ?? [];
  const slideSegments = phase2?.benchmarks?.slides1080p?.segments ?? [];
  const docSegments = phase2?.benchmarks?.document1080p?.segments ?? [];
  const darkCodeSegments = phase2?.benchmarks?.codeEditors?.find((c) => c.name === 'code_dark_1080p_preprocessed')?.segments ?? [];

  // Scenario A: Reused 44s Phase 2 Slides paired with cut-seam & deleted-middle clips + real WebM seek verification
  const reusedSlides = {
    id: 'reused_phase2_slides_real_video_seams',
    domain: 'lecture',
    durationSec: phase2?.benchmarks?.slides1080p?.durationSec ?? 44,
    transcriptChunks: [],
    ocrSegments: slideSegments,
    clips: [
      { id: 'c1', startTime: 3, endTime: 18 },
      { id: 'c2', startTime: 18, endTime: 25 }, // deleted middle [25..28]? No, let's test BOTH contiguous seam (3..18 + 18..25) and deleted gap (25..28 deleted, keep 28..41)!
      { id: 'c3', startTime: 28, endTime: 41 },
    ],
    goldenFacts: [
      { id: 'r_coop', modality: 'ocr', patterns: ['local browser', 'coop'] },
      { id: 'r_idb', modality: 'ocr', patterns: ['indexeddb', 'zero network bytes'] },
      { id: 'r_seek', modality: 'ocr', patterns: [['luminance', 'deduplication'], 'timelines'] },
      { id: 'r_gates', modality: 'ocr', patterns: ['dark editor', 'upscaling'] },
    ],
  };

  // Scenario B: Reused Phase 1A Whisper human sample paired with Phase 2 Doc & Dark Code OCR
  const reusedCombined = {
    id: 'reused_phase1a_whisper_plus_phase2_ocr',
    domain: 'research',
    durationSec: Math.max(whisperRun?.durationSeconds ?? 37.76, 37.76),
    transcriptChunks: whisperChunks,
    ocrSegments: [
      ...darkCodeSegments.map((s) => ({ ...s, start: 10, end: 25, timestamp: [10, 25] })),
      ...docSegments.map((s) => ({ ...s, start: 26, end: 37, timestamp: [26, 37] })),
    ],
    clips: [
      { startTime: 2, endTime: 16 },
      { startTime: 22, endTime: 36 },
    ],
    expectedCodeSnippets: darkCodeSegments.map((s) => s.rawText),
    goldenFacts: [
      { id: 'm_speech_concorde', modality: 'transcript', patterns: ['concorde', 'tents'] },
      { id: 'm_ocr_code', modality: 'ocr', patterns: ['mapeditedtimestamp', 'activeclips'] },
      { id: 'm_ocr_doc', modality: 'ocr', patterns: ['offline video indexing', 'charcoal'] },
    ],
  };

  return { reusedSlides, reusedCombined };
}

function meanMetric(items, sel) {
  const vals = items.map(sel).filter((x) => typeof x === 'number' && Number.isFinite(x));
  return vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
}

function summarizeRuns(runs) {
  return {
    count: runs.length,
    avgElapsedMs: meanMetric(runs, (r) => r.elapsedMs),
    avgHallucinationRate: meanMetric(runs, (r) => r.quality?.entityHallucinationRate),
    avgLexicalGroundingRate: meanMetric(runs, (r) => r.quality?.lexicalGroundingRate),
    avgCitationSupportRate: meanMetric(runs, (r) => r.quality?.citationSupportRate),
    avgProvenanceConsistencyRate: meanMetric(runs, (r) => r.quality?.provenanceConsistencyRate),
    avgFactCoverage: meanMetric(runs, (r) => r.quality?.factCoverage),
    avgAlignmentPrecision: meanMetric(runs, (r) => r.quality?.alignmentPrecision),
    avgAlignmentRecall: meanMetric(runs, (r) => r.quality?.alignmentRecall),
    avgConflictPrecision: meanMetric(runs, (r) => r.quality?.conflictPrecision),
    avgConflictRecall: meanMetric(runs, (r) => r.quality?.conflictRecall),
    maxMergedSpanSec: runs.reduce((mx, r) => Math.max(mx, r.quality?.maxMergedSpanSec ?? 0), 0),
    maxCutSeamRoundTripErr: runs.reduce((mx, r) => Math.max(mx, r.quality?.maxCutSeamRoundTripErr ?? 0), 0),
  };
}

async function main() {
  await fs.mkdir(RESULTS_DIR, { recursive: true });
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), `${PROFILE_TAG}-`));
  const seekVideoInfo = await ensureSeekTestVideo();
  const reused = await loadReusedPhase1aAndPhase2();

  const server = await startPocServer({ port: 0 });
  const appUrl = `${server.baseUrl}/multimodal-notes/index.html`;
  let context = null;

  try {
    context = await chromium.launchPersistentContext(profileDir, {
      channel: 'chrome',
      headless: true,
      args: CHROME_ARGS,
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');

    const netRequests = [];
    cdp.on('Network.requestWillBeSent', (ev) => {
      netRequests.push({
        url: ev.request.url,
        method: ev.request.method,
        isLocal: ev.request.url.startsWith(server.baseUrl) || ev.request.url.startsWith('blob:') || ev.request.url.startsWith('data:'),
      });
    });

    await page.goto(appUrl, { waitUntil: 'networkidle' });
    const crossOriginIsolated = await page.evaluate(() => window.crossOriginIsolated === true);
    const memBaseline = await sampleWindowsChromeMemory(PROFILE_TAG);

    async function evalMultimodal(sc) {
      return page.evaluate(({ scenario }) => {
        const out = window.__focusMultimodal.runMultimodalNotes(scenario, {
          domain: scenario.domain ?? 'auto',
          clips: scenario.clips ?? null,
          maxMergeSpanSec: 120,
          evalSpec: scenario,
        });
        return {
          id: scenario.id,
          domain: out.notes.domain,
          status: out.notes.status,
          elapsedMs: out.notes.elapsedMs,
          warnings: out.notes.warnings,
          provenanceCounts: out.notes.provenanceCounts,
          alignment: out.notes.alignment,
          editedStatuses: out.notes.items.map((it) => it.editedMapping?.status),
          quality: out.quality,
          markdownPreview: out.notes.markdownNotes.slice(0, 800),
          jsHeapUsedMB: out.jsHeapUsedBytes ? Number((out.jsHeapUsedBytes / 1048576).toFixed(2)) : null,
        };
      }, { scenario: sc });
    }

    // 1. Phase 5 dedicated multimodal alignment, conflicts, OCR errors & unseen cut-seam holdout
    const phase5Runs = [];
    for (const sc of PHASE5_SCENARIOS) {
      phase5Runs.push(await evalMultimodal(sc));
    }

    // 2. Real video <video>.currentTime seam navigation on Reused Phase 2 Slides (44s WebM)
    const reusedSlidesRun = await evalMultimodal(reused.reusedSlides);
    const realVideoNavAudit = await page.evaluate(
      async ({ videoUrl, scenario }) => {
        const out = window.__focusMultimodal.runMultimodalNotes(scenario, {
          domain: scenario.domain,
          clips: scenario.clips,
          maxMergeSpanSec: 120,
        });
        return window.__focusMultimodal.verifyVideoNavigation(videoUrl, out.notes.items, scenario.clips);
      },
      { videoUrl: seekVideoInfo.url, scenario: reused.reusedSlides },
    );

    // 3. Real reused Phase 1A Whisper + Phase 2 Doc & Dark Code OCR
    const reusedCombinedRun = await evalMultimodal(reused.reusedCombined);

    // 4. Phase 4 Dev + Unseen Holdouts verified under Phase 5 engine (with bounded spans & provenance)
    const priorDevAndHoldoutRuns = [];
    for (const sc of [...DOMAIN_SCENARIOS, ...HOLDOUT_SCENARIOS]) {
      priorDevAndHoldoutRuns.push(await evalMultimodal(sc));
    }

    // 5. Robustness edge cases (especially 45-min long recording validating maxMergedSpanSec <= 120s!)
    const edgeRuns = [];
    for (const ec of EDGE_CASE_SCENARIOS) {
      edgeRuns.push(await evalMultimodal(ec));
    }

    const memPeak = await sampleWindowsChromeMemory(PROFILE_TAG);
    const nonGetCount = netRequests.filter((r) => r.method !== 'GET').length;
    const externalRequestCount = netRequests.filter((r) => !r.isLocal).length;

    await context.close();
    context = null;

    const report = {
      generatedAt: new Date().toISOString(),
      environment: {
        node: process.version,
        platform: process.platform,
        crossOriginIsolated,
        realVideoUrl: seekVideoInfo.url,
        reusedPhase2Video: seekVideoInfo.reusedPhase2Video,
      },
      memory: {
        baseline: memBaseline,
        peak: memPeak,
      },
      privacy: {
        totalRequests: netRequests.length,
        nonGetCount,
        externalRequestCount,
      },
      aggregates: {
        phase5Core: summarizeRuns(phase5Runs),
        reusedPriorPhases: summarizeRuns([reusedSlidesRun, reusedCombinedRun]),
        devAndHoldoutCombined: summarizeRuns(priorDevAndHoldoutRuns),
      },
      realVideoNavigation: realVideoNavAudit,
      runs: {
        phase5Runs,
        reusedRuns: [reusedSlidesRun, reusedCombinedRun],
        priorDevAndHoldoutRuns,
        edgeRuns,
      },
    };

    const outPath = path.join(RESULTS_DIR, 'phase5-multimodal-audit.json');
    await fs.writeFile(outPath, JSON.stringify(report, null, 2), 'utf8');
    console.log(`Phase 5 Multimodal Notes benchmark complete. Results written to ${outPath}`);
  } finally {
    if (context) await context.close().catch(() => {});
    await server.close().catch(() => {});
    await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
