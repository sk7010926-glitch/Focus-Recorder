# Phase 5 Plan & Acceptance Criteria — Isolated Timestamp-Based Multimodal Notes PoC

**Status:** Pre-benchmark specification (`focusrecorder/` production code remains unchanged; prior Phase 1A `CONDITIONAL GO`, Phase 1B `NO-GO`, Phase 2 `CONDITIONAL GO`, Phase 3 `CONDITIONAL GO` extractive / `NO-GO` generative, and Phase 4 `GO` evidence remain intact).

---

## 1. Scope & Reused Architecture (`poc/multimodal-notes/`)

Reuses `poc/transcription/` (`metrics.mjs`, `pipeline-guards.mjs`), `poc/ocr/` (`ocr-metrics.mjs`), `poc/summarization/` (`summary-metrics.mjs`, `extractive-summarizer.mjs`), and `poc/notes/` (`notes-engine.mjs`, `notes-metrics.mjs`) without duplicating core tokenization, TF-IDF/MMR ranking, or typological extraction.

Key Phase 5 capabilities added inside the isolated PoC:
1. **Accurate Cut-Seam Timeline Mapping (`timeline-mapper.mjs`):**
   - Fixes the `editedTimeToOriginalTime` and `mapTranscriptToEditedTimeline` cut-seam bug inherited from Phase 1A `pipeline-guards.mjs`:
     - Uses half-open `[start, end)` clip intervals for intermediate edited segments (closed on the final segment) so seeking to a clip boundary seam resolves to `nextClip.startTime` rather than the deleted boundary `prevClip.endTime`.
     - Coalesces contiguous zero-gap split clips (`abs(next.start - prev.end) <= eps`) so split-without-delete items retain `status: 'active'` rather than false `'partial'`.
     - Emits per-clip `editedSlices` and `status: 'split_gap'` when a multimodal note crosses a deleted middle region.
2. **Timestamp-Based Speech ↔ Visual Alignment & Provenance (`multimodal-notes-engine.mjs`):**
   - Aligns spoken (`transcript`) and visual (`ocr`) units across both **direct overlap** and **delayed-speech / slide-lead windows** (`[-10 s, +25 s]`), tracking explicit `alignmentOffsetSec`.
   - Enforces **capped duplicate merge spans** (`maxMergeSpanSec = 120 s`), eliminating Phase 4's chained `2699.5 s` timestamp stretching across long recordings.
   - Explicitly classifies provenance (`evidenceModality: 'spoken' | 'visual' | 'combined' | 'combined_conflict'`) and surfaces **modality conflicts** (divergent numbers/metrics/versions between synchronized audio and screen text) without guessing or overwriting either source, plus graceful handling of missing speech, missing OCR, and corrupted OCR glyphs.
   - Generates per-item navigable links (`spokenTimestamp`, `visualTimestamp`, `seekOrigTime`, `seekEditedTime`, `editedSlices`).

---

## 2. Measurable Acceptance Criteria (Defined Before Benchmarking)

| Gate | Metric & Threshold | Measurement Method |
| --- | --- | --- |
| **1. Speech ↔ Visual Alignment Accuracy** | **≥ 90%** alignment precision & recall on annotated overlapping & delayed-speech pairs; **100%** provenance label accuracy (`spoken` / `visual` / `combined`) | Compare detected `evidenceModality` & linked `evidenceRefs` against ground-truth delayed/overlapping/missing-modality fixtures |
| **2. Modality Conflict & OCR Error Handling** | **100%** conflict detection precision/recall on mismatched speech vs OCR numbers/values (**0** silent overwrites); clean OCR artifact flagging with **0%** invented tokens | Conflict fixture + corrupted OCR symbols (`©`, stray glyphs) benchmark |
| **3. Cut-Seam & Real-Video Seek Navigation** | **100%** exact boundary round-trip on trimmed, contiguous-split, deleted-middle (`split_gap`), and deleted-head/tail edits; **0.000 s** real Chrome `<video>` seek error | Automated navigation checks on synthetic clips AND real Phase 2 WebM video (`slides-1080p.webm` if present or newly rendered fixture) |
| **4. Bounded Merge Spans (Long Recordings)** | **Max merged span ≤ 120 s** (`maxMergeSpanSec` never violated); **0%** chained topic timestamp bleed on 45-min recordings; latency **≤ 250 ms** | Audit max `[start, end]` span of collapsed duplicate units & topic endpoint bounds across `45 min` fixture |
| **5. Fact Coverage, Grounding & Code Fidelity** | **0.0%** entity hallucination rate; **100%** lexical grounding & citation support; **≥ 90%** golden fact coverage across real, dev, and unseen holdout recordings | Reused `evaluateNotesQuality` across reused Phase 1A+2 data, Phase 4 dev/holdout corpora, and new Phase 5 unseen alignment holdout |
| **6. Memory, COOP/COEP & Privacy** | Peak Chrome **≤ 1.0 GB** Total WS (**≤ 500 MB** Renderer WS); `crossOriginIsolated: true`; **0 non-GET** & **0 external bytes** | Headless Chrome + Windows `Win32_Process` WorkingSet + CDP `Network` audit |
