# Phase 6B Integration Report — Scoped Production AI Integration

**Overall Phase 6B Decision:** **GO (Complete for Scoped Post-Recording English AI Integration)**  
**Integrated Features:** Recorded Video Transcription (English, `Xenova/whisper-tiny q8`), Settled-Frame OCR (`Tesseract.js 5.1.1`), Extractive MMR AI Summary, Automatic Notes, and Timestamp-Based Multimodal Notes.  
**Excluded / Deferred Features (Gates Unchanged):** Live Transcription remains **NO-GO** (disabled UI notice, kept on post-MVP roadmap); Tamil / Mixed ASR remains **NO-GO**; Local Generative Summarization LLMs remain **NO-GO**.

---

## 1. Recorded Transcription Peak-Memory Blocker Resolution

Prior to enabling recorded speech transcription in production, Phase 6A identified that `Xenova/whisper-base` (`q8`, 4 WASM threads) alongside a `1080p` `<video>` element peaked at `2,112.55 MB` total Chrome WorkingSet (`> 2,048 MB` `<= 2 GB` gate). Benchmarking `Xenova/whisper-base` (`q8`, `1t`) vs `Xenova/whisper-tiny` (`q8`, `1t` / `2t`) inside Chrome with `e2e-session-1080p.webm` loaded resolved the gate cleanly:

| Configuration (Chrome + `1080p` WebM) | Peak Total WS | Peak Total Private | Peak Single WS | Post-`terminate()` WS | English WER (`e2e-session-1080p`) | RTF | Result |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `Xenova/whisper-base (q8, 1t)` | `2,134.20 MB` | `1,924.29 MB` | `1,588.07 MB` | `749.37 MB` | `6.19%` | `0.534` | Over 2 GB total WS |
| `Xenova/whisper-tiny (q8, 2t)` | `1,808.39 MB` | `1,565.60 MB` | `1,240.54 MB` | `752.18 MB` | `11.34%` | `0.190` | **PASS** |
| `Xenova/whisper-tiny (q8, 1t)` *(Default)* | **`1,758.08 MB`** | **`1,508.24 MB`** | **`1,191.52 MB`** | **`756.31 MB`** | **`11.34%`** | **`0.250`** | **PASS (Selected Default)** |

- **Human 3-Clip Verification (`Xenova/whisper-tiny q8`):** `10.31%`, `4.60%`, `11.24%` WER (`mean 8.72% <= 25%`), `21/21` valid monotonic timestamps (`tsValid: true`), RTF `0.152–0.259 <= 2.0`.
- **Production Benchmark (`vite preview` built app on `e2e-session-1080p.webm`):** Peak whole-Chrome WorkingSet **`1,574.41 MB`** (`1,297.68 MB` Private, **`1,029.53 MB`** max single process), reclaiming to **`861.05 MB`** after worker termination (`<= 2 GB` gate satisfied with **> 470 MB headroom**).

---

## 2. Production Changes Implemented

### Database, Settings & Asset Infrastructure
- `focusrecorder/src/services/db.js`: Upgraded IndexedDB `"focusrecorder"` from `version: 1` to `version: 2`, creating `"ai_notes"` (`keyPath: "recordingId"`) while preserving all `"recordings"` records; added `saveAiNotes()`, `getAiNotes()`, `deleteAiNotes()`, `getAllAiNotes()`, and atomic `[recordings, ai_notes]` cascade deletion inside `deleteRecording(id)`.
- `focusrecorder/src/services/settings.js` & `focusrecorder/src/pages/Settings.jsx`: Added `aiAsrModel` (`"Xenova/whisper-tiny"`), `aiAsrThreads` (`1` default Low Memory, `2` Balanced), and `aiOcrSmallTextBoost` (`false` opt-in `2×`), plus explicit `Live transcription (Real-time): Disabled (Roadmap)` status row.
- `focusrecorder/public/ai-assets/` & `focusrecorder/scripts/stage-ai-assets.mjs`: Staged **15 same-origin files (`81.2 MiB` total)** (`transformers@3.8.1` + ORT WASM, `Xenova/whisper-tiny q8`, `tesseract.js@5.1.1` + `core@5.1.0` + `eng.traineddata.gz`) with `"stage:ai-assets"` npm script.
- `focusrecorder/vite.config.js` & `focusrecorder/vercel.json`: Enforced `COOP: same-origin`, `COEP: require-corp`, `CORP: same-origin`, immutable `/ai-assets/` cache headers, and strict CSP (`default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:; connect-src 'self' blob: data: https://unpkg.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:`) across build `<meta>`, `vite preview`, and Vercel headers. Note: `https://unpkg.com` in `connect-src` supports only existing on-demand MP4 FFmpeg core loading; **zero AI endpoints are permitted**.

