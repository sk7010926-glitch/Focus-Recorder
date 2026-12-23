import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { startPocServer } from '../ocr/server.mjs';
import { DOMAIN_SCENARIOS } from '../summarization/fixtures.mjs';
import { HOLDOUT_SCENARIOS, EDGE_CASE_SCENARIOS } from './holdout-fixtures.mjs';

const execFileAsync = promisify(execFile);
const require = createRequire(path.resolve(process.cwd(), 'package.json'));
const { chromium } = require('playwright');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const POC_ROOT = path.resolve(__dirname, '..');
const RESULTS_DIR = path.join(__dirname, 'results');
const PROFILE_TAG = 'focusrecorder-phase4-notes-profile';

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

const DEV_EVAL_ANNOTATIONS = {
  lecture_distributed_consensus: {
    expectedTopicStarts: [0, 160, 410],
    expectedCodeSnippets: [],
  },
  meeting_q3_release_sync: {
    expectedTopicStarts: [0, 110, 325],
    expectedCodeSnippets: [],
  },
  coding_tutorial_worker_queue: {
    expectedTopicStarts: [0, 210, 325, 515],
    expectedCodeSnippets: [
      'export class BoundedTaskQueue { constructor({ maxQueueSize = 32, policy = "drop-oldest" }) {} }',
      'try { await workerPool.run(frame, { signal: abortController.signal }); } finally { frame.close(); } // onAbort: worker.terminate()',
    ],
  },
  research_browser_asr_ocr: {
    expectedTopicStarts: [0, 160, 445],
    expectedCodeSnippets: [],
  },
};

async function loadReusedArtifacts() {
  const phase1a = JSON.parse(await fs.readFile(path.join(POC_ROOT, 'transcription', 'results', 'english-phase1a-audit.json'), 'utf8'));
  const phase2 = JSON.parse(await fs.readFile(path.join(POC_ROOT, 'ocr', 'results', 'phase2-ocr-audit.json'), 'utf8'));
  const phase3 = JSON.parse(await fs.readFile(path.join(POC_ROOT, 'summarization', 'results', 'phase3-summarization-audit.json'), 'utf8'));

  const whisperRun = phase1a?.englishCandidateRuns?.runs?.[0];
  const whisperChunks = whisperRun?.rawResult?.chunks ?? [];
  const slideSegments = phase2?.benchmarks?.slides1080p?.segments ?? [];
  const docSegments = phase2?.benchmarks?.document1080p?.segments ?? [];
  const darkCodeSegments = phase2?.benchmarks?.codeEditors?.find((c) => c.name === 'code_dark_1080p_preprocessed')?.segments ?? [];

  const reusedSlides = {
    id: 'reused_phase2_slides_1080p',
    domain: 'lecture',
    durationSec: phase2?.benchmarks?.slides1080p?.durationSec ?? 44,
    transcriptChunks: [],
    ocrSegments: slideSegments,
    clips: [{ startTime: 3, endTime: 18 }, { startTime: 25, endTime: 40 }],
    expectedTopicStarts: [0, 22],
    expectedCodeSnippets: [],
    goldenFacts: [
      { id: 'r_coop', modality: 'ocr', patterns: ['local browser', 'coop'] },
      { id: 'r_idb', modality: 'ocr', patterns: ['indexeddb', 'zero network bytes'] },
      { id: 'r_seek', modality: 'ocr', patterns: [['luminance', 'deduplication'], 'timelines'] },
      { id: 'r_gates', modality: 'ocr', patterns: ['dark editor', 'upscaling'] },
    ],
  };

  const reusedCombined = {
    id: 'reused_phase1a_whisper_plus_phase2_ocr',
    domain: 'research',
    durationSec: Math.max(whisperRun?.durationSeconds ?? 37.76, 37.76),
    transcriptChunks: whisperChunks,
    ocrSegments: [
      ...darkCodeSegments.map((s) => ({ ...s, start: 10, end: 25, timestamp: [10, 25] })),
      ...docSegments.map((s) => ({ ...s, start: 26, end: 37, timestamp: [26, 37] })),
    ],
    clips: [{ startTime: 2, endTime: 18 }, { startTime: 22, endTime: 36 }],
    expectedTopicStarts: [0, 26],
    expectedCodeSnippets: darkCodeSegments.map((s) => s.rawText),
    goldenFacts: [
      { id: 'm_speech_concorde', modality: 'transcript', patterns: ['concorde', 'tents'] },
      { id: 'm_ocr_code', modality: 'ocr', patterns: ['mapeditedtimestamp', 'activeclips'] },
      { id: 'm_ocr_doc', modality: 'ocr', patterns: ['offline video indexing', 'charcoal'] },
    ],
  };

  return {
    phase3ExtractiveMeanCoverage: phase3?.comparisonSummary?.extractiveMmr?.avgKeyFactCoverage ?? null,
    scenarios: [reusedSlides, reusedCombined],
  };
}

function meanMetric(items, sel) {
  const vals = items.map(sel).filter((x) => typeof x === 'number' && Number.isFinite(x));
  return vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
}

