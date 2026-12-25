# FocusRecorder AI — Project Status

**Branch:** `feature/ai-transcription-poc`  
**Current Phase Completed:** Phase 8A (Release Preparation & Reproducibility Hardening)  
**Final Release Readiness:** **CONDITIONAL GO (Chrome-First Release Candidate Ready)** — Production dependencies and dev tooling have **0 known vulnerabilities** (`npm audit`), reproducible SHA-256 verified AI asset staging passes from a clean checkout (`15` binaries, `81.20 MiB`), and all quality, offline privacy, CSP, and `<= 2 GB` Chrome memory gates pass. Release scope is Chrome-first pending manual non-Chromium browser checks; Live Transcription, Tamil ASR, and local generative LLMs remain excluded.

---

## 1. Phase & Feature Matrix

| Phase / Feature | Gate / Decision | Verified Configuration & Evidence | Reference |
| --- | --- | --- | --- |
| **Phase 0–1A: Recorded English Transcription** | **CONDITIONAL GO** *(Shipped)* | `Xenova/whisper-tiny` (`q8`, `1t`, dedicated Worker + `.terminate()`); `11.34%` WER short / `11.36%` long (`202s`); `<= 1,905 MB` Chrome peak WS (`<= 2 GB`) | [docs/phase1a-approval-report.md](docs/phase1a-approval-report.md) |
| **Phase 1B: Live Transcription** | **NO-GO** *(Disabled / Roadmap)* | Disabled in Settings (`Disabled (Roadmap)`); fails `<= 2 GB` concurrent `1080p` capture gate | [docs/phase1b-live-transcription-report.md](docs/phase1b-live-transcription-report.md) |
| **Phase 2: Settled-Frame OCR** | **CONDITIONAL GO** *(Shipped)* | `Tesseract.js 5.1.1`, `32x18` luma dedup (`84.62%`–`95.06%` skip), dark inversion, guarded stretch, opt-in `2x` small-text boost | [docs/phase2-ocr-report.md](docs/phase2-ocr-report.md) |
| **Phase 3: AI Summary** | **CONDITIONAL GO** *(Shipped)* | Deterministic `extractive-mmr` (`0 MB` extra weights, `0%` hallucinations); generative LLMs remain **NO-GO** | [docs/phase3-summarization-report.md](docs/phase3-summarization-report.md) |
| **Phase 4: Automatic Notes** | **GO** *(Shipped)* | Hierarchical topics, definitions, key points, examples, syntax-preserved code snippets, bounded `<= 120 s` merges | [docs/phase4-automatic-notes-report.md](docs/phase4-automatic-notes-report.md) |
| **Phase 5: Timestamp-Based Multimodal Notes** | **GO** *(Shipped)* | Delayed speech ↔ visual alignment, modality conflicts, provenance badges, fixed Editor cut-seam seek (`timelineMapper.js`) | [docs/phase5-multimodal-notes-report.md](docs/phase5-multimodal-notes-report.md) |
| **Phase 6A–6C: Production Integration & Polish** | **GO** *(Completed)* | IndexedDB v2 (`ai_notes` + cascade delete), `aiScheduler`, capture/export busy locks, Light/Dark UI polish, **45/45 Playwright E2E** | [docs/phase6b-integration-report.md](docs/phase6b-integration-report.md) |
| **Phase 7–8A: Release Validation & Preparation** | **CONDITIONAL GO** *(Completed)* | `npm audit`: **`0` vulnerabilities**; clean-checkout SHA-256 staging `15/15` (`81.20 MiB`); `eslint` `0` errors; `vite 8.4.6` build `814 ms`; post-update `navigation`/`workflows`/`ai-integration` 7/7 + built offline E2E **`20.65 s` / `1,638.59 MB` peak Chrome WS (`0` CSP/ext errors)** | This status file |

---

## 2. Supported Scope, Browser Matrix & Excluded AI Features

