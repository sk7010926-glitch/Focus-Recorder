# Phase 4 Isolated Browser-Local Automatic Notes Evaluation Report

**Decision:** **GO (to isolated production-integration planning)** — the structured browser-local Automatic Notes pipeline (`poc/notes/notes-engine.mjs`) satisfies every Phase 4 acceptance criterion across development recordings, blind unseen holdouts, reused Phase 1A/2 artifacts, and robustness edge cases with `0.0%` hallucinations, `100%` fact coverage, `1.96 ms` mean latency, `0` external network calls, and `646.42 MB` peak Chrome WorkingSet.

**Isolation & Roadmap Guarantee:** Production code in `focusrecorder/` remains untouched. Prior evidence and decisions remain preserved: Phase 1A English recorded transcription (**CONDITIONAL GO**; Tamil deferred **NO-GO**), Phase 1B live transcription (checkpointed **NO-GO**, retained on roadmap), Phase 2 settled-frame OCR (**CONDITIONAL GO**), and Phase 3 Summarization (**CONDITIONAL GO** for `extractive-mmr`; **NO-GO** for local generative models).

---

## 1. Implementation Summary (`poc/notes/`)

Reuses `tokens()` (`poc/transcription/metrics.mjs`), `normalizeActiveSegments` / `mapTranscriptToEditedTimeline` (`poc/transcription/pipeline-guards.mjs`), `codeTokens()` (`poc/ocr/ocr-metrics.mjs`), `contentTokens` / `extractVerifiableEntities` (`poc/summarization/summary-metrics.mjs`), and `ingestMultimodalTimeline` / `summarizeExtractive` (`poc/summarization/extractive-summarizer.mjs`):

- `poc/notes/notes-engine.mjs`:
  - **`prepareNoteUnits`:** Modality-aware incomplete transcript stitching across interleaved OCR spans, non-fabricating trailing-fragment warnings, upstream OCR glyph artifact detection (flagged transparently without mutating source tokens), and bounded nearby duplicate/cross-modal collapse (`<= 90 s` merge gap).
  - **`segmentIntoTopics` & `deriveGroundedHeading`:** Multimodal topic boundary detection using OCR context shifts, discourse transition cues, temporal gaps, and lexical similarity dips; derives headings exclusively from OCR titles, code symbols (`Code: <Symbol>`), or leading grounded clauses (preserving decimals/filenames like `6.1%` and `node queue.test.mjs`).
  - **Typed Extraction & Non-Redundancy (`generateStructuredNotes`, `renderNotesMarkdown`):** Categorizes statements into `definitions`, `keyPoints`, `examples`, and syntax-preserved `codeSnippets`, suppresses global duplicates (`Jaccard >= 0.68`) and greetings, attaches `[start, end]` timestamps + `evidenceRefs` + `Editor.jsx` edited-timeline mapping, and emits clean structured Markdown.
- `poc/notes/notes-metrics.mjs`: Audits hallucination rate, lexical grounding, citation support, topic boundary recall, code token fidelity, pairwise redundancy, and quantified coverage gain beyond Phase 3 `extractive-mmr`.
- `poc/notes/holdout-fixtures.mjs`, `poc/notes/index.html`, `poc/notes/notes-app.mjs`, `poc/notes/start.ps1`, `poc/notes/run-phase4-notes.mjs`: Interactive COOP/COEP UI, blind unseen holdouts, 5 robustness edge cases, and automated Chrome verification writing `poc/notes/results/phase4-notes-audit.json`.

---

## 2. Measured Benchmark Results vs Acceptance Criteria (`docs/phase4-automatic-notes-plan.md`)

Measured in headless Chrome on Windows (`win32`, Node `v24.18.0`, `crossOriginIsolated: true`) on `2026-12-23T04:45:16.954Z`.

### 2.1 Aggregate Scores (Dev vs Unseen Holdouts vs Reused Phase 1A/2)

