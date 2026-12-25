# Phase 1B Isolated Live Transcription PoC

Runs browser-local live speech transcription using an `AudioWorklet` PCM ring buffer, VAD/silence gating, bounded queues, and a dedicated Web Worker running `@huggingface/transformers@3.8.1` (`Xenova/whisper-base` or `Xenova/whisper-tiny`, `q8` WASM).

## Launch

From the repository root on Windows:

```powershell
powershell -File poc/live-transcription/start.ps1
```

Open `http://localhost:8769/live-transcription/index.html` (`crossOriginIsolated: true`).

## Unit tests & Automated Benchmark

```powershell
node poc/live-transcription/streaming-engine.test.mjs
node poc/live-transcription/run-phase1b-suite.mjs
node poc/live-transcription/profile-phase1b.mjs
node poc/live-transcription/run-phase1b-optimized.mjs
```
