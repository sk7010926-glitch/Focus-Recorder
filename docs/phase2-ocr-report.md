# Phase 2 Isolated Browser-Local OCR Evaluation Report

**Decision:** **CONDITIONAL GO** (viable for asynchronous, settled-frame indexing of English presentations, documents, and code editors under FocusRecorder's existing browser-local zero-cost COOP/COEP architecture, subject to documented dense-page latency and raw code punctuation caveats).

**Isolation & Roadmap Guarantee:** Production application code in `focusrecorder/` remains completely unchanged. All Phase 1A (`docs/phase1a-approval-report.md` — **CONDITIONAL GO** for English recorded transcription, Tamil deferred **NO-GO**) and Phase 1B (`docs/phase1b-live-transcription-report.md` — checkpointed **NO-GO**, retained on the project roadmap) evidence, thresholds, and artifacts remain intact.

---

## 1. Implementation Summary (`poc/ocr/`)

- `poc/ocr/ocr-metrics.mjs` & `poc/ocr/ocr-metrics.test.mjs`: Character Error Rate (`cer`), code-symbol-preserving `codeWer`, and prose `wer` reused from `poc/transcription/metrics.mjs`.
- `poc/ocr/ocr-pipeline.mjs` & `poc/ocr/ocr-pipeline.test.mjs`:
  - **Duplicate-frame detection (`computeFrameSignature`, `compareFrameSignatures`):** `32×18` block-averaged luminance signature combining global MAD (`<= 3.0`) and changed-cell ratio (`< 0.006` at `>= 12` luma delta) to skip static holds while triggering immediately on single-line updates and slide cuts.
  - **Canvas preprocessing (`preprocessRgbaInPlace`, `preprocessFrameCanvas`, `resolvePreprocessScale`):** Auto-detects dark themes (`meanLuma < 115`), inverts luminance for dark-on-light LSTM recognition, applies guarded intensity contrast stretching (`0.05%–99.95%` tails clamped to `low <= 85`, `high >= 170` so sparse ink `< 0.5%` on multi-tone light UIs is never crushed), and scales `720p` (`2×`) or explicit `1080p` small-text boost (`2×`) while keeping `4K` capped at `1×`.
  - **Monotonic spans & timeline alignment:** `buildOcrSegments`, `verifySegmentTimestamps`, and reused `mapTranscriptToEditedTimeline` from `poc/transcription/pipeline-guards.mjs`.
- `poc/ocr/index.html`, `poc/ocr/ocr-app.mjs`, `poc/ocr/server.mjs`, `poc/ocr/start.ps1`: Interactive browser harness and `127.0.0.1` HTTP server with `COOP: same-origin`, `COEP: require-corp`, `CORP: cross-origin`, and `206 Partial Content` byte-range support for accurate HTML5 `<video>` seeking.
- `poc/ocr/run-phase2-ocr.mjs`: Automated Chrome (`Tesseract.js@5.1.1`, `eng` traineddata) + FFmpeg VP9 WebM benchmark and verification runner writing `poc/ocr/results/phase2-ocr-audit.json`.

---

## 2. Measured Results vs Acceptance Criteria (`docs/phase2-ocr-plan.md`)

All measurements below were recorded on Windows (`win32`, Node `v24.18.0`, installed Chrome headless, `crossOriginIsolated: true`) on `2026-12-23T03:15:52.261Z`.

### 2.1 Slides, Documents, Code Editors & Blank Frames (`1920×1080`)

| Scenario | Preprocess | Dedup | Sampled / OCR Frames | Skip Rate | CER | WER | Code WER | Avg OCR / Unique Frame | Total Wall / RTF | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Slides (`44 s`, 4 slides × 11 s)** | Yes (`1×`) | Yes | 44 / 4 | **90.91%** | **2.44%** | **0.74%** | 8.61% | **1034.2 ms** | 6.94 s / **0.158** | **PASS** |
| **Document (`4 s`, 3 dense paragraphs)** | Yes (`1×`) | Yes | 2 / 1 | 50.0% | **0.00%** | **0.00%** | 0.00% | **3627.5 ms** | 3.89 s / 0.973* | **CER/WER PASS; Latency >2 s** |
| **Code Light (`4 s`, 22 px JS)** | No (`1×`) | Yes | 2 / 1 | 50.0% | 2.16% | 6.98% | 7.29% | 2327.2 ms | 2.45 s / 0.613* | Baseline |
| **Code Light (`4 s`, 22 px JS)** | Yes (`1×`) | Yes | 2 / 1 | 50.0% | **1.62%** | **6.98%** | **5.21%** | 2082.1 ms | 2.33 s / 0.582* | **CER/WER PASS (~2.08 s/f)** |
| **Code Dark (`4 s`, 22 px VS Code dark)** | No (`1×`) | Yes | 2 / 1 | 50.0% | 1.08% | 4.65% | 3.13% | 3104.6 ms | 3.19 s / 0.797* | Baseline |
| **Code Dark (`4 s`, 22 px VS Code dark)** | Yes (Invert, `1×`) | Yes | 2 / 1 | 50.0% | **1.08%** | **6.98%** | **3.13%** | **1849.2 ms** | 2.20 s / 0.551* | **PASS (40.4% faster than raw)** |
| **Blank Dark Screen (`4 s`)** | Yes | Yes | 4 / 1 | 75.0% | n/a | n/a | n/a | 165.9 ms | 0.39 s / 0.097 | **PASS (`0` segments)** |

\* Single-frame `4 s` synthetic clips report `totalWall / 4 s > 0.5` because there is only one `4 s` hold; sustained `RTF < 0.5` requires average static intervals of `>= 8–10 s` (matching `slides_1080p` at `RTF 0.158`).

**Per-Slide Transition Breakdown (`slides_1080p`):**
- Slide 1 (`0 s`): matched `0 s` (`delta 0.000 s`), CER `2.85%`, WER `2.86%`
- Slide 2 (`11 s`): matched `11 s` (`delta 0.000 s`), CER `2.38%`, WER `0.00%`
- Slide 3 (`22 s`): matched `22 s` (`delta 0.000 s`), CER `2.29%`, WER `0.00%`
- Slide 4 (`33 s`): matched `33 s` (`delta 0.000 s`), CER `2.31%`, WER `0.00%`
- **Missed transitions:** `0 / 4` (**0%**); **Transitions within ±1.0 s:** `4 / 4` (**100%**).

### 2.2 Small UI Text (`1920×1080`, 10 px / 11 px / 12 px)

| Font Size | Mode | CER | WER | Code WER | Avg OCR / Frame | Gate (`CER <= 20%`, `WER <= 35%`, `<= 3.0 s` upscaled) |
| --- | --- | --- | --- | --- | --- | --- |
| **10 px** | Raw (`1×`) | 8.59% | **42.86%** | 40.00% | 441.3 ms | **FAIL (raw WER > 35%)** |
| **10 px** | Preprocessed (`2×` upscale) | **0.00%** | **0.00%** | **0.00%** | **1695.7 ms** | **PASS** |
| **11 px** | Raw (`1×`) | 3.07% | 9.52% | 12.00% | 727.9 ms | PASS |
| **11 px** | Preprocessed (`2×` upscale) | **0.61%** | **4.76%** | **4.00%** | **1877.6 ms** | **PASS** |
| **12 px** | Raw (`1×`) | **0.00%** | **0.00%** | **0.00%** | **899.6 ms** | **PASS** |
| **12 px** | Preprocessed (`2×` upscale) | 0.61% | 4.76% | 4.00% | 1750.7 ms | PASS (`UI` -> `Ul`) |

### 2.3 Varied Capture Resolutions (`720p`, `1080p`, `4K`)

| Resolution | Dimensions | Mode | CER | WER | Code WER | Avg OCR / Frame | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **720p** | 1280×720 | Raw (`1×`) | 0.66% | 0.00% | 4.76% | 718.7 ms | Clean headings/body already accurate at `1×` |
| **720p** | 1280×720 | Preprocessed (`2×`) | 0.66% | 0.00% | 4.76% | 958.2 ms | Maintains accuracy under `1.0 s/frame` |
| **1080p** | 1920×1080 | Preprocessed (`1×`) | 0.65% | 0.00% | 4.76% | 900.2 ms | Fastest accuracy/speed balance |
| **4K** | 3840×2160 | Preprocessed (`1×`) | 0.65% | 0.00% | 4.76% | **1890.1 ms** | `2.1×` slower per frame than `1080p` (`0.794` 3s single-frame RTF) |

---

## 3. Timestamps, Seek Mapping, Memory, Caching & Privacy

- **Timestamp Validity:** `timestampValid: true` across **100%** of runs (all spans finite, monotonic, within `[0, duration]`).
- **Edited-Video Seek Mapping (`Editor.jsx` clips `[{3, 18}, {25, 40}]` on `slides_1080p`):**
  - Mapped all 4 slide segments (`seekOrigTime`: `[3, 11, 25, 33]`; `seekEditedTime`: `[0, 8, 15, 23]`).
  - Verified actual Chrome `<video>.currentTime` seek precision across all 4 targets: **`maxSeekErrorSec: 0.000 s`** (`4/4` exact).
- **Windows Chrome Memory (`Win32_Process`, 10 processes across browser, renderer, GPU, utility):**
  - Baseline: Total WS `741.08 MB` (Private `443.32 MB`), Renderer WS `293.64 MB`
  - After Worker Init: Total WS `801.32 MB` (Private `498.81 MB`), Renderer WS `443.99 MB`
  - **Peak During OCR:** Total WS **`1273.26 MB`** (Private `881.48 MB`), Renderer WS **`714.50 MB`** — satisfies **≤ 1.0 GB renderer** and **≤ 1.5 GB total Chrome** limits.
  - **After `worker.terminate()`:** Total WS dropped to **`961.12 MB`** (**-312.14 MB**), Total Private dropped to **`535.77 MB`** (**-345.71 MB**), and the active renderer PID dropped from `486.96 MB` WS (`422.44 MB` Private) to `246.36 MB` WS (`148.68 MB` Private).
- **COOP/COEP, Warm Caching & Network Privacy:**
  - `crossOriginIsolated: true` verified under `COOP: same-origin` + `COEP: require-corp` + `CORP: cross-origin`.
  - Cold session: `25` tracked page requests, **`0` non-GET** requests (`workerInitMs = 14,283.6 ms` downloading/initializing worker + WASM + IndexedDB `eng.traineddata`). Note: Chrome DevTools Page Network tracks page-level external fetches (`tesseract.min.js`, `9,156 B`), while worker-context fetches persist `eng.traineddata` into `keyval-store` IndexedDB (`cacheMethod: 'write'`).
  - Warm Chrome restart (fresh browser process on persistent profile): **`0` non-GET** requests, **`externalWireBytes: 0`** (`tesseract.min.js` `fromDiskCache: true`), `indexedDbDatabases: [{ name: "keyval-store", version: 1 }]`, **`workerInitMs = 666.1 ms`** (~21.4× faster initialization), and **`0.00%` CER** on warm document verification.

---

## 4. Documented Limitations & Integration Risks

1. **Dense Multi-Paragraph Pages & Rapid Scene Changes:** While standard slides and dark code finish in `1.03–1.85 s/frame`, a dense 130-word serif document took `3.63 s/frame`, `code_light` took `2.08 s/frame`, and `4K` took `1.89 s/frame`. Continuous sub-3 s content churn would exceed `RTF < 0.5`; production integration must run OCR **post-recording** (or idle-queued in a single cancellable worker) on settled keyframes rather than blocking live capture.
2. **Code Punctuation & Glyph Substitutions:** Despite low `CER` (`1.08%–1.62%`) and `codeWer` (`3.13%–5.21%`), Tesseract occasionally confuses `0` with `©`/`@`, `}` with `I`/`J`, or drops subtle spacing/casing (`offset` vs `Offset`). Extracted code text is suitable for **full-text search, chapter detection, and slide indexing**, not verbatim error-free copy-paste without user review.
3. **2× Upscaling Trade-off:** `2×` upscaling (`3840×2160` intermediate canvas) is required to rescue `10 px` UI text (`42.86%` WER -> `0.00%` WER), but nearly triples per-frame OCR latency (`441 ms` -> `1696 ms`) and caused one `I` -> `l` glyph slip on `12 px` (`"UI"` -> `"Ul"`). Keep `2×` boost auto-enabled only for `720p` or opt-in small-text inspection.
4. **Asset Self-Hosting for Production:** PoC loads `tesseract.js` / `tesseract.js-core` from `cdn.jsdelivr.net` and `eng.traineddata` from `tessdata.projectnaptha.com`. Before FocusRecorder production integration, verify CSP rules and self-host or pin CORS/CORP-verified assets if strict offline bundling is required.
5. **Test Corpus Scope:** Measured evidence uses deterministic HTML/CSS-rendered `libvpx` WebM fixtures across desktop UI/slide/document/code layouts; motion-blurred video, skewed camera feeds, webcam overlays, and non-English scripts are out of scope.

---

## 5. Phase 2 Decision: **CONDITIONAL GO**

Tesseract.js (`v5.1.1` English WASM + IndexedDB caching + `32×18` luma deduplication + dark-theme inversion & tail-guarded contrast preprocessing) meets Phase 2 accuracy, deduplication (`90.91%`), seek (`0.000 s` error), memory (`1.24 GiB` peak total WS / `714.5 MB` renderer), COOP/COEP compatibility, and zero-byte warm-restart privacy requirements.

Proceeding to production integration should remain scoped to **post-recording / background settled-frame OCR indexing** with user-toggleable small-text upscaling, clear copy-paste caveats on code snippets, and self-hosted WASM/traineddata bundling.