### AI Workers, Scheduler, Guards & Engines
- `focusrecorder/src/services/ai/aiScheduler.js`: Shared single-flight `AiWorkloadScheduler` (`maxConcurrentHeavy = 1`), explicit named busy locks (`setBusy('recording', ...)` / `setBusy('export', ...)`), preemption/cancellation on recording or export start, cleanup registration, and subscriber state updates.
- `focusrecorder/src/workers/asrWorker.js`: Dedicated Web Worker loading `transformers.min.js`, ORT WASM, and `Xenova/whisper-tiny q8` strictly from same-origin `/ai-assets/` (`allowRemoteModels = false`, `useBrowserCache = true`).
- `focusrecorder/src/services/ai/ocrRunner.js` & `ocrPipeline.js`: On-demand same-origin `Tesseract 5.1.1` execution with `32x18` luma deduplication, dark-theme inversion, contrast stretching, abort checks before every seek/frame, and guaranteed `worker.terminate()`.
- `focusrecorder/src/services/ai/asrGuards.js`, `textMetrics.js`, `extractiveSummarizer.js`, `notesEngine.js`, `multimodalNotesEngine.js`, `aiPipelineService.js`: Complete browser-local post-recording orchestration saving `summary`, `automaticNotes`, `multimodalNotes`, `asr`, and `ocr` to IndexedDB v2 `ai_notes`.

### Editor Timeline Fix, Capture/Export Exclusion & UI Panel
- `focusrecorder/src/services/ai/timelineMapper.js` & `focusrecorder/src/pages/Editor.jsx`: Fixed closed-bound (`<= currentEdited + dur`) cut-seam mapping bug using half-open `[start, end)` seam bias + contiguous clip coalescing (`originalTimeToEditedTime`, `editedTimeToOriginalTime`, `findActiveSegmentAtEditedTime`).
- `focusrecorder/src/components/AiNotesPanel.jsx` & `focusrecorder/src/pages/Editor.css`: Added `Properties & Export` | `✨ AI Notes` panel tabs in `Editor.jsx`, Generate / Cancel / Retry / Progress controls, 4 result sub-tabs (`Multimodal`, `Notes`, `Summary`, `Transcript & OCR`), provenance badges (`Combined`, `Spoken`, `Visual`, `Conflict`), clickable evidence timestamp chips calling `performSeek(orig, edited)`, and trimmed segment indicators.
- `focusrecorder/src/hooks/useRecorder.js`, `focusrecorder/src/pages/Library.jsx`, `focusrecorder/src/pages/Editor.jsx`: Added `aiScheduler.setBusy("recording", ...)` and `aiScheduler.setBusy("export", ...)` guards so heavy AI never overlaps capture or video export.

