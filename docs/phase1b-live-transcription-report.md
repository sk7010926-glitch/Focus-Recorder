# Phase 1B Live Transcription PoC Report — NO-GO

**Decision:** **NO-GO for product implementation yet**  
**Isolated PoC:** `poc/live-transcription/` (`audio-worklet.js`, `streaming-engine.mjs`, `live-worker.js`, `index.html`), reusing `poc/transcription/metrics.mjs` and `poc/transcription/pipeline-guards.mjs`. Production code (`focusrecorder/`) was not modified, pushed, or deployed.

---

## 1. Phase 1B Measured Results (Chrome 159, `crossOriginIsolated: true`)

All tests ran locally in Chrome 159 with `COOP: same-origin` / `COEP: require-corp`, `AudioWorklet` 16 kHz mono PCM resampling over a cloned `MediaStreamTrack`, dedicated Web Worker `q8` WASM inference, and concurrent `1080p` `MediaRecorder` (`video/webm;codecs=vp8,opus`, 6 Mbps) capture.

### A. Capture Baseline vs Live Transcription (`english-human-1,2,3.wav`)

| Model / Mode | English WER (1/2/3, ≤25%) | Sustained Wall RTF (<1.0, target ≤0.5) | Final Window RTF | Avg / Max Partial Delay (≤3.5 s) | Avg FPS / Janky Frames / Errors | Peak Renderer / Total WS |
| --- | --- | --- | --- | --- | --- | --- |
| **Baseline (Live OFF, 1080p)** | — | — | — | — | 143.71 fps / 1 / 0 | 1,324.7 MB / 1,949.2 MB |
| **`Xenova/whisper-base` (`q8` WASM)** | **6.2%, 0.0%, 23.6%** (**PASS**) | **0.939, 0.946, 0.939** *(marginal <1.0, misses ≤0.5)* | 0.247, 0.350, 0.319 | 2.35–2.72 s / **3.92–4.43 s** (**FAIL** max >3.5 s) | 143.84–143.96 fps / **0** / **0** | 1,793.3–1,855.9 MB / **2,391.2–2,557.7 MB** |
| **`Xenova/whisper-tiny` (`q8` WASM)** | 23.7%, 6.9%, **33.7%** (**FAIL** clip 3) | 0.634, 0.613, 0.653 | 0.144, 0.150, 0.162 | **1.37–1.46 s / 1.79–2.62 s** (**PASS**) | 143.76–144.02 fps / 0–2 / **0** | 1,528.3–1,658.8 MB / **2,309.1–2,417.2 MB** |

### B. Long-Session Stability (`202.08 s` Continuous Live Capture + `1080p` `MediaRecorder`, `Base q8`)

- **WER:** **9.2%** (50 monotonic committed chunks; 15 overlapping boundary words trimmed, 10 coalesced partials, 0 backpressure frame drops).
- **Latency:** Sustained wall RTF **0.974** (final-window RTF **0.248**); partial delay mean **2,307.6 ms**, max **3,213.2 ms**.
- **Recording stability:** **144.01 avg FPS**, **0** janky frames, **0** `MediaRecorder` errors, **7.4 ms** max main-thread timer lag (`15,191,812` bytes WebM recorded over `208.47 s`).
- **Memory timeline & cleanup (`Win32_Process`):** Renderer WS started at **536.0 MB**, rose to **2,002.3 MB** at ~1 min and **2,394.0 MB** at ~1.5 min, oscillated to **1,907.7–1,950.4 MB** during GC, and peaked at **2,404.1 MB WS** (`2,448.9 MB` private; total Chrome tree **3,218.5 MB WS / 2,968.7 MB private**) before dropping to **520.9 MB WS** renderer (`1,182.1 MB` total) after `worker.terminate()`.

### C. Functional, Edge-Case & Resilience Checks