- **Supported Browsers (Chrome-First):** Verified on **Google Chrome** and **Playwright Chromium (`v1243`)** with `crossOriginIsolated: true` (`SharedArrayBuffer`, COOP/COEP, Web Workers, IndexedDB v2, CacheStorage).
- **Unverified Browsers:** **Microsoft Edge** (blocked from launching headless inside the restricted Windows sandbox due to Crashpad/USB access limits), **Mozilla Firefox**, and **Apple Safari** are **unverified locally** — run manual smoke tests before announcing multi-browser support.
- **Excluded AI Features (Retained on Roadmap):** Live real-time transcription (`NO-GO`), Tamil & mixed-language ASR (`NO-GO`), and local generative LLM summarization (`NO-GO`).

---

## 3. Dependency Audit & Security Verification

- Ran `npm --prefix focusrecorder audit fix` (compatible non-forced semver updates only, including `react-router-dom 7.18.1 → 7.18.8`, `vite 8.1.5 → 8.4.6`, `eslint 10.7.0 → 10.17.0`, `electron 44.4.1 → 44.13.3`, `concurrently`, `axios`, `cross-spawn`, `shell-quote`).
- Post-update **`npm --prefix focusrecorder audit --omit=dev`**, **`npm --prefix focusrecorder audit`**, and **`npm audit`** all report **`found 0 vulnerabilities`**.
- Note: FocusRecorder runs strictly as a client-side static SPA (`BrowserRouter`, IndexedDB, Web Workers); no SSR/RSC runtime server endpoints exist.

---

## 4. Reproducible Asset Distribution, Git Tracking & Vercel Deployment

- **Git Tracking (Clean Repository):**
  - `.gitignore` excludes downloaded binary trees (`focusrecorder/public/ai-assets/models/`, `tesseract/`, `transformers/`) while keeping [THIRD_PARTY_NOTICES.txt](focusrecorder/public/ai-assets/THIRD_PARTY_NOTICES.txt) and [stage-ai-assets.mjs](focusrecorder/scripts/stage-ai-assets.mjs) tracked in Git.
- **Reproducible Build & Checksum Verification:**
  - `focusrecorder/package.json` configures `"prebuild": "node scripts/stage-ai-assets.mjs"` (`stage:ai-assets`).
  - Every asset carries a pinned URL, exact byte size, Apache-2.0/MIT attribution, and SHA-256 checksum (`15` binaries totaling `81.20 MiB`; largest single file `decoder_model_merged_quantized.onnx` is `29.30 MiB < 100 MiB` Vercel per-file ceiling).
  - Local offline builds verify all 15 existing files via SHA-256 in `< 1 s`; clean checkouts automatically fetch and SHA-256-verify them before `vite build`.
- **Vercel Deployment Configuration:**
  - Root Directory: `focusrecorder`
  - Install Command: `npm ci`
  - Build Command: `npm run build` *(executes `prebuild` → `vite build`)*
  - Output Directory: `dist`
  - [focusrecorder/vercel.json](focusrecorder/vercel.json) enforces `COOP: same-origin`, `COEP: require-corp`, `CORP: same-origin`, strict `Content-Security-Policy` (`default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:; connect-src 'self' blob: data: https://unpkg.com; ...`), immutable `/ai-assets/(.*)` caching (`max-age=31536000`), and SPA rewrites excluding `/assets/` and `/ai-assets/`.
  - *Existing non-AI export note:* On-demand `.mp4` conversion in `mp4Converter.js` fetches `@ffmpeg/core@0.12.6` from `https://unpkg.com` at runtime when triggered online; all AI features require **0 external requests**.

---

## 5. Rollback Instructions

1. **Full Production Code Rollback (Zero User Data Loss):**
   - Because IndexedDB v2 adds `ai_notes` separately without altering `recordings` payloads or video `Blob`s, rolling back the Git deployment/branch to pre-Phase-6B (`eb92dcc` for Phase 6A PoCs-only or prior production commit) or toggling off `✨ AI Notes` tab in [Editor.jsx](focusrecorder/src/pages/Editor.jsx) leaves all user recordings, trimming, and exports intact.
   - Users stay protected from IndexedDB `VersionError` on rollback only if `DB` version stays `>= 2` (do not downgrade `VERSION` from `2` to `1` on existing client databases; keeping `db.js` at `VERSION = 2` or bumping to `3` while removing the Editor UI panel is safe).
2. **Feature-Only Instant Mitigation:**
   - Remove the `✨ AI Notes` tab button in `Editor.jsx` and redeploy — removes all user-facing AI triggers in one line while preserving v2 DB forward-compatibility.
