# Phase 6A Pre-Integration Readiness & Phase 6B Integration Plan

**Overall Readiness Decision:** **GO to Scoped Phase 6B Integration** for the five passing post-recording AI features (**Recorded Transcription [English]**, **OCR**, **AI Summary**, **Automatic Notes**, and **Timestamp-Based Multimodal Notes**), mediated by the verified shared sequential `AiWorkloadScheduler`. **Live Transcription remains NO-GO** and **Tamil ASR / Generative LLMs remain excluded**.

**Isolation Guarantee:** No production files in `focusrecorder/` were modified during Phase 6A (`git diff --stat focusrecorder/` is empty).

---

## 1. Production Architecture Audit & Baseline Regression Status

Audited `focusrecorder/` (`package.json`, `vite.config.js`, `vercel.json`, `index.html`, `src/App.jsx`, `src/services/db.js`, `src/hooks/useRecorder.js`, `src/utils/mp4Converter.js`, `src/pages/Library.jsx`, `src/pages/Editor.jsx`):

- **COOP / COEP Headers (`vite.config.js`, `vercel.json`):** `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` are already active in Vite dev, preview, and Vercel production configs (`crossOriginIsolated: true`).
- **Storage Constraint (`src/services/db.js`):** IndexedDB `focusrecorder` (`version: 1`) currently has a single `recordings` object store holding large video `Blob`s inline. Updating recording entries directly for AI metadata would re-serialize large video blobs. **Phase 6B plan:** Bump IndexedDB to `version: 2` with a separate `ai_notes` object store (`keyPath: "recordingId"`) and cascade delete inside `deleteRecording(id)`.
- **Capture & FFmpeg Coexistence (`src/hooks/useRecorder.js`, `src/utils/mp4Converter.js`):** `1080p` `MediaRecorder` holds `~1.32 GB` renderer WorkingSet (`~1.94 GB` total Chrome), and `mp4Converter.js` keeps a persistent `@ffmpeg/ffmpeg` WASM core instance loaded in memory. Therefore, heavy AI workers MUST yield whenever `MediaRecorder` capture or FFmpeg/WebCodecs export is active.
- **Cut-Seam Seek Defect (`src/pages/Editor.jsx`, lines 87–113):** Both `editedTimeToOriginalTime()` and `findActiveSegmentAtEditedTime()` use closed `<= currentEdited + dur` bounds, resolving gap cut seams to the deleted end frame (`c1.endTime`) rather than `c2.startTime`. Verified fix ready in `poc/multimodal-notes/timeline-mapper.mjs`.
- **Baseline Production Check Status (Pre-Phase 6B):**
  - `npm --prefix focusrecorder run build`: **PASS** (`1.56 s`, zero build errors).
  - `npm --prefix focusrecorder run lint`: **22 pre-existing errors / 1 warning** across `useRecorder.js` (9), `Editor.jsx` (2), `Settings.jsx` (1), and `videoExport.js` (11). Phase 6B work must keep new AI files lint-clean without introducing regressions.

---

## 2. Blocker Resolution Summary