| Check | Evidence | Result |
| --- | --- | --- |
| **Live Mic (`getUserMedia`) + Pause/Resume/Stop** | Fake-mic stream (`english-human-1.wav`) transcribed 5 chunks (`loadMs: 1,232.9 ms`), paused/resumed cleanly, and `worker.terminate()` dropped renderer WS from **1,505.2 MB → 189.8 MB** | **PASS** |
| **Screen capture (with & without audio)** | Audio-free `MediaStream` returned `outcome: 'no-audio'` without error; screen+audio stream completed with live committed chunks | **PASS** |
| **Live silence & hallucination guard** | 10 s speech + 10 s silence + 10 s speech skipped **108** silent frames and committed **0** ghost chunks inside `[10.5..19.5 s]` | **PASS** |
| **Bounded queue & backpressure** | 60 s rapid burst (`600` frames) capped buffer at **79 ≤ 120** frames, pending jobs at **2 ≤ 2**, coalescing **57** stale partials | **PASS** |
| **Live timestamp boundary accuracy** | 100% monotonic across all runs; vs LibriSpeech source-row spans: Base **23/26 (88.5%)** raw / **20/26 (76.9%)** offset-normalized within 2.0 s (Tiny **84.6%** / **73.1%**) | **FAIL** (<90% gate) |
| **Privacy** | CDP Network audit: **0 non-GET requests** (`25` total GET requests) | **PASS** |

---

## 2. Phase 1B Blockers & NO-GO Rationale

1. **Peak Memory Exceeds ≤ 2 GB Gate (`2.40 GB` renderer / `3.22 GB` total WS):** Concurrent `1080p` `MediaRecorder` (`1.32 GB` baseline renderer WS) plus `Xenova/whisper-base` `q8` WASM exceeds 2 GB during multi-minute live capture.
2. **Sustained CPU Saturation & Partial Latency (`0.974` wall RTF, `4.43 s` max partial delay):** With `2.5 s` partial re-inference, Base consumes ~94–97% of wall-clock time (missing the `≤ 0.5` headroom target and exceeding the `3.5 s` max partial delay on clips 2 & 3). Switching to `Tiny q8` meets latency (`0.61–0.65` wall RTF, ≤ 2.62 s partial) but fails English WER (`33.7%` > 25%).
3. **Live Boundary Accuracy Below 90% (`88.5%` raw / `76.9%` offset-normalized):** Real-time stream start offset (`~1.0–1.8 s`) and VAD/window splits reduced boundary alignment compared to Phase 1A offline `30/5` (`100%`).

**Recommended Next Steps Before Re-Gating Phase 1B:**
- See Section 3 below for the Phase 1B Optimization Pass results (adaptive partials, VAD valley segmentation, 30 fps canvas matching `useRecorder.js`, clock sync, and Worker recycling).

---

## 3. Phase 1B Optimization Pass (`run-phase1b-optimized.mjs`, `profile-phase1b.mjs`)

### A. Profiling Findings & Optimizations Applied
1. **CPU & WASM Thread Profiling (`profile-phase1b.mjs`):** Whisper pads every input to 30 s in the encoder (~1.9 s base cost on `Base q8`, ~1.0 s on `Tiny q8` at `threads=4`). Running `threads=1` exceeded 3.5 s even on 2 s windows (`4.38–5.49 s` on `Base`); `threads=4` minimized latency (`1.93–2.96 s` on `Base`, `0.98–1.47 s` on `Tiny`).
2. **Adaptive Partial Scheduling (`streaming-engine.mjs`):** Increased initial partial threshold to `3.0 s` and interval to `6.5 s`, capped partial window length at `10.0 s`, and added automatic `lastInferMs` backoff + in-flight skip.
3. **VAD Energy-Valley Segmentation & Clock Sync (`streaming-engine.mjs`, `audio-worklet.js`, `index.html`):** Replaced blind `12 s` cuts with `softMaxWindowSec = 8.5 s` (`0.15 s` micro-pause) + lowest-RMS valley splitting in `[10.5..14.0 s]`, moved `AudioContext`/`AudioWorklet` creation strictly after Worker model readiness, and added generation-tagged `resetClock()` synchronization.
4. **30 fps Capture & Periodic Worker Recycling (`index.html`):** Matched `useRecorder.js`'s 30 fps timer cadence (replacing 144 fps `requestAnimationFrame`) and added `recycleEverySec: 180` clean Worker replacement during long sessions.

### B. Measured Before vs After Optimization (3 English Human Clips, 1080p 30 fps Capture)

