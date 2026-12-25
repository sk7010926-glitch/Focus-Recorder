/**
 * Phase 5 Multimodal Alignment, Conflict, Cut-Seam, and Unseen Holdout Fixtures.
 */
export const PHASE5_SCENARIOS = [
  {
    id: 'p5_delayed_and_overlapping_alignment',
    domain: 'lecture',
    title: 'Delayed Speech, Overlapping Content & Missing Modality Alignment',
    durationSec: 240,
    transcriptChunks: [
      // Delayed speech (18s after slide ends? No: slide 10-32s, speech 36-54s -> delayed_speech +26s offset from OCR start, 4s after OCR end)
      { timestamp: [36, 54], text: 'Notice on the consensus diagram that majority quorum requires half of nodes plus one.' },
      // Overlapping explanation with slide 2
      { timestamp: [85, 115], text: 'Next, heartbeat interval stays 50 milliseconds so followers never trigger spurious elections.' },
      // Spoken-only remark (missing visual)
      { timestamp: [140, 165], text: 'Remember project demos move to Friday morning in Studio B.' },
      // Delayed visual (speaker introduces cache invalidation at 185-202, visual slide follows at 208-235)
      { timestamp: [185, 202], text: 'Eviction rules flush stale cache keys after 600 seconds of inactivity.' },
    ],
    ocrSegments: [
      { timestamp: [10, 32], rawText: 'Majority Quorum Diagram\nQuorum requires floor(N/2) + 1 nodes' },
      { timestamp: [80, 120], rawText: 'Leader Heartbeat Timing\nHeartbeat interval = 50 ms' },
      // Visual-only code snippet (missing speech)
      { timestamp: [168, 182], rawText: 'export function stopHeartbeat(id) { clearInterval(id); }' },
      // Delayed visual appearing after speech
      { timestamp: [208, 235], rawText: 'Cache Eviction Policy\nFlush stale cache keys after TTL = 600 s' },
    ],
    expectedAlignments: [
      { transcriptId: 'T#0', ocrId: 'O#0' },
      { transcriptId: 'T#1', ocrId: 'O#1' },
      { transcriptId: 'T#3', ocrId: 'O#3' },
    ],
    expectedConflicts: [],
    goldenFacts: [
      { id: 'p5a_quorum', modality: 'both', patterns: ['quorum', 'half'] },
      { id: 'p5a_hb', modality: 'both', patterns: ['50'] },
      { id: 'p5a_demo', modality: 'transcript', patterns: ['studio b', 'friday'] },
      { id: 'p5a_code', modality: 'ocr', patterns: ['stopheartbeat', 'clearinterval'] },
      { id: 'p5a_ttl', modality: 'both', patterns: ['600'] },
    ],
  },
  {
    id: 'p5_modality_conflicts_and_ocr_errors',
    domain: 'coding_tutorial',
    title: 'Modality Numeric Conflicts & Corrupted OCR Preservation',
    durationSec: 180,
    transcriptChunks: [
      { timestamp: [10, 35], text: 'Our worker pool timeout ceiling is 30 seconds before aborting stalled jobs.' },
      { timestamp: [70, 95], text: 'Target p99 decode latency budget equals 40 milliseconds per frame.' },
      { timestamp: [120, 150], text: 'Clamp guard returns null whenever timestamp is below zero seconds.' },
    ],
    ocrSegments: [
      // Conflict 1: 30 s speech vs 45 s (45000 ms) code OCR
      { timestamp: [8, 40], rawText: 'export const WORKER_POLICY = { timeoutMs: 45000, label: "worker pool timeout" }; // 45 s abort ceiling' },
      // Conflict 2: 40 ms speech vs 15 ms slide OCR
      { timestamp: [65, 100], rawText: 'Decode SLA Budget\nTarget p99 decode latency = 15 ms' },
      // OCR corruption © for 0
      { timestamp: [118, 160], rawText: 'export function clampTs(s) { if (s < ©) return null; return s; }' },
    ],
    expectedConflicts: [
      { kind: 'numeric_value_mismatch', spokenContains: '30', visualContains: '45' },
      { kind: 'numeric_value_mismatch', spokenContains: '40', visualContains: '15' },
      { kind: 'ocr_corruption_vs_speech', visualContains: '©' },
    ],
    goldenFacts: [
      { id: 'p5c_timeout', modality: 'both', patterns: ['worker', 'timeout'] },
      { id: 'p5c_p99', modality: 'both', patterns: ['p99', ['15', '40']] },
      { id: 'p5c_clamp', modality: 'both', patterns: ['clampts', 'return null'] },
    ],
  },
  {
    id: 'p5_unseen_holdout_observability_cuts',
    domain: 'research',
    title: 'Unseen Holdout: OpenTelemetry Tail Sampling & Cut-Seam Editing',
    durationSec: 260,
    clips: [
      { id: 'clip1', startTime: 5, endTime: 75 },
      { id: 'clip2', startTime: 75, endTime: 130 },   // contiguous split at 75s
      { id: 'clip3', startTime: 165, endTime: 250 },  // deleted gap 130..165
    ],
    transcriptChunks: [
      { timestamp: [12, 42], text: 'Tail sampling buffers complete trace trees inside ring memory before committing retention decisions.' },
      // Crosses contiguous split at 75s
      { timestamp: [65, 92], text: 'Latency anomaly filter keeps any request trace exceeding 500 ms across gateway spans.' },
      // Delayed speech after third visual slide [168..198], spoken [204..225]
      { timestamp: [204, 225], text: 'Crucially OpenTelemetry collector memory stabilizes at 780 MB with 12 percent sampling retention.' },
      // Inside deleted gap [135..158] -> expected status 'trimmed'
      { timestamp: [135, 158], text: 'Off-topic audio check while adjusting microphone gain during deleted break.' },
    ],
    ocrSegments: [
      { timestamp: [10, 45], rawText: 'Tail Sampling Architecture\nBuffers complete trace trees in ring memory' },
      // Conflict on same topic in second slide: speech 500 ms vs updated dashboard OCR 350 ms
      { timestamp: [62, 105], rawText: 'Anomaly Policy Rule\nRetain gateway trace latency > 350 ms' },
      { timestamp: [168, 198], rawText: 'Collector Benchmark\nOpenTelemetry collector stabilizes RAM = 780 MB | Retention = 12%' },
      // Crosses deleted seam [120..180] -> expected 'split_gap' across clip2 [75..130] & clip3 [165..250]
      { timestamp: [120, 180], rawText: 'export function shouldSampleTrace(durMs) { return durMs > 350; }' },
    ],
    expectedAlignments: [
      { transcriptId: 'T#0', ocrId: 'O#0' },
      { transcriptId: 'T#1', ocrId: 'O#1' },
      { transcriptId: 'T#2', ocrId: 'O#2' },
    ],
    expectedConflicts: [
      { kind: 'numeric_value_mismatch', spokenContains: '500', visualContains: '350' },
    ],
    expectedTopicStarts: [10, 62, 168],
    expectedCodeSnippets: ['export function shouldSampleTrace(durMs) { return durMs > 350; }'],
    goldenFacts: [
      { id: 'ho5_tail', modality: 'both', patterns: ['tail sampling', 'ring memory'] },
      { id: 'ho5_anom', modality: 'both', patterns: ['anomaly', ['500', '350']] },
      { id: 'ho5_collector', modality: 'both', patterns: ['780', '12'] },
      { id: 'ho5_code', modality: 'ocr', patterns: ['shouldsampletrace', '350'] },
    ],
  },
];