| Phase / Blocker | Status | Phase 6A Resolution & Measured Evidence |
| --- | --- | --- |
| **Phase 1A: Renderer memory retention (`1,370 MB` after `dispose()`) & Worker concurrency** | **RESOLVED** | Isolated `AiWorkloadScheduler` (`poc/integration-readiness/ai-scheduler.mjs`) enforces `maxConcurrentHeavy = 1` + mandatory `worker.terminate()` between Whisper ASR and Tesseract OCR. Whisper peaked at `2,112.55 MB` total WS (`1,742.51 MB` renderer WS), then dropped **`-1,281.7 MB`** to `837.27 MB` total WS (`467.18 MB` renderer WS) before OCR started (`961.27 MB` after OCR terminate). |
| **Phase 1A & Phase 2: Offline execution blocked by CDN ESM/WASM/traineddata URLs & CSP** | **RESOLVED** | Staged 15 same-origin files (`115.58 MiB` total, largest single file **`51.22 MiB`** < 100 MB Vercel file ceiling) served with `CORP: same-origin`, `COOP/COEP`, and strict CSP (`script-src 'self' 'wasm-unsafe-eval'`, zero `'unsafe-inline'` scripts). Verified **`0` CSP violations**, **`0` external requests**, and **`ok: true` (`100%` fact coverage)** under complete non-localhost offline route blocking. |
| **Phase 1A & Phase 5: Cut-seam seek & contiguous split bug (`pipeline-guards.mjs` / `Editor.jsx`)** | **RESOLVED (PoC)** | `timeline-mapper.mjs` half-open seam bias + `coalesceAdjacentClips` + `split_gap` slices achieved **`0.000 s`** round-trip and `<video>.currentTime` seek error across 19/19 items on `e2e-session-1080p.webm`. Ready to port to `Editor.jsx` in Phase 6B. |
| **Phase 4: Chained duplicate merge span drift (`2,699.5 s`)** | **RESOLVED** | `prepareNoteUnits(..., { maxMergeSpanSec: 120 })` capped 45-min long recording merge spans at `<= 112 s` (`0.0%` redundancy). |
| **Phase 1A: Tamil / Mixed Tamil-English ASR (73%–129% WER)** | **DEFERRED (NO-GO)** | Preserved explicitly as English-only (`CONDITIONAL GO`) for Phase 6B; multi-lingual ASR deferred until a small-footprint Tamil ONNX model passes Phase 1A WER/RTF/RAM gates. |
| **Phase 1B: Live Transcription** | **UNRESOLVED (NO-GO)** | Re-evaluated below against Phase 1B profiling/optimization telemetry; remains **NO-GO** for Phase 6B. |
| **Phase 3: Local Generative Summarization (`flan-t5-small`, `distilbart`, `Qwen2.5-0.5B`)** | **UNRESOLVED (NO-GO)** | Excluded permanently in favor of `extractive-mmr` (`0%` hallucinations, `0 MB` extra download). |

---

## 3. Re-Evaluation of Live Transcription (`NO-GO` Preserved)

Re-evaluating all recorded Phase 1B profiling & 10-minute evidence (`docs/phase1b-live-transcription-report.md`) against unchanged Phase 1B thresholds (`English WER <= 25%`, `maxDelay <= 3.5 s`, `sustained RTF <= 0.5 / < 1.0`, `peakMemory <= 2 GB`, `timestamps >= 90% within 2 s`):
- **Architectural Bottleneck:** Chrome `1080p` `30 fps` `MediaRecorder` capture alone consumes `1,316.8 MB` renderer WS (`1,940.2 MB` total WS), leaving <700 MB headroom under the 2 GB gate, while Whisper WASM pads every inference input to 30 s (~`1.9 s` base latency on `Base q8`, ~`1.0 s` on `Tiny q8` at 4 threads).
- **Measured Result on Optimized Configurations:**
  - `Base q8` (`4t`): Reached `6.7%` WER and `0.487` RTF over 10 min, but missed short-clip gates (`29.9%` WER, `3.67 s` partial delay, `84.6%` boundary accuracy) and peaked at **`2,647–3,686 MB` renderer WS (`3,321–4,332 MB` total)** short-clip and **`2,801.1 MB` renderer (`3,471.6 MB` total)** at 10 min.
  - `Tiny q8` (`4t`): Passed short clips (`2.3–14.4%` WER, `<=1.85 s` partial, `96.2%` boundary accuracy) but still exceeded 2 GB peak (`2,147–2,289 MB` renderer / `2,788–2,951 MB` total) and hit a `17.57 s` repetition loop (`42.9%` WER) during the 10-minute test.
- **Alternative Local Options Considered:** Chrome Web Speech API violates the browser-local zero-cloud requirement (streams audio to remote servers); smaller unbenchmarked CTC/Moonshine ONNX models have not passed FocusRecorder accuracy/RAM gates. **Decision: Live Transcription remains NO-GO** and is NOT enabled in Phase 6B (kept on post-MVP roadmap).

---