function summarizeGroup(runs) {
  return {
    count: runs.length,
    avgElapsedMs: meanMetric(runs, (r) => r.elapsedMs),
    avgTopicCount: meanMetric(runs, (r) => r.quality?.topicCount),
    avgTotalItems: meanMetric(runs, (r) => r.quality?.totalItems),
    avgEntityHallucinationRate: meanMetric(runs, (r) => r.quality?.entityHallucinationRate),
    avgLexicalGroundingRate: meanMetric(runs, (r) => r.quality?.lexicalGroundingRate),
    avgTimestampValidRate: meanMetric(runs, (r) => r.quality?.timestampValidRate),
    avgEvidenceLinkRate: meanMetric(runs, (r) => r.quality?.evidenceLinkRate),
    avgCitationSupportRate: meanMetric(runs, (r) => r.quality?.citationSupportRate),
    avgRedundancyRate: meanMetric(runs, (r) => r.quality?.redundancyRate),
    avgCodeTokenPreservation: meanMetric(runs, (r) => r.quality?.codeTokenPreservation),
    avgTopicBoundaryRecall: meanMetric(runs, (r) => r.quality?.topicBoundaryRecall),
    avgFactCoverage: meanMetric(runs, (r) => r.quality?.factCoverage),
    avgSummaryFactCoverage: meanMetric(runs, (r) => r.quality?.summaryFactCoverage),
    avgFactCoverageGainOverSummary: meanMetric(runs, (r) => r.quality?.factCoverageGainOverSummary),
  };
}

async function main() {
  await fs.mkdir(RESULTS_DIR, { recursive: true });
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), `${PROFILE_TAG}-`));
  const reused = await loadReusedArtifacts();

  const server = await startPocServer({ port: 0 });
  const appUrl = `${server.baseUrl}/notes/index.html`;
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

    async function evalScenario(sc, extraSpec = {}) {
      const res = await page.evaluate(({ scenario, spec }) => {
        const out = window.__focusNotes.runAutomaticNotes(scenario, {
          domain: scenario.domain ?? 'auto',
          clips: scenario.clips ?? null,
          evalSpec: {
            goldenFacts: scenario.goldenFacts ?? [],
            expectedTopicStarts: spec.expectedTopicStarts ?? scenario.expectedTopicStarts ?? [],
            expectedCodeSnippets: spec.expectedCodeSnippets ?? scenario.expectedCodeSnippets ?? [],
          },
        });
        return {
          status: out.notes.status,
          domain: out.notes.domain,
          elapsedMs: out.notes.elapsedMs,
          warnings: out.notes.warnings,
          collapsedDuplicates: out.notes.collapsedDuplicates,
          topicCount: out.notes.topics.length,
          topicHeadings: out.notes.topics.map((t) => ({ heading: t.heading, start: t.start, end: t.end })),
          editedMappedCount: out.notes.editedTimeline ? out.notes.editedTimeline.length : null,
          editedActiveCount: out.notes.editedTimeline ? out.notes.editedTimeline.filter((x) => x.status !== 'trimmed').length : null,
          quality: out.quality,
          markdownPreview: out.notes.markdownNotes.slice(0, 700),
          jsHeapUsedMB: out.jsHeapUsedBytes ? Number((out.jsHeapUsedBytes / 1048576).toFixed(2)) : null,
        };
      }, { scenario: sc, spec: extraSpec });
      return { id: sc.id, domain: sc.domain, ...res };
    }

    const devRuns = [];
    for (const sc of DOMAIN_SCENARIOS) {
      devRuns.push(await evalScenario(sc, DEV_EVAL_ANNOTATIONS[sc.id] ?? {}));
    }

    const holdoutRuns = [];
    for (const hc of HOLDOUT_SCENARIOS) {
      holdoutRuns.push(await evalScenario(hc));
    }

    const reusedRuns = [];
    for (const rs of reused.scenarios) {
      reusedRuns.push(await evalScenario(rs));
    }

    const edgeRuns = [];
    for (const ec of EDGE_CASE_SCENARIOS) {
      edgeRuns.push(await evalScenario(ec));
    }

    const memPeak = await sampleWindowsChromeMemory(PROFILE_TAG);
    const nonGetCount = netRequests.filter((r) => r.method !== 'GET').length;
    const externalCount = netRequests.filter((r) => !r.isLocal).length;

    await context.close();
    context = null;

    const report = {
      generatedAt: new Date().toISOString(),
      environment: {
        node: process.version,
        platform: process.platform,
        crossOriginIsolated,
      },
      memory: {
        baseline: memBaseline,
        peakAfterAllSuites: memPeak,
      },
      privacy: {
        totalRequests: netRequests.length,
        nonGetCount,
        externalRequestCount: externalCount,
      },
      aggregates: {
        dev: summarizeGroup(devRuns),
        holdout: summarizeGroup(holdoutRuns),
        reusedPhase1aAnd2: summarizeGroup(reusedRuns),
        combinedDevAndHoldout: summarizeGroup([...devRuns, ...holdoutRuns]),
      },
      runs: {
        devRuns,
        holdoutRuns,
        reusedRuns,
        edgeRuns,
      },
    };

    const outPath = path.join(RESULTS_DIR, 'phase4-notes-audit.json');
    await fs.writeFile(outPath, JSON.stringify(report, null, 2), 'utf8');
    console.log(`Phase 4 Automatic Notes benchmark complete. Results written to ${outPath}`);
  } finally {
    if (context) await context.close().catch(() => {});
    await server.close().catch(() => {});
    await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