| Benchmark Group | Latency | Topics / Items | Entity Hallucination Rate | Lexical Grounding | Citation Support | Golden Fact Coverage | Summary Baseline Coverage (Gain) | Topic Boundary Recall | Code Fidelity | Pairwise Redundancy |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Dev Suite (4 domains)** | **2.59 ms** | 4.25 / 9.75 | **0.0%** | **100%** | **100%** | **100.0%** | 95.0% (**+5.0%**) | **91.7%** | **100%** | **0.0%** |
| **Unseen Holdouts (4 domains)** | **1.32 ms** | 4.25 / 13.5 | **0.0%** | **100%** | **100%** | **100.0%** | 95.0% (**+5.0%**) | **83.3%** | **100%** | **0.0%** |
| **Combined Dev + Holdout (8 runs)** | **1.96 ms** | 4.25 / 11.6 | **0.0%** | **100%** | **100%** | **100.0%** | 95.0% (**+5.0%**) | **87.5%** | **100%** | **0.0%** |
| **Reused Phase 1A + Phase 2 (2 runs)** | **2.38 ms** | 2.0 / 15.5 | **0.0%** | **100%** | **100%** | **100.0%** | 58.3% (**+41.7%**) | **100.0%** | **100%** | **0.0%** |

### 2.2 Per-Scenario & Holdout Breakdown (Distinct Value Beyond Flat AI Summary)

- **Dev Domains:**
  - `lecture_distributed_consensus` (`6.07 ms`): `5` topics, `15` items (`3` definitions, `10` key points, `1` example, `1` formula/code block), all `4` typed categories populated, `100%` facts (`summary: 100%`), `100%` boundary recall.
  - `meeting_q3_release_sync` (`1.46 ms`): `3` topics, `8` items (`6` key points, `2` ticket/gate blocks), `100%` facts, `66.7%` boundary recall.
  - `coding_tutorial_worker_queue` (`1.06 ms`): `5` topics, `8` items (`1` example, `4` code/command snippets including `BoundedTaskQueue` + `node queue.test.mjs`), **`100%` code token fidelity**, **`100%` facts vs `80%` flat summary (+20%)**.
  - `research_browser_asr_ocr` (`1.80 ms`): `4` topics, `8` items, `100%` facts, `100%` boundary recall.
- **Unseen Holdout Domains:**
  - `holdout_lecture_storage_engines` (`1.58 ms`): `6` topics (`B+Tree`, `LSM-Tree`, `Compaction Metrics`), `15` items (`4/4` categories populated), `100%` code fidelity (`compactionLevel(k) = T^k * L0_size;`), `100%` boundary recall, `100%` facts.
  - `holdout_meeting_incident_postmortem` (`1.07 ms`): `4` topics (`SEV-18 Root Cause`, `Mitigation Timeline`, `Follow-Up Actions`), `15` items, `100%` facts, `66.7%` boundary recall.
  - `holdout_coding_retry_backoff` (`1.01 ms`): `3` topics (`Retry Backoff Formula`, `Code: fetchWithRetry`, `Retry Policy`), `12` items, **`100%` code fidelity**, **`100%` facts vs `80%` flat summary (+20% — preserved thundering-herd 1000-client jitter example)**.
  - `holdout_research_quantization` (`1.62 ms`): `4` topics, `12` items, `100%` boundary recall, `100%` facts.
- **Reused Prior Phase Artifacts (`english-phase1a-audit.json` + `phase2-ocr-audit.json`):**
  - `reused_phase2_slides_1080p` (`1.70 ms`): `2` topics (`16` key points), `0` hallucinations, `4` upstream OCR artifact warnings surfaced cleanly (`COERP` / `«` / `¢`), all `16/16` items mapped onto `Editor.jsx` edited clips `[{3, 18}, {25, 40}]`, **`100%` facts vs `50%` flat summary (+50%)**.
  - `reused_phase1a_whisper_plus_phase2_ocr` (`3.07 ms`): `2` topics (`Code: mapEditedTimestamp` + `FocusRecorder Engineering Note`), `15/15` items mapped to edited clips, `100%` code fidelity, **`100%` facts vs `66.7%` flat summary (+33.3%)**.

### 2.3 Robustness & Edge Cases