## 4. End-to-End Post-Recording Pipeline Validation (`poc/integration-readiness/results/phase6a-e2e-audit.json`)

Tested on a real `37.76 s` `1920×1080` audiovisual VP9+Opus WebM (`e2e-session-1080p.webm`, real LibriSpeech English speech `english-human-1.wav` + 4 light/dark/code/prose slides) inside headless Chrome (`2026-12-23T05:36:21.896Z`) under `crossOriginIsolated: true` + strict `'self'` CSP:

| Stage / Check | Measured Evidence | Target / Status |
| --- | --- | --- |
| **End-to-End Runtime** | **`27.03 s`** cold same-origin (`asr: 15.64 s`, `ocr: 8.69 s`, `synthesis: 2.70 s` incl. `<video>` seek/metrics); **`14.75 s`** on offline warm restart (`sampleInterval: 2 s`) | **PASS** |
| **Recorded Speech ASR (`Base q8` 4t Worker)** | **`6.19%` WER**, `9` valid chunks (`load: 2.57 s`, `infer: 10.07 s` = **0.267 RTF**), `worker.terminate()` cleanly reclaimed >1.28 GB | **PASS** (`<= 25% WER`, `<= 2.0 RTF`) |
| **Settled-Frame OCR (`Tesseract 5.1.1`)** | `38` sampled frames -> `4` executed (**`89.47%` dedup skip**), **`2.83%` CER**, **`2.08%` WER**, `4.70 s` OCR wall time, dark-theme code captured cleanly | **PASS** (`<= 10/15% CER`) |
| **Summary + Automatic Notes + Multimodal Notes** | `8` summary bullets, `2` topics / `19` multimodal items (`6` spoken, `13` visual), **`0.0%` hallucinations**, **`100%` grounding, citation support, provenance consistency, and golden fact coverage** (`+25%` beyond flat summary), `15.84 s` max span | **PASS** |
| **Edited Timeline & Real `<video>` Navigation** | Across clips `[3..16] + [16..24] (contiguous split) + [28..37]` (`[24..28]` deleted): `partial`, `active`, and `split_gap` mapped `19/19` items with **`0.000 s` `maxVideoSeekErrorSec`** & **`0.000 s` `maxRoundTripErrorSec`** | **PASS** |
| **Peak Chrome Memory (`Win32_Process`)** | Baseline `610.29 MB` total (`284.72 MB` renderer) -> ASR peak **`2,112.55 MB` total (`1,742.51 MB` renderer)** -> post-ASR drop **`837.27 MB`** -> OCR/Notes plateau **`952.50–975.64 MB` total (`468.65–492.06 MB` renderer)** | **CONDITIONAL PASS** *(note 1)* |
| **Scheduler Cancellation (`AbortController`)** | Aborted mid-ASR (`1.2 s`): `status: 'cancelled'`, `recoverable: true`, `activeJobId: null`, zero wedged state | **PASS** |
| **Fault Isolation & Recovery** | Injected OCR failure: `status: 'failed'`, `failedStage: 'ocr'`, `preservedAsrChunks: 9`, queue unlocked cleanly for next job (`recoveredOk: true`) | **PASS** |
| **Strict Same-Origin CSP & Offline Audit** | **`0` CSP errors**, **`0` cold external requests**, **`0` offline external requests** (`route.abort` blocking non-localhost), `14.75 s` full E2E pass offline | **PASS** |

*Note 1 (Peak Memory Margin):* Sequential scheduling kept Tesseract+Synthesis under `1.0 GB` total WS and kept renderer WS during Whisper (`1,742.51 MB`) strictly below `2 GB`; however whole Chrome process tree peaked briefly at **`2,112.55 MB` WS** (`1,891.13 MB` Private) while Whisper `Base q8` ONNX WASM ran 4 threads. Providing a Settings toggle / low-RAM fallback to **`Xenova/whisper-tiny` (`q8`, `41.60 MiB`)** or **`numThreads: 2`** protects machines with `<= 8 GB` RAM cleanly.

---

## 5. Feature-Wise Readiness Matrix (All 6 Features)

