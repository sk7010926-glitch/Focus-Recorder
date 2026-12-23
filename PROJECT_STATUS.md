# FocusRecorder AI — Project Status

**Branch:** `feature/ai-transcription-poc`  
**Current Phase Completed:** Phase 6A (Pre-Integration Readiness & Blocker Resolution)  
**Overall Readiness:** **GO to Scoped Phase 6B Production Integration** for 5 post-recording English AI features; **Live Transcription remains NO-GO**; production source (`focusrecorder/`) remains **unchanged**.

---

## 1. Phase & Feature Status Summary

| Phase / Feature | Decision | Verified Configuration / Scope | Report |
| --- | --- | --- | --- |
| **Phase 0: Baseline Feasibility** | **GO (PoC)** | Isolated browser-local WebGPU/WASM feasibility harness under `poc/transcription/` | [docs/transcription-poc.md](docs/transcription-poc.md) |
| **Phase 1A: Recorded Transcription (English)** | **CONDITIONAL GO** | `Xenova/whisper-base` (`q8`, WASM `30/5` chunking, dedicated Web Worker + `worker.terminate()`); Tamil/Mixed deferred (**NO-GO**, `73%–129%` WER) | [docs/phase1a-approval-report.md](docs/phase1a-approval-report.md) |
| **Phase 1B: Live Transcription** | **NO-GO** *(Roadmap)* | Fails `<= 2 GB` memory gate during concurrent `1080p` `MediaRecorder` capture (`2,647–3,686 MB` renderer WS on `Base q8`, `2,147–2,289 MB` renderer WS + loop regression on `Tiny q8`) | [docs/phase1b-live-transcription-report.md](docs/phase1b-live-transcription-report.md) |
| **Phase 2: Settled-Frame OCR** | **CONDITIONAL GO** | `Tesseract.js 5.1.1` + `32x18` luma dedup (`89.47%` skip on E2E) + dark inversion + guarded contrast stretch + opt-in `2x` small-text upscale | [docs/phase2-ocr-report.md](docs/phase2-ocr-report.md) |
| **Phase 3: AI Summary** | **CONDITIONAL GO** | Deterministic `extractive-mmr` (`0 MB` extra model weights, `0%` hallucinations); local generative LLMs (`flan-t5-small`, `distilbart-cnn-6-6`, `Qwen2.5-0.5B-Instruct`, `SmolLM2-360M-Instruct`) are **NO-GO** | [docs/phase3-summarization-report.md](docs/phase3-summarization-report.md) |
| **Phase 4: Automatic Notes** | **GO** | Hierarchical topics, definitions, key points, examples, syntax-preserved code snippets, bounded dedup (`<= 120 s`), verified on blind unseen holdouts & edge cases | [docs/phase4-automatic-notes-report.md](docs/phase4-automatic-notes-report.md) |
| **Phase 5: Timestamp-Based Multimodal Notes** | **GO** | Delayed/overlapping speech ↔ visual alignment, numeric/OCR conflict detection, provenance labels, cut-seam `timeline-mapper.mjs` fix (`0.000 s` `<video>` seek error) | [docs/phase5-multimodal-notes-report.md](docs/phase5-multimodal-notes-report.md) |
| **Phase 6A: Pre-Integration Readiness** | **GO to Scoped Phase 6B** | `AiWorkloadScheduler` (`maxConcurrentHeavy = 1` + `worker.terminate()`), `115.58 MiB` offline same-origin asset staging, strict `'self'` CSP, full offline E2E pass (`14.75–27.03 s`), cancellation & fault recovery | [docs/phase6a-readiness-report.md](docs/phase6a-readiness-report.md) |
| **Phase 6B: Production Integration** | **NOT STARTED** | Scoped implementation in `focusrecorder/` ready to begin next | [docs/phase6a-readiness-report.md](docs/phase6a-readiness-report.md) |

---

