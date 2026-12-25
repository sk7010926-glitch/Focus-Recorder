# Phase 1B Plan — English-First Live Transcription PoC

**Status:** Initial PoC executed — **NO-GO for product implementation yet** (see [Phase 1B Live Transcription Report](phase1b-live-transcription-report.md)).  
**Precondition:** Phase 1A English-first recorded transcription passes functional, accuracy, and latency gates (`Xenova/whisper-base` `q8` WASM under `crossOriginIsolated: true` achieved **0.223–0.252 RTF**). Per `docs/ai-feasibility.md`, Live Transcription remains **NO-GO for product implementation** until the isolated PoC satisfies all Phase 1B gates below with capture active.

---

## 1. Architecture Constraints (Preserving FocusRecorder Guarantees)

- **Zero-cost, browser-local only:** All audio capture, VAD, buffering, and inference run locally in the browser; zero paid APIs or cloud streaming endpoints.
- **Zero interference with `useRecorder.js` capture:**
  - `focusrecorder/src/hooks/useRecorder.js` builds `combinedStream` from `canvasVideoTrack` and `rawAudioTracks` (mixing system + mic via `AudioContext.createMediaStreamDestination()` when both are present, or attaching the single raw track directly).
  - Live transcription must **tap** a cloned audio `MediaStreamTrack` (`track.clone()`) via an `AudioWorkletNode` (downsampling to mono 16 kHz PCM in a dedicated Worker) rather than inserting processing nodes inline on `MediaRecorder`'s `combinedStream` or mutating `MediaRecorder` timing.
- **Worker-isolated & optional:** Disabled by default; lazy-loads the transcription Worker only when the user opts in; supports instant cancellation and `worker.terminate()` cleanup.

---

## 2. Candidate Streaming Strategy

Because Whisper is an encoder-decoder model expecting up to 30 s audio windows rather than frame-by-frame CTC streaming:

1. **AudioWorklet ring buffer (16 kHz mono):** Accumulate 100 ms PCM frames with energy/RMS VAD (`analyzeAudioActivity` threshold).
2. **Sliding / VAD-committed windowing:**
   - **Provisional (partial) updates:** Every `2.0–3.0 s` while speech is active, infer over the uncommitted buffer (since the last committed silence/sentence boundary, capped at `15–20 s`) so partial captions appear with ≤ 3 s delay.
   - **Final (committed) segments:** On a `≥ 0.6 s` speech pause or when the active window reaches `20 s`, run one final pass on that bounded segment, sanitize (`sanitizeTranscriptionResult`), commit the timestamped segment relative to `recordingStartTime`, and advance the read cursor.
3. **Finalization reconciliation:** When recording stops, Phase 1A's offline `30/5` pass can optionally reconcile the saved recording blob or keep committed live segments if already complete.

---

## 3. Phase 1B Acceptance Gates (Must Pass in Isolated PoC Before Product Code)

| Gate | Requirement | Measurement Method |
| --- | --- | --- |
| **Sustained RTF** | `< 1.0` continuously during active capture (target `≤ 0.5` to leave headroom for encoding) | Measure inference time vs window step over a 3–5 minute live simulated recording with `MediaRecorder` active (`1080p` canvas + audio) |
| **No dropped recording frames / A-V drift** | 0% MediaRecorder errors; captured video FPS and A-V sync match baseline without live transcription | Compare `requestAnimationFrame` / canvas frame cadence, `MediaRecorder` output duration, and WebM cluster timing with live transcription ON vs OFF |
| **Partial-result latency** | Acceptable partial update delay (`≤ 3.5 s` from speech end to displayed text) | Timestamp speech onset/offset vs Worker `postMessage` partial & committed arrival |
| **Live English WER** | `≤ 25%` on committed live transcript | Stream `english-human-1,2,3.wav` and `english-long-5m.wav` through real-time `AudioContext` / `MediaStream` playback in Chrome |
| **Peak memory (capture + Whisper)** | `≤ 2 GB` renderer + bounded total browser RAM | Sample `Win32_Process` WorkingSet/Private memory during concurrent 1080p `MediaRecorder` + live Whisper Worker (test `whisper-base` `q8` and `whisper-tiny` `q8` `41.60 MiB` if headroom is tight) |
| **Silence & audio-free capture** | Zero hallucinations during muted mic / silent gaps; clean no-op when `hasAudio === false` | Run 30 s silence + mute toggle + video-only capture |
| **Concurrency with export** | Live transcription must stay disabled/paused during `videoExport.js` FFmpeg/canvas export | Verify resource contention guard |

---

## 4. Phased Execution Sequence

1. **Step 1 (Isolated Streaming PoC):** Extend `poc/transcription/` with a live stream harness (`AudioWorklet` + Worker + simulated `MediaRecorder` 1080p canvas capture) fed deterministically by `english-human-1,2,3.wav` and `english-long-5m.wav`.
2. **Step 2 (Model Size vs Headroom Benchmark):** Compare `Xenova/whisper-base` `q8` vs `Xenova/whisper-tiny` `q8` under concurrent `1080p` WebM/MP4 `MediaRecorder` load (checking whether `whisper-tiny` `q8` is needed to keep total browser + MediaRecorder memory safely under 2 GB during capture).
3. **Step 3 (Gate Review):** Require written Phase 1B GO before touching `useRecorder.js`, `Recorder.jsx`, or IndexedDB stores.
