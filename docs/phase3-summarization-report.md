# Phase 3 Isolated Browser-Local AI Summarization Evaluation Report

**Decision:** **CONDITIONAL GO for `extractive-mmr` (Deterministic Multimodal Extractive & Timestamp-Grounded Notes)**; **NO-GO for Local Generative Summarization (`flan-t5-small`, `distilbart-cnn-6-6`, `Qwen2.5-0.5B-Instruct`)** in browser-local WASM execution.

**Isolation & Roadmap Guarantee:** Production code in `focusrecorder/` remains untouched. All prior Phase 1A (`CONDITIONAL GO` English recorded transcription, Tamil deferred `NO-GO`), Phase 1B (checkpointed `NO-GO`, retained on the roadmap), and Phase 2 (`CONDITIONAL GO` settled-frame OCR indexing) evidence and blockers remain preserved.

---

## 1. Implementation Summary (`poc/summarization/`)

- `poc/summarization/summary-metrics.mjs` & `poc/summarization/summary-metrics.test.mjs`: Deterministic factual audit evaluating `entityHallucinationRate`, `lexicalGroundingRate`, `keyFactCoverage`, `ocrOnlyFactCoverage`, `timestampCoverageRate`, `evidenceLinkRate`, `citationSupportRate`, and `compressionRatio`.
- `poc/summarization/extractive-summarizer.mjs` & `poc/summarization/extractive-summarizer.test.mjs`:
  - **Multimodal ingestion (`ingestMultimodalTimeline`):** Chronologically merges Phase 1A Whisper transcript chunks (`poc/transcription/metrics.mjs`) and Phase 2 Tesseract OCR segments onto a unified `[start, end]` timeline with `source` (`transcript` | `ocr`) provenance.
  - **Ranking & MMR synthesis (`summarizeExtractive`):** Combines BM25/TF-IDF salience, sentence centrality, cross-modal (`transcript ↔ ocr` within `±15 s`) corroboration, unique visual-entity signaling (catching equations, ticket IDs, metrics, and code blocks missed by speech-only summaries), domain cue matching (`lecture`, `meeting`, `coding_tutorial`, `research`), temporal spread, and Maximal Marginal Relevance (`lambda = 0.72`).
  - **Grounding & timeline alignment:** Every selected bullet keeps finite `[start, end]` timestamps, verbatim `evidenceRefs`, and `Editor.jsx` seek mapping via `mapTranscriptToEditedTimeline` (`poc/transcription/pipeline-guards.mjs`).
- `poc/summarization/hybrid-grounding.mjs`: Post-hoc citation matcher & entity-hallucination filter (`groundGenerativeSummary`) evaluated on generative outputs.
- `poc/summarization/index.html`, `poc/summarization/summarizer-app.mjs`, `poc/summarization/start.ps1`, `poc/summarization/run-phase3-summarization.mjs`: Interactive COOP/COEP browser harness and automated benchmark comparing extractive vs ONNX seq2seq/causal models across 4 domain scenarios (`fixtures.mjs`) plus reused Phase 1A (`english-phase1a-audit.json`) and Phase 2 (`phase2-ocr-audit.json`) outputs, saving raw results to `poc/summarization/results/phase3-summarization-audit.json`.

---

## 2. Architecture Comparison (Measured Evidence)

Measured on Windows (`win32`, Node `v24.18.0`, installed Chrome headless, `crossOriginIsolated: true`, `@huggingface/transformers@3.8.1`) on `2026-12-23T04:33:09.565Z`.

### 2.1 Aggregate Cross-Domain Results (Lecture, Meeting, Coding Tutorial, Research)

| Approach | Model / Weight Size | Avg Latency | Entity Hallucination Rate | Lexical Grounding | Golden Key-Fact Coverage | OCR-Only Fact Coverage | Timestamp / Evidence / Citation Support | Avg Comp Ratio | Peak Chrome Total WS (Renderer WS) | Verdict |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **`extractive-mmr`** | **0 MB** | **1.73 ms** | **0.0%** | **94.3%** | **95.0%** | **100%** | **100% / 100% / 100%** | 0.750* | **639.99 MB** (`294.64 MB`) | **SELECTED (CONDITIONAL GO)** |
| **`Xenova/flan-t5-small` (`q8` WASM)** | ~101 MB (131.9 s cold init) | 1,171.8 ms | Degenerate (`0` tokens / prompt echo) | n/a | **0.0%** (`0/22`) | **0.0%** | 0% / 0% / 0% | 0.004 | 989.62 MB (`653.62 MB`) | **REJECTED (Collapsed)** |
| **`Xenova/distilbart-cnn-6-6` (`q8` WASM)** | ~286 MB (382.7 s cold init) | **5,385.1 ms** | **4.2%** avg (up to **25%**) | 76.8% | **10.0%** | **0.0%** | 100%† / 0% / 0% | 0.381 | **1,607.11 MB** (`1,336.77 MB`) | **REJECTED (Hallucinations & Lead Bias)** |
| **`distilbart-cnn-6-6` + `hybrid-grounded`** | ~286 MB | 5,385.1 ms | **0.0%** (filtered) | 82.7% | **5.0%** | **0.0%** | 100% / 100% / 62.5% | 0.256 | 1,607.11 MB (`1,336.77 MB`) | **REJECTED (Low Coverage)** |
| **`onnx-community/Qwen2.5-0.5B-Instruct` (`q4`)** | **`model_q4.onnx` = 750 MB** | **> 240,000 ms** (pre-screen stall) | — | — | — | — | — | — | Pre-screen renderer alone **`1,247.5 MB`** | **REJECTED (OOM/Latency Infeasible in WASM)** |
| **`onnx-community/SmolLM2-360M-Instruct` (`q4`)** | — | — | — | — | — | — | — | — | — | **BLOCKED** (`401 Unauthorized` on HF `tokenizer_config.json`) |