| Feature | Final Phase 6A Verdict | Integration Scope & Conditions |
| --- | --- | --- |
| **1. Recorded Video Transcription** | **CONDITIONAL GO** | English-only (`Xenova/whisper-base q8`, 4t WASM, dedicated Web Worker + `.terminate()`). Tamil deferred. |
| **2. Live Transcription** | **NO-GO** | Excluded from Phase 6B (fails `<= 2 GB` concurrent 1080p capture gate and latency/accuracy reliability). |
| **3. OCR** | **CONDITIONAL GO** | Settled-frame post-recording (`Tesseract 5.1.1`, `32×18` dedup, dark invert + guarded stretch, opt-in `2×` small-text boost). Same-origin bundled (`12.6 MiB`). |
| **4. AI Summary** | **CONDITIONAL GO** | Deterministic `extractive-mmr` only (`0 MB` extra weights, `0%` hallucinations). Generative LLMs remain **NO-GO**. |
| **5. Automatic Notes** | **GO** | Hierarchical topics, definitions/key points/examples/syntax-preserved code snippets on English settled recordings. |
| **6. Timestamp-Based Multimodal Notes** | **GO** | Speech ↔ visual delayed alignment, numeric/OCR conflict surfacing, bounded `<= 120 s` merges, fixed cut-seam navigation (`split_gap`, contiguous splits). |

---

## 6. Recommended Phase 6B Production Integration Plan (Minimal, Safe, Reversible)

1. **Same-Origin Dependencies & Assets:**
   - Install `@huggingface/transformers` (`3.8.1`) and `tesseract.js` (`5.1.1`) in `focusrecorder/package.json` OR load clean Vite worker bundles, and host versioned assets under `focusrecorder/public/ai-assets/` (alternatively make `Whisper base q8` user-opt-in Cached-on-Demand via Cache API if keeping git/dist lightweight; keep Tesseract `12.6 MiB` bundled). Add strict `Content-Security-Policy` meta/headers compatible with `'self' 'wasm-unsafe-eval' blob:`.
2. **IndexedDB Schema v2 (`focusrecorder/src/services/db.js`):**
   - Add `ai_notes` object store (`keyPath: "recordingId"`) storing `{ recordingId, version, status, modelVersions, durationSec, asr, ocr, summary, automaticNotes, multimodalNotes, updatedAt }` separately from video `Blob`s, plus cascade cleanup in `deleteRecording()`.
3. **Shared Sequential Coordinator (`src/services/aiScheduler.js`, `src/workers/asrWorker.js`, `src/workers/ocrWorker.js`):**
   - Port `AiWorkloadScheduler` enforcing `maxConcurrentHeavy = 1`, explicit `worker.terminate()` between Whisper & Tesseract, `setCaptureOrExportActive(true)` guard inside `useRecorder.js` + `mp4Converter.js` + `videoExport.js`, `AbortController` cancel button, partial result preservation, and optional `whisper-tiny` low-RAM fallback (`Settings.jsx`).
4. **Editor Cut-Seam Fix & Side Panel UI (`Editor.jsx` + `Library.jsx`):**
   - Update `editedTimeToOriginalTime` & `findActiveSegmentAtEditedTime` in `Editor.jsx` to match half-open `[start, end)` clip seams + `coalesceAdjacentClips`.
   - Add an optional **AI Notes & Transcript** drawer in `Editor.jsx` (tabs: `Multimodal Notes` | `Automatic Notes` | `AI Summary` | `Full Transcript & OCR`), with Generate / Cancel / Progress bar, provenance badges (`[COMBINED]`, `[SPOKEN]`, `[VISUAL]`, `[CONFLICT]`), clickable timestamps calling `performSeek(seekOrigTime, seekEditedTime)`, and zero impact on recording/trim/export when unrequested or cancelled.
5. **Verification Gate for Phase 6B:**
   - Playwright E2E regression covering recording, trim/split/delete, MP4 export, AI generation, cancel, error recovery, offline reload, zero external network requests, and clean `npm run build` + `eslint` on all new/modified files.
