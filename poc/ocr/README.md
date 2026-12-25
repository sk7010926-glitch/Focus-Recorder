# Phase 2 Isolated Browser-Local OCR PoC

Isolated proof-of-concept evaluating browser-local `Tesseract.js` OCR on recorded video frames (`720p`, `1080p`, `4K`) under `COOP`/`COEP` isolation without modifying `focusrecorder/`.

## Components

- `ocr-metrics.mjs` / `ocr-metrics.test.mjs`: Character Error Rate (`cer`), code-aware token WER (`codeWer`), and prose `wer` reused from `../transcription/metrics.mjs`.
- `ocr-pipeline.mjs` / `ocr-pipeline.test.mjs`: Downsampled `32x18` frame-signature deduplication, dark-theme detection + luminance inversion, percentile contrast stretch, scale management, monotonic segment merging, and `Editor.jsx` timeline seek mapping reused from `../transcription/pipeline-guards.mjs`.
- `ocr-app.mjs` + `index.html`: Browser-local `Tesseract.js` worker harness with interactive upload, toggleable preprocessing/dedup, timeline preview, and `window.__focusOcr` automation API.
- `server.mjs` / `start.ps1`: Local static HTTP server serving `poc/` with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`.
- `run-phase2-ocr.mjs`: Automated Chrome + Playwright benchmark across slides, documents, light/dark code editors, 10–12 px small text, `720p`/`1080p`/`4K`, edited-video seeks, blank frames, memory/cleanup, warm-cache reuse, and network privacy.

## Manual Launch

```powershell
powershell -ExecutionPolicy Bypass -File poc/ocr/start.ps1
```

Open `http://127.0.0.1:8771/ocr/index.html`.