\* On short (~200-word) information-dense scripts where only ~25% of sentences are filler/greetings, selecting 5–8 fact-bearing units plus a 1-line metadata header yielded `0.69–0.79` word ratio; tighter `maxBullets` lowers length at the cost of dropping facts (`50%` on compressed 4-slide deck).  
† Raw `distilbart-cnn-6-6` assigns full-recording `[0, duration]` span fallback and provides zero specific `[start, end]` evidence citations (`0%`).

---

## 3. Domain-by-Domain & Reused Phase 1A/2 Measurements

### 3.1 `extractive-mmr` Per-Scenario Breakdown

| Scenario | Latency | Bullets | Key Facts Covered | OCR-Only Coverage | Hallucination Rate | Citation Support | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Lecture** (`720 s` distributed consensus) | 3.83 ms | 8 | **100%** (6/6) | **100%** (2/2) | 0.0% | 100% | Captured quorum rule, `5-node F=2`, `150-300 ms`, `50 ms`, `p99 < 15 ms`, safety |
| **Meeting** (`480 s` Q3 release sync) | 0.87 ms | 7 | **100%** (5/5) | **100%** (2/2) | 0.0% | 100% | Captured Maya `FR-214`, Arun `FR-219`, `maxHeapMB <= 1024`, Elena/Oct 18/Fri |
| **Coding Tutorial** (`600 s` worker queue) | 1.41 ms | 7 | **80%** (4/5) | n/a | 0.0% | 100% | Captured `BoundedTaskQueue (32)`, `drop-oldest`, `frame.close() / 420 MB`, `AbortController`; dropped `queue.test.mjs` trailing line |
| **Research** (`900 s` local ASR/OCR study) | 0.79 ms | 5 | **100%** (6/6) | **100%** (1/1) | 0.0% | 100% | Captured all Phase 1A/1B/2 numbers (`6.1%`, `0.46`, `90.91%`, `0.000 s`, `3.63 s/f`) |
| **Reused Phase 2 Slides** (`slides1080p`, `44 s` + `Editor.jsx` clips `[{3,18},{25,40}]`) | 0.91 ms | 5 | **50%** (2/4) | **50%** (2/4) | 0.0% | 100% | All `5/5` bullets active & aligned on edited timeline; 2 sub-bullets on slides 1–4 omitted under `0.55×` bullet cap |
| **Reused Phase 1A Whisper + Phase 2 Doc/Code** (`37.76 s` + edited clips) | 1.56 ms | 8 | **66.7%** (2/3) | **100%** (2/2) | 0.0% | 100% | Captured OCR `mapEditedTimestamp` + offline indexing doc; `8/8` aligned to edited clips; opening Librispeech line ranked below dense OCR |

### 3.2 Failure Modes Observed in Local Generative Models

