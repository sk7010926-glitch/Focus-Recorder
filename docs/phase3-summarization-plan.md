# Phase 3 Plan & Acceptance Criteria — Isolated Browser-Local AI Summarization PoC

**Status:** Pre-benchmark specification (`focusrecorder/` production code remains unchanged; Phase 1A English recorded transcription is **CONDITIONAL GO**; Phase 1B live transcription is checkpointed **NO-GO** on the roadmap; Phase 2 OCR is **CONDITIONAL GO**).

---

## 1. Objective & Architecture (`poc/summarization/`)

Evaluate browser-local, zero-cost approaches for generating **structured, timestamp-linked notes and summaries** by reusing **existing Phase 1A Whisper transcripts** (`poc/transcription/results/*.json`) and **Phase 2 Tesseract OCR segments** (`poc/ocr/results/phase2-ocr-audit.json`) alongside representative **lecture**, **meeting**, **coding tutorial**, and **research** multimodal scenarios.

Compare three browser-local strategies head-to-head:
1. **`extractive-mmr` (Deterministic Multimodal Extractive + Domain Cue Ranker):** Pure JS/Worker TF-IDF / LexRank + cross-modal (transcript ↔ OCR) corroboration + domain cue extraction + Maximal Marginal Relevance (MMR) deduplication. Preserves exact `[start, end]` timestamps, `source` (`transcript` | `ocr`), and verbatim `evidenceRefs` with zero model download.
2. **`flan-t5-small` (`Xenova/flan-t5-small`, `dtype: 'q8'`, WASM) & `distilbart-cnn-6-6` (`Xenova/distilbart-cnn-6-6`, `dtype: 'q8'`, WASM):** Lightweight sequence-to-sequence abstractive summarizers via `@huggingface/transformers@3.8.1`.
3. **`smollm2-360m-instruct` (`onnx-community/SmolLM2-360M-Instruct`, `dtype: 'q4'`, WASM):** Lightweight causal instruction LLM prompted to emit timestamped bullets, tested both raw and with **post-hoc extractive timestamp grounding** (`hybrid-grounded`).

Reuse existing PoC modules:
- Tokenization & normalization from `poc/transcription/metrics.mjs`.
- Timeline trim/seek guards (`mapTranscriptToEditedTimeline`, `normalizeActiveSegments`) from `poc/transcription/pipeline-guards.mjs`.

---

## 2. Measurable Acceptance Criteria (Defined Before Benchmarking)

Factual accuracy, source grounding, key information coverage, timestamp preservation, and low memory are prioritized over generative fluency.

| Gate | Metric & Threshold | Measurement Method |
| --- | --- | --- |
| **1. Factual Accuracy & Hallucination Control** | **Hallucinated / unsupported numeric & entity rate ≤ 5%** (`0%` target); **Key-fact grounding support ≥ 95%** | Deterministic audit checking every output number, identifier, owner, and rare entity against source transcript + OCR (`entityHallucinationRate`, `citationSupportRate`) |
| **2. Important Information & Multimodal Coverage** | **Golden key-fact recall ≥ 80%**; **OCR-unique fact coverage ≥ 75%**; concise compression (`0.12–0.55` word ratio) | Fraction of predefined domain key facts (spoken + screen-only) captured across lecture, meeting, coding tutorial, and research fixtures |
| **3. Source Timestamps & Evidence References** | **100%** finite monotonic timestamps in `[0, duration + 0.5 s]`; **100%** claims linked to `evidenceRefs`; **0.000 s** `Editor.jsx` seek error | Structural timestamp validation + `mapTranscriptToEditedTimeline()` verification against reused Phase 1A/2 timelines |
| **4. Latency** | **≤ 5.0 s** target (**≤ 15.0 s** hard cap) warm execution per recording summary | End-to-end summarization wall time in Chrome headless (`performance.now()`) |
| **5. Peak Memory & Cleanup** | Peak **≤ 1.0 GB** renderer WS / **≤ 1.5 GB** preferred (mandatory **< 2.0 GB** total Chrome WS); clean worker/session release | Windows `Win32_Process` WorkingSet & Private memory across Chrome process tree (baseline, after load, peak inference, post-dispose) |
| **6. Local Processing, Cache & Privacy** | **COOP/COEP** compatible (`crossOriginIsolated: true`); **0 non-GET** requests; **0 external wire bytes** on warm restart | Chrome DevTools Protocol `Network` audit + Cache Storage reuse |

---

## 3. Benchmark Suite (`poc/summarization/run-phase3-summarization.mjs`)

1. **Prior Phase Reuse (`reused_phase1a_phase2`):** Directly ingests saved Whisper segments from `poc/transcription/results/english-phase1a-audit.json` and OCR segments from `poc/ocr/results/phase2-ocr-audit.json` (`slides1080p`, `document1080p`, `code_dark_1080p_preprocessed`), verifying end-to-end schema compatibility and edited-timeline seek mapping.
2. **4 Domain Multimodal Benchmarks (`100%` grounded golden key facts + OCR-only facts + hallucination stress checks):**
   - `lecture` (~12 min distributed consensus lecture + slide formula OCR)
   - `meeting` (~8 min engineering sprint & release sync + ticket table OCR)
   - `coding_tutorial` (~10 min TypeScript Web Worker queue walkthrough + dark IDE OCR)
   - `research` (~15 min local ASR/OCR systems evaluation talk + metrics table OCR)
3. **Browser Benchmark & Audit:** Executes extractive, seq2seq (`flan-t5-small` `q8`, `distilbart-cnn-6-6` `q8`), and instruction LLM (`SmolLM2-360M-Instruct` `q4` raw & hybrid-grounded) inside COOP/COEP Chrome, measuring accuracy/grounding, latency, `Win32_Process` RAM, CDP network privacy, and warm-restart caching.
