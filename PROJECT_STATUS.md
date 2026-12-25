# FocusRecorder AI — Project Status (V1 Released)

**Production URL:** https://focus-recorder-theta.vercel.app/  
**Release Branch:** `main` (V1 feature merge commit `a536750d479ffd27521198977ef14e5fe7fecebd`, Vercel Production Deployment `8837634267`)  
**V1 Status:** **LIVE & VERIFIED (`CONDITIONAL GO — Chrome-First`)** — All five post-recording English AI features (**Recorded Transcription**, **Settled-Frame OCR**, **Extractive MMR Summary**, **Automatic Notes**, and **Timestamp-Based Multimodal Notes**) are live, verified end-to-end on Vercel production with strict security headers, same-origin AI assets, IndexedDB v1→v2 compatibility, offline caching, and `<= 2 GB` Chrome memory ceilings. **Live Transcription (`NO-GO`) remains disabled and preserved on the roadmap.**

---

## 1. Live Production Verification Summary (`https://focus-recorder-theta.vercel.app/`)

| Check | Status | Measured Live Result |
| --- | --- | --- |
| **Vercel Build & Hosting** | **PASS** | Deployment `8837634267` (`state: success`), clean `npm ci` + `prebuild` (`15` SHA-256 verified AI binaries, `81.20 MiB`) + `vite build` |
| **HTTP Security & Asset Headers** | **PASS** | HTTP `200` across `/`, `/editor`, and all `/ai-assets/*` routes with `COOP: same-origin`, `COEP: require-corp`, `CORP: same-origin`, active `Content-Security-Policy`, and `immutable` edge caching; **`crossOriginIsolated: true`** |
| **IndexedDB v1 → v2 & App Routes** | **PASS** | Pre-seeded legacy `v1` recording preserved cleanly after `/library` v2 upgrade; `/recorder` (`Ready to Record`), `/settings` (`Disabled (Roadmap)` for Live Transcription), and `Editor` `Split` + timestamp seek (`30 s`) verified live |
| **Live AI Pipeline, Caching & Privacy** | **PASS** | Cold CDN download + full ASR/OCR/Notes/Multimodal run on `37.76 s` `1080p` WebM completed in `122.77 s` (`0` CSP errors, `0` page errors, **`0` external requests**); `18` cards persisted after reload; `transformers-cache` active |
| **Isolated Chrome Memory Ceiling** | **PASS** | Peak Chrome WorkingSet **`1,691.34 MB`** (`1,129.32 MB` renderer), reclaiming to **`994.05 MB`** total WS (`374.09 MB` renderer) after `worker.terminate()` (`<= 2 GB` gate satisfied) |

---

## 2. Phase History & Feature Gates

| Phase / Feature | Gate | Verified Scope & Reference |
| --- | --- | --- |
| **Phase 0–1A: Recorded English Transcription** | **CONDITIONAL GO** *(Live)* | `Xenova/whisper-tiny` (`q8`, `1t`, Worker + `.terminate()`); `11.34%` short / `11.36%` long WER — [phase1a-approval-report.md](docs/phase1a-approval-report.md) |
| **Phase 1B: Live Transcription** | **NO-GO** *(Disabled / Roadmap)* | Kept disabled in Settings UI (`Disabled (Roadmap)`); concurrent `1080p` capture exceeds `2 GB` gate — [phase1b-live-transcription-report.md](docs/phase1b-live-transcription-report.md) |
| **Phase 2: Settled-Frame OCR** | **CONDITIONAL GO** *(Live)* | `Tesseract.js 5.1.1`, `32x18` luma dedup, dark inversion, guarded stretch, opt-in `2x` upscale — [phase2-ocr-report.md](docs/phase2-ocr-report.md) |
| **Phase 3: AI Summary** | **CONDITIONAL GO** *(Live)* | Grounded `extractive-mmr` (`0%` hallucinations); local generative LLMs remain **NO-GO** — [phase3-summarization-report.md](docs/phase3-summarization-report.md) |
| **Phase 4: Automatic Notes** | **GO** *(Live)* | Hierarchical topics, definitions, key points, examples, syntax-preserved code snippets — [phase4-automatic-notes-report.md](docs/phase4-automatic-notes-report.md) |
| **Phase 5: Timestamp-Based Multimodal Notes** | **GO** *(Live)* | Delayed alignment, conflict surfacing, provenance badges, fixed cut-seam seeking — [phase5-multimodal-notes-report.md](docs/phase5-multimodal-notes-report.md) |
| **Phase 6A–8B: Integration, Hardening & V1 Deploy** | **GO / LIVE** | `npm audit`: `0` vulnerabilities; 45/45 Playwright E2E; `202 s` long-recording pass (`1,905.2 MB` peak WS); live Vercel smoke pass — [phase6b-integration-report.md](docs/phase6b-integration-report.md) |