1. **Catastrophic Prompt Collapse (`Xenova/flan-t5-small` `q8`):** Even at ~101 MB download and `1.17 s` latency, `flan-t5-small` collapsed on timestamp-prefixed multimodal context into bracket/punctuation echoes (`"[0s-48s]"`, `"..."`, `"[80s-80s]"`) and fabricated dates (`"During the week of November 1st"` in an earlier prompt variant) with **0% factual coverage**.
2. **Factual Hallucinations & Lead-Sentence Bias (`Xenova/distilbart-cnn-6-6` `q8`):**
   - **Meeting hallucination:** Invented *"The release tracker board is now open to all users. The release page is open to everyone."*
   - **Research hallucination:** Invented *"The new Windows software is based on the latest version of Windows... available for the first time in the past two months."* (**39.1% lexical grounding**).
   - **Reused Phase 2 Slides hallucination:** Invented *"The architecture review was published on September 8. The architecture was designed to make the most efficient use of the internet"* (**directly contradicting the slide's claim of local browser execution!**).
   - **Coding hallucination:** Mutated `BoundedTaskQueue` -> `BoundingTaskQueue` and truncated mid-sentence.
   - **News-style lead bias:** Prioritized opening lecture homework announcements over technical quorum math, resulting in **10.0% mean key-fact coverage** across the 4 domains (`0%` OCR-only coverage!).
3. **Infeasible Size/Latency on Instruction LLM (`Qwen2.5-0.5B-Instruct` `q4`):** `model_q4.onnx` alone measured **750 MB** (`HTTP 200`), driving Chrome's single renderer process to **1,247.5 MB WorkingSet** and stalling **> 240 s** on WASM CPU without completing a single prompt (16× over the 15 s hard limit).

---

## 4. Memory, COOP/COEP, Warm Caching & Privacy Audit (`Win32_Process` + CDP)

- **COOP/COEP Compatibility:** `crossOriginIsolated: true` verified across Chrome headless sessions.
- **Process Memory (`Win32_Process`, 10 Chrome processes):**
  - Baseline Chrome: `625.94 MB` total WorkingSet (`335.71 MB` Private), `287.35 MB` renderer WS.
  - **`extractive-mmr`:** Peak `639.99 MB` total WS (`+14.05 MB` delta vs baseline), `294.64 MB` renderer WS (`+7.29 MB`) — well inside **≤ 1.0 GB / 1.5 GB** budget with zero model heap retention.
  - **`flan-t5-small` (`q8`):** `989.62 MB` peak total WS (`653.62 MB` renderer WS); post-`dispose()` `1,030.99 MB` total WS (minimal reclamation).
  - **`distilbart-cnn-6-6` (`q8`):** **`1,607.11 MB`** peak total WS (**`1,336.77 MB` renderer WS** — exceeds `1.0 GB` renderer target), dropping only to `1,428.66 MB` total / `1,158.30 MB` renderer after `dispose()` (WASM linear memory pages stayed allocated).
- **Network Privacy & Warm Cache Reuse (CDP):**
  - Cold run (including `flan-t5-small` + `distilbart-cnn-6-6`): `28` tracked page requests, **`0` non-GET requests**, `388,096,753 B` (`~370 MiB`) external model download.
  - Warm Chrome restart (fresh Chrome process on persistent profile): **`0` non-GET requests**, **`0` external wire bytes (`externalWireBytes: 0`)**, `extractive-mmr` completed in **`15.6 ms`** with `0` external downloads, and cached `flan-t5-small` initialized in `2,640.9 ms` (`50×` faster than `131,927 ms` cold) from browser cache.

---

## 5. Documented Limitations & Selection Rationale

### Why `extractive-mmr` Is Selected Over Local Generative Models
1. **Zero Fabrication Risk:** Guarantees `0.0%` entity hallucination and `100%` `[start, end]` evidence-linked citations, avoiding dangerous contradictions observed in `distilbart-cnn-6-6` (e.g., rewriting "local browser runtime" into "use of the internet").
2. **Negligible Footprint:** Needs **0 MB** external model downloads and adds **+14 MB** total Chrome WorkingSet (`1.73 ms` latency), keeping recordings responsive and completely avoiding `300–750 MB` downloads and `1.3–1.6 GB` WASM RAM spikes.
3. **Genuine Multimodal Recall:** Explicitly boosts visual-only formulas, ticket IDs, metrics, and code blocks (`100%` OCR-only coverage across all 4 domain benchmarks) where `distilbart` and `flan-t5-small` scored `0%`.

### Known Limitations of Selected `extractive-mmr` Approach
1. **No Abstractive Rewriting / Paraphrasing:** Outputs verbatim extracted statements, so minor upstream Phase 1A Whisper or Phase 2 Tesseract typos (e.g., `COERP`, `©`) appear unmodified unless cleaned post-OCR/ASR.
2. **Compression vs Completeness Trade-off on Dense Short Inputs:** Applying a strict bullet cap (`<= 55%` of source units) to short dense recordings (`44 s` 4-slide deck or ~200-word scripts) drops legitimate tail facts (`50%` coverage on `slides1080p` when capped to 5 sub-bullets, `80%` on `coding_tutorial`) unless expanded or grouped by chapter rather than capped strictly on short clips.
3. **English-Centric Domain Cue Rules:** Cue regexes (`DOMAIN_CUES`) and English stopwords target English transcripts (aligned with Phase 1A English-only `CONDITIONAL GO`).

---

## 6. Phase 3 Decision: **CONDITIONAL GO (Extractive Only) / NO-GO (Local Generative)**

- **Approve `extractive-mmr` (CONDITIONAL GO)** as the Phase 3 summarization engine for FocusRecorder's roadmap: zero-cost, `0 MB` download, `~1.7 ms` execution, `+14 MB` RAM, `0%` hallucinations, `100%` timestamp & `evidenceRefs` grounding, and `95%` key-fact coverage across lecture, meeting, coding tutorial, and research fixtures, subject to tuning per-chapter bullet budgets on short recordings and surfacing upstream OCR/ASR cleanup cues.
- **Keep Generative Summarization (`flan-t5-small`, `distilbart-cnn-6-6`, `Qwen2.5-0.5B-Instruct`, `SmolLM2-360M-Instruct`) as NO-GO** for client-side production until smaller high-factuality quantized models (<150 MB), fast WebGPU execution, and strict constrained decoding become reliable within browser RAM budgets.
