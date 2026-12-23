# Phase 2 Plan & Acceptance Criteria — Isolated Browser-Local OCR PoC

**Status:** Pre-benchmark specification (production code in `focusrecorder/` remains untouched; Phase 1A recorded English transcription is **CONDITIONAL GO**; Phase 1B live transcription is checkpointed **NO-GO** on the project roadmap).

---

## 1. Architecture Alignment (Reusing Existing FocusRecorder & PoC Components)

- **Browser-local & zero-cost:** Run `Tesseract.js` (`eng` language data) locally in its Web Worker inside Chrome under FocusRecorder's production headers (`Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`).
- **Frame extraction & preprocessing (`poc/ocr/ocr-pipeline.mjs`):**
  1. Seek an off-screen HTML `<video>` element across recorded media (WebM/MP4) at configurable sampling intervals (default `1.0 s`, or `0.5 s` / keyframe timestamps).
  2. Compute a lightweight downscaled grayscale perceptual/difference hash (`32×18` luma grid + mean absolute pixel diff & changed-block ratio) to **deduplicate static frames** before running OCR.
  3. Preprocess unique frames on an off-screen canvas:
     - **Dark-theme detection & inversion:** Compute mean luminance; when background is dark (`meanLuma < 110`), invert RGB (`255 - c`) so Tesseract receives dark-on-light text.
     - **Upscaling & contrast normalization:** Upscale low-resolution (`720p`) or small-text frames (`1.5×–2.0×` capped to safe max dimension) with contrast stretch / unsharp grayscale enhancement before `worker.recognize()`.
- **Component reuse:**
  - Reuse `tokens()` and `wer()` from `poc/transcription/metrics.mjs` for prose WER, paired with `cer()` and code-preserving normalization in `poc/ocr/ocr-metrics.mjs`.
  - Reuse `normalizeActiveSegments`, `originalTimeToEditedTime`, `editedTimeToOriginalTime`, and `mapTranscriptToEditedTimeline` from `poc/transcription/pipeline-guards.mjs` to validate OCR seek mapping on trimmed/edited videos.

---

## 2. Measurable Acceptance Criteria (Defined Before Benchmarking)

| Gate | Metric & Threshold | Scope |
| --- | --- | --- |
| **1. Slides & Documents Accuracy** | **CER ≤ 10%**, **WER ≤ 20%** | Legible presentation slides & document pages (≥ 14 px text at 1080p) |
| **2. Code Editor Accuracy** | **CER ≤ 15%**, **WER ≤ 30%** | Light & dark theme code editors (monospace syntax, indentation, symbols) |
| **3. Small Text & Multi-Resolution** | **CER ≤ 20%**, **WER ≤ 35%** at 1080p 10–12 px; report `720p`, `1080p`, `4K` | Small UI/code text (10–12 px) and 720p / 1080p / 4K (`3840×2160`) captures |
| **4. Processing Latency** | **≤ 2.0 s** per unique 1080p frame (≤ 3.0 s with upscale); **sampling RTF < 0.5** | Per-frame `recognize()` time and end-to-end video OCR time / video duration |
| **5. Duplicate-Frame Detection** | **≥ 90% skip rate** on static intervals; **0%** missed visual transitions | Repeated identical/cursor-jitter frames vs actual slide/code changes |
| **6. Timestamp Correctness & Seek Mapping** | **100%** finite/monotonic within `[0, dur + 0.5 s]`; **≥ 95%** within **±1.0 s** of transition; **0.000 s** `Editor.jsx` seek error | Original video timeline and `Editor.jsx` trimmed/edited segment mapping |
| **7. Memory & Worker Cleanup** | Peak **≤ 1.0 GB** renderer WS and **≤ 1.5 GB** total Chrome WS (inside ≤ 2 GB limit); clean reclamation after `worker.terminate()` | `Win32_Process` WorkingSet & Private memory across full OCR pipeline |
| **8. Local Processing, Cache & Privacy** | **COOP/COEP** compatible; **0 non-GET** requests; **0** external bytes on warm restart | Browser-local execution, `eng.traineddata` persistence, CDP network audit |

---

## 3. Automated Benchmark Matrix (`poc/ocr/run-phase2-ocr.mjs`)

Construct deterministic synthetic screen-recording WebM videos (using FFmpeg + headless Chrome canvas/DOM rendering of known ground-truth text) covering:
1. **Slides (1080p, light theme, multi-slide transitions with static holds)** — tests slide CER/WER, dedup skip rate, and ±1.0 s transition timestamps.
2. **Documents (1080p, dense paragraphs & headings)** — tests prose CER/WER.
3. **Code Editor — Light Theme & Dark Theme (1080p, VS Code-style syntax, braces, camelCase, comments)** — tests dark-theme inversion preprocessing & code CER/WER.
4. **Small Text (1080p with 10 px / 11 px / 12 px text)** — compares raw vs upscaled/contrast preprocessing.
5. **Varied Resolutions (`720p` 1280×720, `1080p` 1920×1080, `4K` 3840×2160)** — measures resolution impact on CER, WER, latency, and memory.
6. **Edited-video seek mapping & blank/static-video edge case** — validates `pipeline-guards.mjs` seek mapping on `<video>` and graceful handling of blank/text-free frames.
7. **Warm restart cache reuse & CDP privacy audit** — verifies persistent caching of Tesseract WASM + `eng.traineddata` across browser restart.
