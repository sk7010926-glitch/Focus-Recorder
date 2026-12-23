/**
 * Unseen Holdout Benchmark Fixtures + Edge-Case Scenarios for Phase 4 Automatic Notes.
 * Authored cleanly without tuning notes-engine.mjs heuristics on these holdout strings.
 */
export const HOLDOUT_SCENARIOS = [
  {
    id: 'holdout_lecture_storage_engines',
    domain: 'lecture',
    title: 'Database Storage Engines: B+Tree vs LSM-Tree Lecture',
    durationSec: 900,
    expectedTopicStarts: [0, 340, 650],
    expectedCodeSnippets: ['compactionLevel(k) = T^k * L0_size;'],
    transcriptChunks: [
      { timestamp: [0, 55], text: 'Hello class, grab a seat and let us silence phones before starting lecture nine on database storage engines.' },
      { timestamp: [55, 165], text: 'First, a B+Tree is defined as a self-balancing search tree whose internal nodes store separator keys and leaf pages hold ordered record pointers.' },
      { timestamp: [165, 290], text: 'For example, a 4 KB leaf page with fanout 500 locates any row among 125 million keys in just three page reads.' },
      { timestamp: [340, 440], text: 'Now let us examine log-structured merge trees. An LSM-Tree buffers mutations inside an in-memory memtable before flushing immutable sorted string tables sequentially.' },
      { timestamp: [440, 560], text: 'Because sequential writes avoid random four-kilobyte disk seeks, write throughput climbs dramatically under heavy ingestion workloads.' },
      { timestamp: [650, 780], text: 'Moving on to compaction tradeoffs: tiered compaction minimizes write amplification whereas leveled compaction keeps space amplification near 1.1x.' },
      { timestamp: [780, 900], text: 'For instance, bloom filters cut unnecessary SSTable lookups by 95 percent for missing point queries. Have a great weekend.' },
    ],
    ocrSegments: [
      { timestamp: [50, 300], rawText: 'B+Tree Index Architecture\nFanout M = 500 | Page Size = 4 KB | Depth(125M) = 3 lookups' },
      { timestamp: [335, 600], rawText: 'LSM-Tree Write Path\nMemTable -> WAL -> Immutable SSTables\ncompactionLevel(k) = T^k * L0_size;' },
      { timestamp: [645, 860], rawText: 'Compaction Metrics\nLeveled Space Amp = 1.1x | Bloom Filter False Positive = 1% | Miss Reduction = 95%' },
    ],
    goldenFacts: [
      { id: 'hl_btree_def', modality: 'transcript', patterns: ['b+tree', ['separator', 'self-balancing']] },
      { id: 'hl_btree_ex', modality: 'both', patterns: [['4 kb', '4kb'], '500', ['125', 'three']] },
      { id: 'hl_lsm_path', modality: 'both', patterns: ['lsm-tree', 'memtable', ['sstable', 'sorted string']] },
      { id: 'hl_compaction', modality: 'both', patterns: ['tiered', 'leveled', '1.1x'] },
      { id: 'hl_bloom', modality: 'both', patterns: ['bloom', '95'] },
    ],
  },
  {
    id: 'holdout_meeting_incident_postmortem',
    domain: 'meeting',
    title: 'Checkout Latency Incident Postmortem Review',
    durationSec: 720,
    expectedTopicStarts: [0, 280, 500],
    expectedCodeSnippets: [],
    transcriptChunks: [
      { timestamp: [0, 50], text: 'Good morning folks, thank you for joining the Friday postmortem call early.' },
      { timestamp: [50, 180], text: 'Root cause summary: a missing composite index on orders_ledger caused PostgreSQL sequential scans totaling 42 seconds per checkout.' },
      { timestamp: [180, 260], text: 'Traffic spiked 3.4x during the holiday flash sale, exhausting all 80 connection pool slots across three API pods.' },
      { timestamp: [280, 390], text: 'Immediate mitigation: Priya applied statement_timeout equal to 2500 ms and rolled back batch webhook retries at 09:42 UTC.' },
      { timestamp: [390, 480], text: 'Daniel confirmed database CPU fell from 98 percent back to 24 percent within four minutes after index creation completed.' },
      { timestamp: [500, 630], text: 'Action items: Noah owns adding automated EXPLAIN regression checks in CI by November 4 under ticket OPS-412.' },
      { timestamp: [630, 720], text: 'Priya will configure PgBouncer transaction pooling before Tuesday, and the team closes SEV-18 once load tests pass.' },
    ],
    ocrSegments: [
      { timestamp: [45, 250], rawText: 'Incident SEV-18 Root Cause\nTable: orders_ledger (42s seq scan) | Peak Load: 3.4x | Pool Slots: 80' },
      { timestamp: [275, 490], rawText: 'Mitigation Timeline\n09:42 UTC statement_timeout = 2500 ms (Priya) | CPU 98% -> 24% (Daniel)' },
      { timestamp: [495, 700], rawText: 'Follow-Up Actions\nOPS-412 | Noah | CI EXPLAIN check due Nov 4 | Priya -> PgBouncer' },
    ],
    goldenFacts: [
      { id: 'hm_root_cause', modality: 'both', patterns: ['orders_ledger', '42'] },
      { id: 'hm_pool', modality: 'both', patterns: ['3.4x', '80'] },
      { id: 'hm_mitigation', modality: 'both', patterns: ['priya', '2500'] },
      { id: 'hm_recovery', modality: 'both', patterns: ['daniel', '98', '24'] },
      { id: 'hm_action_noah', modality: 'both', patterns: ['noah', 'ops-412'] },
    ],
  },
  {
    id: 'holdout_coding_retry_backoff',
    domain: 'coding_tutorial',
    title: 'Coding Tutorial: Exponential Backoff with Full Jitter',
    durationSec: 840,
    expectedTopicStarts: [0, 320, 610],
    expectedCodeSnippets: [
      'export async function fetchWithRetry(url, maxAttempts = 5) {',
      'const delayMs = Math.random() * Math.min(capMs, baseMs * (2 ** attempt));',
    ],
    transcriptChunks: [
      { timestamp: [0, 55], text: 'Hey everyone, let us inspect how to prevent thundering herd retries inside browser fetch clients.' },
      { timestamp: [55, 190], text: 'First, exponential backoff requires multiplying base delay by two raised to the attempt number up to a hard ceiling.' },
      { timestamp: [190, 300], text: 'Without random jitter, for example 1000 disconnected clients all retry at exact two-second marks and crash recovery servers.' },
      { timestamp: [320, 460], text: 'Second, look at fetchWithRetry using maxAttempts equal to 5, baseMs 200, and capMs 8000 milliseconds.' },
      { timestamp: [460, 590], text: 'Full jitter picks a uniform random delay between zero and the capped exponential window to spread retry load smoothly.' },
      { timestamp: [610, 740], text: 'Finally never retry HTTP 400 or 401 client errors; only retry 429 rate limits and 503 transient gateway timeouts.' },
      { timestamp: [740, 840], text: 'Run node retry.test.mjs to confirm jitter bounds stay strictly inside zero through 8000 milliseconds.' },
    ],
    ocrSegments: [
      { timestamp: [50, 300], rawText: 'Retry Backoff Formula\ndelay = rand(0, min(capMs, baseMs * 2^attempt))' },
      { timestamp: [325, 600], rawText: 'export async function fetchWithRetry(url, maxAttempts = 5) {\n  const capMs = 8000; const baseMs = 200;\n  const delayMs = Math.random() * Math.min(capMs, baseMs * (2 ** attempt));\n  return delayMs;\n}' },
      { timestamp: [615, 820], rawText: 'Retry Policy\nSkip: HTTP 400, 401 | Retry: 429, 503 | Test: node retry.test.mjs' },
    ],
    goldenFacts: [
      { id: 'hc_thundering', modality: 'transcript', patterns: ['1000', 'jitter'] },
      { id: 'hc_fn', modality: 'both', patterns: ['fetchwithretry', 'maxattempts', '5'] },
      { id: 'hc_caps', modality: 'both', patterns: ['200', '8000'] },
      { id: 'hc_formula', modality: 'both', patterns: ['math.random', 'attempt'] },
      { id: 'hc_status', modality: 'both', patterns: ['429', '503'] },
    ],
  },
  {
    id: 'holdout_research_quantization',
    domain: 'research',
    title: 'Quantization Perplexity & Throughput Benchmark Study',
    durationSec: 1080,
    expectedTopicStarts: [0, 380, 740],
    expectedCodeSnippets: [],
    transcriptChunks: [
      { timestamp: [0, 75], text: 'Today we present our empirical comparison of FP16, INT8, and INT4 weight quantization inside desktop WebAssembly runtimes.' },
      { timestamp: [75, 240], text: 'On WikiText-2, FP16 baseline reached 11.42 perplexity using 1.94 GB of active memory and 14.2 tokens per second.' },
      { timestamp: [240, 360], text: 'INT8 dynamic quantization retained 11.51 perplexity while shrinking footprint to 980 MB and boosting decode speed to 27.6 tokens per second.' },
      { timestamp: [380, 560], text: 'Now let us review INT4 block-wise quantization. Group size 128 achieved 12.18 perplexity at 540 MB memory and 34.1 tokens per second.' },
      { timestamp: [560, 720], text: 'However, pushing block group size too coarse or dropping below 4 bits caused syntax degradation on JSON schema benchmarks.' },
      { timestamp: [740, 920], text: 'For example, INT4 failed 18 percent of strict JSON brackets whereas INT8 preserved 99.2 percent structural validity.' },
      { timestamp: [920, 1080], text: 'Key limitation: CPU SIMD throughput saturated above four threads on integrated laptops due to DRAM memory bandwidth bottlenecks.' },
    ],
    ocrSegments: [
      { timestamp: [70, 365], rawText: 'FP16 vs INT8 Results (WikiText-2)\nFP16: PPL=11.42 | RAM=1.94 GB | Speed=14.2 tok/s\nINT8: PPL=11.51 | RAM=980 MB | Speed=27.6 tok/s' },
      { timestamp: [385, 725], rawText: 'INT4 Group=128 Evaluation\nINT4: PPL=12.18 | RAM=540 MB | Speed=34.1 tok/s | JSON Validity=82% (INT8=99.2%)' },
      { timestamp: [745, 1060], rawText: 'Hardware Bottleneck\nSIMD scaling saturates > 4 WASM threads (DRAM bandwidth limit)' },
    ],
    goldenFacts: [
      { id: 'hr_fp16', modality: 'both', patterns: ['11.42', '1.94'] },
      { id: 'hr_int8', modality: 'both', patterns: ['11.51', '980', '27.6'] },
      { id: 'hr_int4', modality: 'both', patterns: ['12.18', '540', '34.1'] },
      { id: 'hr_json', modality: 'both', patterns: ['18', '99.2'] },
      { id: 'hr_dram', modality: 'both', patterns: [['4', 'four'], ['dram', 'bandwidth']] },
    ],
  },
];