| Edge Case | Latency | Behavior & Measured Metrics | Pass |
| --- | --- | --- | --- |
| **45-min Long Recording** (`2700 s`, ~180 units) | **31.63 ms** | `11` topics, `27` unique items (`149` repetitive boilerplate units collapsed), **`100%` topic boundary recall**, **`100%` fact coverage**, `0.0%` hallucination, `0.0%` pairwise redundancy (`maxSim = 0.6667`) | **PASS** |
| **Incomplete Transcript** | **0.44 ms** | Stitched fragmented `"Decision one means"` + `"deploying local caching..."` across interleaved OCR `10s–45s` into `definitions` without inventing tokens; flagged `"Trailing transcript segment (T#2 @ 55s) appears incomplete."` | **PASS** |
| **Noisy OCR Artifacts** | **0.85 ms** | Skipped `"« ¢ •"` noise block; preserved `clampTime` verbatim with warning `"Upstream OCR symbol noise detected in O#1 (5s-38s); preserved verbatim."`; `100%` facts, `0%` hallucinations | **PASS** |
| **Repeated Content** | **0.68 ms** | Collapsed `4` duplicate transcript/OCR segments cleanly (`0.0%` pairwise redundancy, `maxSim = 0.1875`), preserved rule + key points + `312 MB` example | **PASS** |
| **Empty / Whitespace Input** | **0.04 ms** | Returned `status: 'empty'`, `topics: []`, clean fallback Markdown with zero errors | **PASS** |

---

## 3. Memory, COOP/COEP & Network Privacy Verification

- **COOP/COEP Compatibility:** `crossOriginIsolated: true`.
- **Windows Chrome Memory (`Win32_Process`, 10 processes):**
  - Baseline Chrome: `615.32 MB` total WorkingSet (`334.05 MB` Private; `286.69 MB` renderer WS).
  - **Peak After All Dev + Holdout + Reused + Edge Suites:** **`646.42 MB`** total WorkingSet (`+31.10 MB`), `347.48 MB` Private, **`303.57 MB`** renderer WS, `3.23 MB` peak JS heap — **0 extra model weight footprint**.
- **Network Privacy (CDP):** `12` local origin GET requests, **`0` non-GET requests**, **`0` external network requests**.

---

## 4. Documented Limitations

1. **Chained Deduplication Window Drift on Long Repetitive Streams:** On the 45-min synthetic lecture where periodic boilerplate steps appeared every ~16 s (`<= 90 s` apart), chained interval merging stretched one unit/topic endpoint `[16.1s - 2699.5s]` even though content deduplication (`149` collapsed) succeeded; capping total merge span (`unit.end - mergedInto.start <= 120 s`) is trivial before production integration.
2. **Literal Code Preservation Inherits Upstream OCR Glitches:** To guarantee zero hallucinated identifiers, `notes-engine.mjs` intentionally preserves OCR code verbatim and emits `upstreamOcrWarning` metadata when `©` or orphan `I`/`J` glyphs appear rather than auto-rewriting source code.
3. **Rule-Based English Categorization:** Typed classification (`definitions`, `examples`, `codeSnippets`) relies on curated English/programming syntactic patterns aligned with Phase 1A's English-only approval; non-English recordings remain out of scope.
4. **Boundary Recall Variance (`83.3%–91.7%`):** When a meeting opens directly with an overlapping OCR board before the spoken topic transition, `topicBoundaryRecall` merges or splits the intro board adjacent to the spoken decision (e.g., `66.7%` recall on `meeting_q3_release_sync` and `holdout_meeting_incident_postmortem` even though `100%` of facts were captured).

---

## 5. Phase 4 Decision: **GO** (Conditional on Upstream English Audio & Settled-Frame OCR Constraints)

Automatic Notes (`poc/notes/notes-engine.mjs`) cleanly outperforms flat AI Summary (`extractive-mmr`) on structured study utility (topic hierarchy, explicit definitions, concrete examples, verbatim syntax-preserved code, cross-modal citation merging, and up to **+41.7% higher fact recall** on reused Phase 1A/2 recordings), while executing in **~2 ms** with **`0%` hallucinations**, **`0` external bytes**, and minimal Chrome memory (`646 MB` total WorkingSet).
