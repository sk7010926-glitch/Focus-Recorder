# Phase 0: browser-local AI feasibility

## Scope and evidence

Reviewed the React/Vite app, recorder hook, IndexedDB service, editor, Vercel headers, and installed dependencies. Recordings are `Blob`s in IndexedDB (`src/services/db.js`); capture uses `MediaRecorder` with optional audio, and the editor already loads a local blob into a video element. Vercel and Vite configure COOP/COEP for `SharedArrayBuffer`. No AI packages or model assets are installed. No production code was changed.

An isolated Playwright Chromium capability probe was attempted on 2026-12-20 but browser launch failed with `spawn EPERM` in this environment. Consequently **no inference, accuracy, latency, peak memory, or deployed Vercel compatibility measurements exist**. These are explicit Phase 1 gates; model quality claims below are hypotheses, not measured results. No sample recording or labelled reference transcript was available.

## Candidate engines

| Task | Candidate | Assessment |
| --- | --- | --- |
| Speech | Whisper tiny/base multilingual via `whisper.cpp` WASM or Transformers.js/ONNX Runtime Web | Best initial quality candidate for recorded speech. Start with tiny; compare base on a labelled sample. Decode audio to mono 16 kHz in a worker, process chunks with overlap and preserve offsets. Model download and CPU/RAM cost remain unmeasured. |
| OCR | Tesseract.js with selected local language data | Suitable first OCR candidate for sparse, legible screen text. Sample frames, scale/crop, deduplicate; avoid OCR of every frame. Language assets must be same-origin and cached. |
| Summarization | Small quantized instruction LLM (roughly 0.5–1.5B parameters) through WebLLM or Transformers.js | Experimental only. Browser memory, WebGPU availability, download size and factuality need measurement. An extractive, timestamp-linked notes fallback is safer. |

Serve model/WASM/language files as static same-origin assets or a privacy-vetted cache; do not use inference endpoints. Check asset size against Vercel deployment limits before packaging. Keep AI optional, lazy-loaded, cancellable, and in workers so recording/export remain responsive. Explicitly tell users that first use may download models; verify offline reuse. COEP can block cross-origin model files lacking compatible headers.

## Feature decisions

| Feature | Phase 0 decision | Gate before implementation |
| --- | --- | --- |
| Recorded video transcription | **GO to PoC** | Validate audio extraction for MP4/WebM and recordings without audio; measure WER, processing time and peak memory on representative clips. |
| Live transcription | **NO-GO for product implementation yet** | Prove sustained real-time factor below 1 with capture and export active, acceptable partial-result delay, and no dropped recording frames. |
| OCR | **GO to PoC** | Measure character/word accuracy on actual screen captures, time per frame, and memory; test small text and varied resolution. |
| AI summary | **NO-GO for product implementation yet** | Demonstrate a local LLM within target browser memory and acceptable factual accuracy, with source-linked claims. |
| Automatic notes | **GO to PoC as extractive notes** | Build from timestamped transcript and OCR, then evaluate coverage and false statements. Generative prose depends on the summary gate. |
| Timestamp-based multimodal notes | **GO to PoC** | Align transcript chunks and sampled OCR frames to source media time; verify seek accuracy across edits/trims and audio/video offset. |

## Implementation order and test plan

1. Create an isolated test harness with consented, labelled recordings and screenshots. Record browser/OS/device, download bytes, cold and warm start, real-time factor or frame time, peak memory, WER/CER, and failure cases. Test Chromium first, then other supported browsers.
2. Prove local audio decode plus Whisper tiny/base transcription on recorded blobs. Include silence, multiple speakers, accents, long recordings and audio-free video. Keep transcription optional and separate from the recording pipeline.
3. Prove Tesseract.js on sampled frames, then store timestamped OCR and transcript segments in a separate IndexedDB store keyed by recording ID and model version. Avoid rewriting large video blobs for metadata updates.
4. Generate extractive notes and timestamp links; test seek mapping after trims. Only then benchmark live transcription and a quantized local LLM as independent optional experiments.
5. Validate Vercel preview headers, static asset loading, offline cache, storage quota, cancellation, cleanup, and existing recording/editor/export regressions before a product GO decision.

**Blocker:** The sandbox denied Chromium launch, so this report supports candidate selection and an implementation sequence only. It does not establish that any model meets accuracy, latency, memory, or browser compatibility targets.