export function buildLongRecordingScenario(durationSec = 2700) {
  const topicTitles = [
    'Introduction to Local Video Pipelines',
    'Audio Resampling & VAD Segmentation',
    'Frame Hashing & Duplicate Detection',
    'Worker Backpressure & Heap Bounds',
    'COOP/COEP Isolation & Caching',
    'Release Verification & Error Budgets',
  ];
  const transcriptChunks = [];
  const ocrSegments = [];
  const expectedTopicStarts = [];
  const topicLen = durationSec / topicTitles.length;

  for (let tIdx = 0; tIdx < topicTitles.length; tIdx += 1) {
    const t0 = Math.round(tIdx * topicLen);
    expectedTopicStarts.push(t0);
    const title = topicTitles[tIdx];
    ocrSegments.push({
      timestamp: [t0 + 5, t0 + topicLen - 20],
      rawText: `${title}\nSection ${tIdx + 1} Target Budget <= ${(tIdx + 1) * 120} MB | Max Latency <= ${250 + tIdx * 50} ms`,
    });

    // 28 transcript utterances per topic (~174 total multimodal units across 45 min)
    const perStep = topicLen / 28;
    for (let s = 0; s < 28; s += 1) {
      const start = Number((t0 + s * perStep).toFixed(2));
      const end = Number((start + perStep - 0.5).toFixed(2));
      let text;
      if (s === 0) {
        text = `Now let us examine ${title.toLowerCase()} in detail across our local worker runtime.`;
      } else if (s === 4) {
        text = `Specifically section ${tIdx + 1} requires bounded memory below ${(tIdx + 1) * 120} MB and zero network uploads.`;
      } else if (s === 10) {
        text = `For example benchmark run ${tIdx + 1} completed in ${250 + tIdx * 50} milliseconds without dropped frames.`;
      } else {
        // Periodic distinct phrasing to test scaling & deduplication over 180 units
        text = `Step ${s + 1} verifies stable telemetry check ${tIdx + 1}-${s + 1} across recording chunk ${tIdx * 28 + s}.`;
      }
      transcriptChunks.push({ timestamp: [start, end], text });
    }
  }

  return {
    id: 'edge_long_45min_recording',
    domain: 'lecture',
    durationSec,
    expectedTopicStarts,
    transcriptChunks,
    ocrSegments,
    goldenFacts: topicTitles.map((title, idx) => ({
      id: `long_topic_${idx + 1}`,
      modality: 'both',
      patterns: [title.split(' ')[0].toLowerCase(), String((idx + 1) * 120)],
    })),
  };
}