| Configuration | English WER (1/2/3, ≤25%) | Sustained Wall RTF (≤0.5 target) | Max Partial Delay (≤3.5 s) | Boundary Accuracy (≥90% ≤2 s) | Avg FPS / Janky / Errors | Peak Renderer / Total WS (≤2 GB) |
| --- | --- | --- | --- | --- | --- | --- |
| **Baseline 30 fps (Live OFF)** | — | — | — | — | 30.18 / 1 / 0 | 1,316.8 MB / 1,940.2 MB |
| **Unoptimized `Base q8`** | 6.2%, 0.0%, 23.6% | 0.939, 0.946, 0.939 | 3.05 s, 3.92 s, 4.43 s | 23/26 (88.5%) raw | 143.9 fps / 0 / 0 | 1,793–1,856 MB / 2,391–2,558 MB |
| **Optimized `Base q8` (`4t`)** | **29.9%**, 0.0%, 10.1% | **0.506, 0.501, 0.448** | **3.67 s**, 3.11 s, 3.14 s | 22/26 (**84.6%**) | 30.16–30.24 / 1–2 / 0 | 2,647–3,686 MB / 3,321–4,332 MB |
| **Unoptimized `Tiny q8`** | 23.7%, 6.9%, 33.7% | 0.634, 0.613, 0.653 | 1.79 s, 1.93 s, 2.62 s | 22/26 (84.6%) raw | 143.9 fps / 0–2 / 0 | 1,528–1,659 MB / 2,309–2,417 MB |
| **Optimized `Tiny q8` (`4t`)** | **14.4%, 2.3%, 11.2%** | **0.331, 0.293, 0.345** | **1.75 s, 1.85 s, 1.74 s** | **25/26 (96.2%)** | 30.15–30.24 / 1–3 / 0 | 2,147–2,289 MB / 2,788–2,951 MB |

### C. Continuous 10-Minute (`606.24 s`) `1080p` `30 fps` Validation (`recycleEverySec: 180`)

| Metric | `base-q8-t4` (10-min) | `tiny-q8-t4` (10-min) |
| --- | --- | --- |
| **WER (≤ 25%)** | **6.7%** (**PASS**) | **42.9%** (**FAIL** — repetition loop) |
| **Sustained Wall RTF (≤ 0.5 target)** | **0.487** (`winRTF: 0.252`) (**PASS**) | 0.546 (`winRTF: 0.348`) |
| **Avg / Max Partial Delay (≤ 3.5 s)** | **2.45 s / 3.20 s** (**PASS**) | 3.72 s / **17.57 s** (**FAIL** — loop) |
| **Committed Chunks / Monotonic** | **144 / true** | **148 / true** |
| **Recording FPS / Janky / Errors** | **30.30 FPS / 1 / 0** (`3` recycles) | **30.27 FPS / 2 / 0** (`3` recycles) |
| **Steady-State Renderer WS (min 2–10)** | **1,648–1,744 MB** (`2,206–2,404 MB` total) | **1,010–1,628 MB** (`1,605–2,329 MB` total) |
| **Peak / Post-Terminate Renderer WS** | **2,801.1 MB** (`3,471.6 MB` tot) → **277.5 MB** | **2,949.8 MB** (`3,636.0 MB` tot) → **363.3 MB** |

### D. Updated Phase 1B Decision: **NO-GO (remains NO-GO for product integration)**

Optimizations halved sustained CPU (`0.974 → 0.487` RTF on 10-min Base), brought 10-min Base max partial delay under `3.5 s` (`3.20 s`) at `6.7%` WER with zero recording errors, and improved short-clip Tiny boundary accuracy to `96.2%` (`2.3%–14.4%` WER). However, under unchanged acceptance thresholds:
1. **Peak Memory (`≤ 2 GB`) fails on all live configurations:** Concurrent `1080p` `MediaRecorder` (`1.32 GB` baseline renderer / `1.94 GB` total) plus Whisper WASM exceeds 2 GB at startup/peak (`2.80–3.69 GB` renderer / `3.32–4.33 GB` total on Base; `2.15–2.95 GB` renderer / `2.79–3.64 GB` total on Tiny).
2. **Model reliability trade-off:** `Base q8` missed 1 short-clip run (`29.9%` WER, `3.67 s` max partial, `84.6%` boundary accuracy) while excelling over 10 minutes (`6.7%` WER, `0.487` RTF, `3.20 s` partial); `Tiny q8` passed all 3 short clips (`96.2%` boundaries, `≤1.85 s` partial) but hit a `17.57 s` repetition loop in the 10-minute run (`42.9%` WER).