---

## 3. Remaining Limitations & Roadmap

1. **Chrome-First Verification Scope:** Desktop **Google Chrome** and **Playwright Chromium (`v1243`)** are verified end-to-end; **Microsoft Edge** (blocked launching headless in the restricted Windows sandbox), **Mozilla Firefox**, and **Apple Safari** await manual cross-browser checks outside sandbox limits.
2. **Excluded AI Capabilities (Post-V1 Roadmap):** Real-time Live Transcription (`NO-GO`), Tamil & mixed-language ASR (`NO-GO`), and local generative LLM summarization (`NO-GO`) stay disabled until candidate models satisfy all accuracy, latency, and `<= 2 GB` RAM gates without cloud APIs. On code-switched Tanglish/non-English audio, English-only ASR displays an explicit uncertainty notice rather than fabricating unsupported speech.
3. **Model Size, Latency & Hardware Trade-off:** `Xenova/whisper-base (q8)` (`2,313.80–2,453.89 MB` Chrome WorkingSet with loaded `1080p` video) exceeds the `2 GB` gate, so production retains `Xenova/whisper-tiny (q8, 2t)` (`<= 1,822.14 MB` peak WorkingSet). Standard 40s `1080p` recordings complete in `23.27 s`, while continuous-scrolling `1080p` Tanglish recordings with live PiP (`focusrecorder-1798179924004.mp4`) complete in `44.40 s` cold / `48.94 s` warm (reduced from `128.72 s`).
4. **MP4 Export & Recovery:** Legacy WebM → MP4 conversion (`mp4Converter.js`) loads `@ffmpeg/core@0.12.6` from `unpkg.com` on demand with bounded timeouts, worker reset on stall/failure, immediate hardware stream teardown, IndexedDB pre-conversion safeguarding, and automatic playable WebM fallback if MP4 finalization fails or times out; all AI features execute 100% same-origin with zero external requests.

---

## 4. V1.1 Quality & Performance Improvements (Post-`da84b60`)

Measured on `Intel Core i5-12450H`, `16 GB RAM`, `Windows 11`, Chromium, and `1080p` local media:

| Area | Measured Result |
| --- | --- |
| **43s User Regression (`focusrecorder-1798179924004.mp4`)** | Total runtime reduced **`128.72 s` → `44.40 s`** cold (`-65.5%`); layout-aware ROI + stationary PiP masking removed Chrome tabs/URLs/sidebar chrome/PiP edges; preserved 4-space indented Python `for i in range(5):\n    print(i)`; eliminated solitary `)`/`]`/partial-cut bogus code blocks; surfaces code-switched language warning cleanly |
| **English ASR & Guards** | `90.72%–93.81%` (`6.19%–9.28%` WER) on clear English human speech; `91.43%–91.67%` preserving genuine repeated speech (`english-2`, `english-3`); **`0`** hallucinated words on silent 6s screen recording |
| **Clear-Screen OCR** | **`99.46%–100.00%`** character accuracy (`code-dark` `100%`, `code-light` `99.46%`, `slides` `100%`, `document` `100%`, `small-12px` `100%`); custom focus-region drag selector + Settings persistence (`auto` / `center` / `full` / `custom`) |
| **Standard & 10-Min Stress Runs** | 38–40s `1080p` E2E pipeline: **`23.27 s`** (`1,822.14 MB` peak WS); 610s (`10m10s`) lecture stress test: **`71.43 s`** (`97.4%` OCR skip rate, **`1,624.92 MB`** peak Chrome WS, `0` external requests) |
| **Regression Suites** | `npm run lint` passed; `npm run build` passed (`81.20 MiB` SHA-256 staged AI assets); `scripts/ai-unit.test.mjs` passed (all 8 sections); **48/48** Playwright E2E tests passed across 12 UI specs |