export const EDGE_CASE_SCENARIOS = [
  buildLongRecordingScenario(2700),
  {
    id: 'edge_incomplete_transcript',
    domain: 'meeting',
    durationSec: 90,
    transcriptChunks: [
      { timestamp: [0, 14], text: 'Decision one means' },
      { timestamp: [14.5, 32], text: 'deploying local caching with zero cloud dependency by Friday.' },
      { timestamp: [33, 55], text: 'Also Arun updated timeout guard to 4000 ms for slow laptops because' },
    ],
    ocrSegments: [
      { timestamp: [10, 45], rawText: 'Cache Rollout Checklist\nDeadline: Friday | Max Timeout: 4000 ms' },
    ],
    goldenFacts: [
      { id: 'inc_cache', modality: 'transcript', patterns: ['deploying local caching', 'friday'] },
      { id: 'inc_timeout', modality: 'both', patterns: ['4000'] },
    ],
  },
  {
    id: 'edge_noisy_ocr',
    domain: 'coding_tutorial',
    durationSec: 40,
    transcriptChunks: [
      { timestamp: [0, 20], text: 'Look carefully at the clamp guard returning null when elapsed seconds is below zero.' },
    ],
    ocrSegments: [
      { timestamp: [2, 10], rawText: '« ¢ •' },
      { timestamp: [5, 38], rawText: 'export function clampTime(s) {\n  if (s < ©) return null;\n  return Math.max(0, s);\nI' },
    ],
    goldenFacts: [
      { id: 'nocr_fn', modality: 'ocr', patterns: ['clamptime', 'return null'] },
      { id: 'nocr_guard', modality: 'transcript', patterns: ['clamp guard', 'zero'] },
    ],
  },
  {
    id: 'edge_repeated_content',
    domain: 'lecture',
    durationSec: 120,
    transcriptChunks: [
      { timestamp: [0, 20], text: 'Key principle: local WASM workers must invoke terminate() on idle cleanup to prevent heap growth.' },
      { timestamp: [20, 40], text: 'Key principle: local WASM workers must invoke terminate() on idle cleanup to prevent heap growth.' },
      { timestamp: [40, 60], text: 'Key principle: local WASM workers must invoke terminate() on idle cleanup to prevent heap growth.' },
      { timestamp: [60, 80], text: 'For example terminating an OCR worker reclaims 312 MB of process memory immediately.' },
      { timestamp: [80, 100], text: 'For example terminating an OCR worker reclaims 312 MB of process memory immediately.' },
    ],
    ocrSegments: [
      { timestamp: [0, 45], rawText: 'Idle Cleanup Rule\nWorkers invoke terminate() -> reclaim 312 MB' },
      { timestamp: [46, 95], rawText: 'Idle Cleanup Rule\nWorkers invoke terminate() -> reclaim 312 MB' },
    ],
    goldenFacts: [
      { id: 'rep_term', modality: 'both', patterns: ['terminate()', '312'] },
    ],
  },
  {
    id: 'edge_empty_input',
    domain: 'auto',
    durationSec: 0,
    transcriptChunks: [{ timestamp: [0, 5], text: '   ' }],
    ocrSegments: [{ timestamp: [0, 5], rawText: ' \n ' }],
    goldenFacts: [],
  },
];
