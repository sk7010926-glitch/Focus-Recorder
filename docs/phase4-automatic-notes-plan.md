# Phase 4 Plan & Acceptance Criteria — Isolated Browser-Local Automatic Notes PoC

**Status:** Pre-benchmark specification (`focusrecorder/` production code remains unchanged; Phase 1A English recorded transcription is **CONDITIONAL GO**; Phase 1B live transcription is checkpointed **NO-GO** on the roadmap; Phase 2 OCR is **CONDITIONAL GO**; Phase 3 Summarization is **CONDITIONAL GO** for `extractive-mmr` and **NO-GO** for local generative models).

---

## 1. Objective & Differentiation from AI Summary (`extractive-mmr`)

While Phase 3's **AI Summary (`extractive-mmr`)** selects a compact flat list of top recording highlights (`5–8` bullets + 1-line overview), Phase 4 **Automatic Notes** generates a structured, section-by-section reference document tailored for studying, engineering review, and documentation:

- **Input reuse:** Consumes saved Phase 1A Whisper transcripts (`poc/transcription/results/*.json`), Phase 2 Tesseract OCR segments (`poc/ocr/results/phase2-ocr-audit.json`), and Phase 3's multimodal timeline normalization (`ingestMultimodalTimeline`) + `extractive-mmr` baseline outputs (`poc/summarization/results/phase3-summarization-audit.json`).
- **Note structure (`poc/notes/notes-engine.mjs`):**
  - Hierarchical **Topics (`topics[]`)** derived by multimodal topic boundary segmentation + semantic merging.
  - Per-topic **Overview Heading** anchored to OCR titles or high-salience noun phrases (never invented).
  - Typed, non-redundant note sections inside each topic (empty subsections omitted):
    - **Definitions & Rules** (`definitions[]`)
    - **Key Points & Decisions** (`keyPoints[]`)
    - **Examples & Benchmarks** (`examples[]`)
    - **Code Snippets & Commands** (`codeSnippets[]` preserving exact syntax/indentation/identifiers)
  - Full `[start, end]` timestamps + `evidenceRefs[]` + upstream warning flags (never fabricating missing words or unseen code symbols).

---

## 2. Measurable Acceptance Criteria (Defined Before Benchmarking)

| Gate | Metric & Threshold | Measurement Method |
| --- | --- | --- |
| **1. Factual Accuracy & Grounding** | **Entity hallucination rate = 0%** (cap ≤ 2%); **Lexical grounding ≥ 90%**; **Citation support ≥ 95%** | Deterministic check via reused `extractVerifiableEntities` & `contentTokens` across all sections (`definitions`, `keyPoints`, `examples`, `codeSnippets`) and `evidenceRefs` |
| **2. Coverage & Distinct Value Beyond AI Summary** | **Fact coverage ≥ 85%** (target ≥ 90%) on dev + unseen holdouts; **Added detail recall ≥ +20% structured items/facts** beyond `extractive-mmr` flat summary (`distinctValueScore > 0`) | Compare Automatic Notes coverage of golden facts, definitions, examples, and code blocks vs `summarizeExtractive()` baseline on identical inputs |
| **3. Organization & Topic Segmentation** | **Topic boundary recall ≥ 80%** within ±20 s & **Topic purity/coverage ≥ 85%** across multi-topic recordings | Evaluate boundary alignment against annotated topic transition timestamps in lecture, meeting, coding tutorial, research, and long-session fixtures |
| **4. Code Fidelity** | **≥ 95% source code token & syntax preservation** (`codeTokenRetention >= 0.95`, zero fabricated identifiers) | Tokenize ground-truth code blocks (`codeTokens`) vs generated `codeSnippets` |
| **5. Redundancy Removal** | **Cross-item pairwise redundancy rate ≤ 5%** (`maxSimilarity <= 0.70` after dedup); **≥ 80% collapse** on repeated speech/OCR content | Pairwise Jaccard/MMR redundancy check across emitted items + explicit repeated-content stress fixture |
| **6. Timestamps & Seek Alignment** | **100%** finite monotonic/bounded `[start, end]` in `[0, dur + 0.5 s]`; **100%** items carry `evidenceRefs`; **0.000 s** `Editor.jsx` seek error | Structural timestamp audit + `mapTranscriptToEditedTimeline()` verification |
| **7. Edge Cases (Long, Incomplete, Noisy OCR, Repeated, Empty)** | Graceful deterministic handling (**0 crashes**, clean empty note on empty/whitespace input, **≤ 250 ms** on 45-min long recording) | Automated edge-case suite covering 45-min synthetic recording (~180 units), truncated clauses, corrupted OCR punctuation, 5× repeats, empty input |
| **8. Latency, Memory, COOP/COEP & Privacy** | **≤ 500 ms** execution in Chrome (`<= 2.0 s` hard cap); Peak **≤ 1.0 GB** total Chrome WS; `crossOriginIsolated: true`; **0 non-GET** & **0 external bytes** | Headless Chrome under COOP/COEP + Windows `Win32_Process` WorkingSet + CDP `Network` audit |

---

## 3. Evaluation Matrix & Blind Holdout Protocol

1. **Reused Prior Phase Outputs (`reused_phase1a_phase2`):** Runs directly on saved `english-phase1a-audit.json` Whisper chunks and `phase2-ocr-audit.json` slides/document/dark-code OCR, comparing Automatic Notes directly against Phase 3's saved `extractive-mmr` summary.
2. **Development Suite (4 domains):** Reuses Phase 3 domain timelines (`lecture`, `meeting`, `coding_tutorial`, `research`) annotated with expected topic boundaries, definitions, examples, and code snippets.
3. **Unseen Holdout Suite (`poc/notes/holdout-fixtures.mjs` — 4 domains never inspected during heuristic tuning):**
   - `holdout_lecture_indexes` (B+Tree vs LSM-Tree database storage lecture + slide formulas, 15 min)
   - `holdout_meeting_postmortem` (API timeout incident postmortem & action owners, 12 min)
   - `holdout_coding_retry_backoff` (Async exponential-backoff + jitter TypeScript helper tutorial, 14 min)
   - `holdout_research_quantization` (Browser INT4/INT8 quantization perplexity & throughput study, 18 min)
4. **Robustness & Stress Suite:** Long recording (45 min / 180 multimodal units), incomplete/cut-off transcript fragments, noisy OCR (`«`, `¢`, broken symbols), repeated slides/echoes, and empty/whitespace input.
