/**
 * Representative multimodal domain benchmark scenarios (Lecture, Meeting, Coding Tutorial, Research)
 * combining realistic spoken narration/banter/filler + high-signal technical segments with distinct on-screen OCR facts.
 */
export const DOMAIN_SCENARIOS = [
  {
    id: 'lecture_distributed_consensus',
    domain: 'lecture',
    title: 'Distributed Consensus & Quorum Replication Lecture',
    durationSec: 720,
    transcriptChunks: [
      {
        timestamp: [0, 48],
        text: 'Good morning everyone and welcome back to lecture six on fault-tolerant distributed storage. Please remember to submit homework two on the course portal by midnight tonight before we dive into today s slides.',
      },
      {
        timestamp: [48, 105],
        text: 'Also as a quick housekeeping reminder, teaching assistant office hours move to Room 402 this Thursday afternoon, and the midterm review packet is already uploaded.',
      },
      {
        timestamp: [105, 165],
        text: 'Wait let me check if the projector font is legible in the back row. Yes that looks crisp enough for everyone to read.',
      },
      {
        timestamp: [165, 250],
        text: 'In quorum consensus, a candidate requires strictly more than half of cluster nodes to form a majority quorum before committing log entries.',
      },
      {
        timestamp: [250, 340],
        text: 'Students often ask whether an even cluster size helps, so think carefully about split networks. Adding a fourth server still only lets us lose one machine safely.',
      },
      {
        timestamp: [340, 415],
        text: 'Therefore a five-node cluster tolerates two node failures while maintaining both safety and availability during asymmetric partitions.',
      },
      {
        timestamp: [415, 520],
        text: 'Notice the election timeout tradeoff: setting randomized timeouts too narrow triggers split votes under WAN jitter, whereas huge timeouts delay failover.',
      },
      {
        timestamp: [520, 620],
        text: 'As long as leaders renew heartbeats every 50 milliseconds, followers keep appending ordered entries monotonically without starting a new term.',
      },
      {
        timestamp: [620, 720],
        text: 'In summary, quorum intersection guarantees every committed write survives across subsequent leader terms even when followers lag behind. Thank you and see you next Tuesday.',
      },
    ],
    ocrSegments: [
      {
        timestamp: [160, 360],
        rawText: 'Quorum Q = floor(N / 2) + 1 | 3-node tolerates F=1 | 5-node tolerates F=2',
      },
      {
        timestamp: [410, 560],
        rawText: 'T_election = 150-300 ms randomized | Heartbeat = 50 ms | Target commit p99 < 15 ms',
      },
    ],
    goldenFacts: [
      { id: 'lec_quorum_rule', label: 'Majority quorum formula N/2 + 1', modality: 'both', patterns: ['quorum', ['n / 2', 'n/2', 'half']] },
      { id: 'lec_5node_tol', label: '5-node tolerates 2 failures (F=2)', modality: 'both', patterns: [['5-node', 'five-node'], ['2', 'two']] },
      { id: 'lec_election_ms', label: 'Election timeout 150-300 ms', modality: 'ocr', patterns: [['150-300', '150'], '300'] },
      { id: 'lec_heartbeat', label: 'Heartbeat every 50 ms', modality: 'both', patterns: ['50'] },
      { id: 'lec_p99', label: 'Target commit p99 < 15 ms', modality: 'ocr', patterns: ['p99', '15'] },
      { id: 'lec_safety', label: 'Quorum intersection preserves committed writes', modality: 'transcript', patterns: ['quorum', 'committed'] },
    ],
  },
  {
    id: 'meeting_q3_release_sync',
    domain: 'meeting',
    title: 'Engineering Sprint & Q3 Release Sync',
    durationSec: 480,
    transcriptChunks: [
      {
        timestamp: [0, 55],
        text: 'Hey everyone, thanks for hopping on the Tuesday call a minute early while we wait for screen sharing to connect. Hope everyone had a relaxing weekend.',
      },
      {
        timestamp: [55, 115],
        text: 'Can everyone see the release tracker board clearly? Let me zoom the browser tab once more so it is easier to read.',
      },
      {
        timestamp: [115, 185],
        text: 'First decision: Maya agreed to ship the COOP and COEP preview header patch by Thursday at 14:00 UTC so WASM threads stay enabled.',
      },
      {
        timestamp: [185, 255],
        text: 'Arun reported a key blocker: background OCR decoding spikes renderer memory when 4K tabs stay open alongside WebCodecs export.',
      },
      {
        timestamp: [255, 330],
        text: 'We agreed Arun will add explicit worker.terminate() cleanup after each export and verify peak Chrome memory stays under 1.5 GB.',
      },
      {
        timestamp: [330, 395],
        text: 'Before we wrap up, Elena is waiting on final legal copy for the offline FAQ modal targeting October 18, and release candidate builds trigger on Friday.',
      },
      {
        timestamp: [395, 480],
        text: 'Sounds good team, ping the channel if anything changes after lunch, and enjoy the rest of your Tuesday afternoon.',
      },
    ],
    ocrSegments: [
      {
        timestamp: [110, 270],
        rawText: 'Q3 Blockers: FR-214 (Maya, COOP/COEP headers Thu 14:00 UTC) | FR-219 (Arun, worker.terminate <= 1.5 GB)',
      },
      {
        timestamp: [325, 420],
        rawText: 'Release Schedule: Freeze October 18 | QA Gate maxHeapMB <= 1024 | Non-GET = 0',
      },
    ],
    goldenFacts: [
      { id: 'mtg_maya', label: 'Maya owns COOP/COEP FR-214 due Thursday 14:00 UTC', modality: 'both', patterns: ['maya', 'coop', ['thursday', 'thu']] },
      { id: 'mtg_arun', label: 'Arun adds worker.terminate cleanup FR-219 under 1.5 GB', modality: 'both', patterns: ['arun', ['worker.terminate', 'terminate'], '1.5'] },
      { id: 'mtg_tickets', label: 'Ticket IDs FR-214 and FR-219', modality: 'ocr', patterns: ['fr-214', 'fr-219'] },
      { id: 'mtg_elena', label: 'Elena offline FAQ target October 18 / release candidate Friday', modality: 'transcript', patterns: ['elena', ['october 18', 'friday']] },
      { id: 'mtg_heap_gate', label: 'QA maxHeapMB <= 1024', modality: 'ocr', patterns: ['maxheapmb', '1024'] },
    ],
  },
  {
    id: 'coding_tutorial_worker_queue',
    domain: 'coding_tutorial',
    title: 'Coding Tutorial: Bounded Web Worker Queue & Leak Fix',
    durationSec: 600,
    transcriptChunks: [
      {
        timestamp: [0, 65],
        text: 'Hey developers, welcome back to the channel. Before opening VS Code, make sure your Node version matches the repository README and close extra browser tabs.',
      },
      {
        timestamp: [65, 130],
        text: 'Let me switch over to the dark editor theme and increase font spacing slightly so the code looks sharp on stream.',
      },
      {
        timestamp: [130, 215],
        text: 'First bug: queueing unbounded video frames during rapid scrubbing causes out-of-memory crashes in Chromium.',
      },
      {
        timestamp: [215, 320],
        text: 'Notice how BoundedTaskQueue enforces a cap of 32 pending items and applies a drop-oldest backpressure policy when new frames arrive.',
      },
      {
        timestamp: [320, 425],
        text: 'Second bug: forgetting to close transferred frames leaked GPU textures; calling frame.close() inside a finally block reclaimed 420 MB of VRAM.',
      },
      {
        timestamp: [425, 515],
        text: 'Always wire an AbortController signal so user cancellation calls worker.terminate() immediately rather than waiting for queued promises.',
      },
      {
        timestamp: [515, 600],
        text: 'Finally we run node queue.test.mjs to verify backpressure drops oldest tasks cleanly with zero uncaught rejections. Drop a comment below if you hit any edge cases.',
      },
    ],
    ocrSegments: [
      {
        timestamp: [210, 325],
        rawText: 'export class BoundedTaskQueue { constructor({ maxQueueSize = 32, policy = "drop-oldest" }) {} }',
      },
      {
        timestamp: [325, 520],
        rawText: 'try { await workerPool.run(frame, { signal: abortController.signal }); } finally { frame.close(); } // onAbort: worker.terminate()',
      },
    ],
    goldenFacts: [
      { id: 'code_queue_class', label: 'BoundedTaskQueue caps at 32 items', modality: 'both', patterns: ['boundedtaskqueue', '32'] },
      { id: 'code_backpressure', label: 'drop-oldest backpressure policy', modality: 'both', patterns: ['drop-oldest'] },
      { id: 'code_frame_close', label: 'frame.close() in finally fixes 420 MB leak', modality: 'both', patterns: ['frame.close', '420'] },
      { id: 'code_abort', label: 'AbortController calls worker.terminate()', modality: 'both', patterns: ['abortcontroller', 'worker.terminate'] },
      { id: 'code_test_cmd', label: 'Verify with node queue.test.mjs', modality: 'transcript', patterns: ['queue.test.mjs'] },
    ],
  },
  {
    id: 'research_browser_asr_ocr',
    domain: 'research',
    title: 'Research Briefing: Local Browser ASR and OCR Benchmarks',
    durationSec: 900,
    transcriptChunks: [
      {
        timestamp: [0, 80],
        text: 'Good afternoon everyone, let us walk through our experimental setup and browser isolation methodology before reviewing the benchmark tables.',
      },
      {
        timestamp: [80, 165],
        text: 'All Chrome sessions launched with persistent profiles inside Windows headless automation so we could track cold downloads versus warm disk reuse.',
      },
      {
        timestamp: [165, 300],
        text: 'In Phase 1A, English Whisper Base quantized q8 WASM with 30-second chunking achieved 6.1 percent word error rate and 0.46 real-time factor.',
      },
      {
        timestamp: [300, 445],
        text: 'However, Phase 1B live transcription remained blocked NO-GO because parallel 1080p MediaRecorder encoding pushed partial delays above 4.8 seconds.',
      },
      {
        timestamp: [445, 610],
        text: 'For Phase 2 visual OCR, frame deduplication skipped 90.91 percent of static slide frames at 1.03 seconds per unique frame with zero missed transitions.',
      },
      {
        timestamp: [610, 760],
        text: 'Crucially, 2x bicubic upscaling rescued 10 px user interface text from 42.86 percent word error rate down to 0.00 percent.',
      },
      {
        timestamp: [760, 900],
        text: 'Key limitation: dense multi-paragraph documents averaged 3.63 seconds per frame, requiring settled-frame queueing rather than live streaming. Questions welcome.',
      },
    ],
    ocrSegments: [
      {
        timestamp: [160, 440],
        rawText: 'Phase 1A/1B: Whisper Base q8 WASM WER=6.1% RTF=0.46 Peak WS=2.18 GB | Phase 1B NO-GO (delay > 4.8 s)',
      },
      {
        timestamp: [445, 765],
        rawText: 'Phase 2 OCR: Slide Dedup Skip=90.91% | Max Seek Err=0.000 s | 10px raw WER=42.86% -> 2x WER=0.00%',
      },
    ],
    goldenFacts: [
      { id: 'res_whisper', label: 'Whisper Base q8 WASM 6.1% WER and 0.46 RTF', modality: 'both', patterns: ['whisper', '6.1', '0.46'] },
      { id: 'res_p1b_nogo', label: 'Phase 1B NO-GO > 4.8 s delay', modality: 'both', patterns: ['phase 1b', 'no-go', '4.8'] },
      { id: 'res_dedup', label: '90.91% slide dedup skip rate', modality: 'both', patterns: ['90.91'] },
      { id: 'res_10px', label: '10px raw 42.86% WER rescued to 0.00% via 2x upscale', modality: 'both', patterns: ['42.86', '0.00'] },
      { id: 'res_seek', label: 'Max seek error 0.000 s', modality: 'ocr', patterns: ['0.000'] },
      { id: 'res_limitation', label: 'Dense document 3.63 s/frame limitation', modality: 'transcript', patterns: ['3.63'] },
    ],
  },
];