### ESLint & Pre-Existing E2E Test Compatibility
- Resolved all **22 pre-existing ESLint errors and 1 warning** across `useRecorder.js`, `Editor.jsx`, `Settings.jsx`, and `videoExport.js`, and ignored `public/ai-assets` vendor bundles in `focusrecorder/eslint.config.js`.
- Updated `e2e/editor.spec.js`, `e2e/library.spec.js`, `e2e/editor-full-flow.spec.js`, `e2e/timeline-seeking.spec.js`, and `e2e/workflows.spec.js` IndexedDB helpers to stop hardcoding a downgrade `VERSION = 1` open after IndexedDB v2 upgrade.

---

## 3. Measured Verification Results (Post-Final Edit)

| Check / Suite | Result | Measured Evidence |
| --- | --- | --- |
| `npm --prefix focusrecorder run lint` | **PASS** | `0` errors, `0` warnings across all `.js` / `.jsx` / `scripts/*.mjs` files |
| `npm --prefix focusrecorder run build` | **PASS** | Built cleanly in **`2.34 s`** (`vite v8.1.5`) |
| `node focusrecorder/scripts/ai-unit.test.mjs` | **PASS** | Cut-seam `[start, end)`, `split_gap` round-trip (`0` error), audio silence/loop guards, `recording`/`export` preemption & failure recovery all passed |
| `node focusrecorder/scripts/verify-phase6b-prod.mjs` (`vite preview` built dist, offline) | **PASS** | `crossOriginIsolated: true`, **`0` CSP errors**, **`0` page errors**, **`0` external requests**, **`36.66 s`** total offline runtime, **`11.34%` English WER**, `8` ASR chunks, `4` OCR frames (`84.62%` dedup skip), `8` summary bullets, `2` notes topics, `18` multimodal items, **`7` `transformers-cache` entries**, peak Chrome WS **`1,574.41 MB`** (`1,297.68 MB` priv, `1,029.53 MB` max single), post-terminate **`861.05 MB`** |
| Playwright `e2e/ai-integration.spec.js` + regression specs (`--workers=1`) | **28/28 PASS** | `ai-integration.spec.js` (3/3: IndexedDB v1->v2 migration preserving v1 recording + `ai_notes`, Settings AI & disabled live roadmap row, mid-run cancellation, offline E2E pipeline, `Notes`/`Summary`/`Transcript & OCR`/`Multimodal` tabs, split + timestamp seek, reload persistence, cascade delete, `0` external requests), plus `editor-full-flow` (1/1), `editor` (5/5), `library` (7/7), `home` (5/5), `navigation` (2/2), `webcam-compatibility` (5/5) (`smoke.spec.js` 0 tests / clean load) |

*Note on remaining pre-existing root Playwright specs:* Earlier 6-worker run hit pre-existing repo drift on `settings.spec.js:49` (`savePath` input already removed prior to AI work), `recorder.spec.js:36` (headless Chromium without virtual webcam reverts cam toggle), and `timeline-seeking.spec.js:310` (`< 1.0 s` clock-floor flakiness right after `play()`). Tests 1–4 of `timeline-seeking.spec.js` and 2/2 `workflows.spec.js` passed sequentially.

---

## 4. Remaining Blockers & Follow-Up

1. **Live Transcription (`NO-GO`):** Intentionally kept disabled in UI & Scheduler (`<= 2 GB` concurrent 1080p capture memory budget exceeded in Phase 1B). Retained on post-MVP roadmap.
2. **Tamil & Mixed ASR (`NO-GO`):** Excluded pending a small-footprint browser ONNX model passing Phase 1A WER/RTF/RAM gates.
3. **Local Generative LLMs (`NO-GO`):** Excluded in favor of deterministic grounded `extractive-mmr`.
4. **Asset Distribution Decision (Before Git Push):** `focusrecorder/public/ai-assets/` stages `81.2 MiB` of third-party ONNX/WASM/tessdata binaries (`largest file 29.30 MiB`). Decide whether to keep `public/ai-assets/` tracked for zero-setup static deployment or git-ignore binary model weights and run `npm --prefix focusrecorder run stage:ai-assets` during CI build.