## 2. Unresolved Blockers & Known Caveats

1. **Live Transcription (`NO-GO`):** Concurrent `1080p` `30 fps` `MediaRecorder` capture (`1,316.8 MB` renderer WorkingSet / `1,940.2 MB` total) leaves `< 700 MB` under the `2 GB` gate, while Whisper WASM pads every inference window to `30 s`. Retained on post-MVP roadmap pending lighter local streaming models that meet all Phase 1B gates without cloud streaming.
2. **Tamil & Mixed Tamil-English ASR (`NO-GO`):** Whisper Base/Tiny failed accuracy/hallucination gates (`73%–129%` WER); deferred beyond the English-first Phase 6B scope.
3. **Local Generative Summarization (`NO-GO`):** Small browser ONNX generative models remain excluded due to latency/memory/faithfulness tradeoffs; Phase 6B ships `extractive-mmr` only.
4. **Low-RAM Margin During Whisper Peak:** Sequential `AiWorkloadScheduler` keeps Tesseract + Notes under `1.0 GB` total WS and Whisper renderer WS at `1,742.51 MB` (`< 2 GB`), but whole-process Chrome peaked briefly at `2,112.55 MB` WS (`1,891.13 MB` Private) on 4 WASM threads. Phase 6B should expose a low-RAM Settings fallback (`Xenova/whisper-tiny q8` at `41.60 MiB` or `numThreads: 2`).
5. **Production Cut-Seam Bug Pending Port (`focusrecorder/src/pages/Editor.jsx`):** Production `editedTimeToOriginalTime()` and `findActiveSegmentAtEditedTime()` still use closed seam bounds (`<= currentEdited + dur`) until Phase 6B ports `poc/multimodal-notes/timeline-mapper.mjs`.
6. **Pre-existing ESLint Baseline:** `npm --prefix focusrecorder run lint` currently reports `22` pre-existing errors and `1` warning (`useRecorder.js`, `Editor.jsx`, `Settings.jsx`, `videoExport.js`). Production code has not been touched yet (`git diff --stat focusrecorder/` is empty).

---

## 3. Next Steps: Scoped Phase 6B Production Integration

Detailed architecture and acceptance gates are documented in [docs/phase6a-readiness-report.md](docs/phase6a-readiness-report.md):

1. **Same-Origin Dependencies & CSP:** Bundle `tesseract.js@5.1.1` / `@huggingface/transformers@3.8.1` workers with same-origin assets (`CORP: same-origin`, COOP/COEP, strict `'self' 'wasm-unsafe-eval' blob:` CSP) and cache-on-demand / optional `whisper-base` (`q8`) + `whisper-tiny` (`q8`) fallback.
2. **IndexedDB Schema v2 (`focusrecorder/src/services/db.js`):** Add separate `ai_notes` object store (`keyPath: "recordingId"`) with cascade delete inside `deleteRecording()` to avoid re-serializing large video blobs.
3. **Shared Scheduler & Lifecycle Guards (`aiScheduler.js`, `asrWorker.js`, `ocrWorker.js`):** Enforce `maxConcurrentHeavy = 1`, explicit `worker.terminate()` between heavy stages, `AbortController` cancellation, partial result preservation, and capture/export exclusion (`useRecorder.js`, `mp4Converter.js`, `videoExport.js`).
4. **Editor Cut-Seam Fix & Side Drawer UI (`Editor.jsx`, `Library.jsx`, `Settings.jsx`):** Port `timeline-mapper.mjs`, add **AI Notes & Transcript** drawer tabs (`Multimodal Notes`, `Automatic Notes`, `AI Summary`, `Full Transcript & OCR`), clickable timestamp seeking, and provenance badges.
5. **Phase 6B E2E Regression Suite:** Verify recording, trim/split/delete, MP4 export, offline AI execution, cancellation, fault recovery, zero external requests, clean Vite build, and zero new ESLint issues.
