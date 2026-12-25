# Phase 1A Approval Report — English-First Recorded Transcription

**Decision:** **CONDITIONAL GO (English-only recorded transcription)**  
**Candidate Configuration:** `Xenova/whisper-base`, `q8` quantized ONNX on WASM (`crossOriginIsolated: true`, 4 threads), `chunk_length_s: 30, stride_length_s: 5`, inside a dedicated Web Worker with `worker.terminate()` cleanup and pre/post inference guards (`poc/transcription/pipeline-guards.mjs`).  
**Deferred Scope:** Tamil and mixed Tamil/English transcription remain **NO-GO / Deferred Enhancement** based on prior multilingual benchmark evidence (73.0%–128.6% Tamil WER vs ≤ 40% gate).

---

## 1. English-First Acceptance Gates Summary

All thresholds from `docs/ai-feasibility.md` and `poc/transcription/index.html` were retained without relaxation.

| Acceptance Gate | Threshold | Measured Evidence (Chrome 159, Fresh WASM-Only Session) | Result |
| --- | --- | --- | --- |
| **English accuracy (WER)** | ≤ 25% across ≥ 3 clips | 3 human clips (`english-human-1,2,3.wav`): **4.1%, 0.0%, 10.1%** (mean 4.7%); WebM video: **6.2%**; 5-min clip (`303.12 s`): **3.9%** | **PASS** |
| **Latency (RTF)** | ≤ 2.0 | Human clips (COOP/COEP 4-thread WASM): **0.235, 0.249, 0.252**; 5-min clip: **0.223**; non-COEP fallback (1 thread): ~0.41 | **PASS** |
| **Timestamp structure** | 100% finite, monotonic, `≤ dur + 1` | **3/3** human clips (`9, 8, 7` chunks) and **67/67** chunks on 5-min clip (`tsValid: true`) | **PASS** |
| **Timestamp boundary accuracy** | ≥ 90% within 2.0 s | Against exact LibriSpeech source-row durations across 13 utterances (26 boundaries): **26/26 (100.0%)** within 2.0 s (max error **0.680 s**) | **PASS** |
| **Edited-video seek mapping** | Accurate seek & cut-segment exclusion | Tested on `english-video-1.webm` (37.77 s) and trimmed export (23.02 s) with `Editor.jsx` clips `[3..12]`, `[19..33]`: **7** active/partial chunks, **2** trimmed chunks excluded, **0.000 s** `<video>.currentTime` seek error | **PASS** *(note 1)* |
| **Silence, hallucinations & audio-free media** | Graceful handling, zero crashes | `silence-4s.wav` skipped inference (`outcome: 'silence'`, 0 chunks); `video-only.webm` returned `outcome: 'no-audio'`; 10s+12s-silence+10s clip stripped 2 silent ghost chunks & repaired `[30.48, 25]` | **PASS** *(note 2)* |
| **Peak memory (fresh WASM-only)** | ≤ 2 GB | Singleton/Worker renderer peak: **1,808.9–1,883.4 MB WS** (`1,865.3–1,934.4 MB` private), reclaiming to **175.9 MB WS** on `worker.terminate()`. Whole Chrome multi-process tree peaked at **2,336.6–2,403.5 MB WS** (singleton/worker) and **2,918.9 MB WS** on 5-min per-run reload | **CONDITIONAL PASS** *(note 3)* |
| **Model disposal & long-recording stability** | No crash or unbounded leak; stable over 5 min | 4 consecutive `pipeline()`/`dispose()` cycles completed (Cycles 1, 2, 4 steady at **1,689.7–1,698.2 MB WS**, transient Cycle 3 GC spike **2,601.9 MB**); `worker.terminate()` reclaimed >1.7 GB; 303.12 s clip finished at **0.223 RTF / 3.9% WER** | **PASS** *(with Worker termination)* |
| **Worker UI responsiveness** | Non-blocking main thread | Dedicated Web Worker run on 37.76 s clip finished in **8,634 ms** with **84.2 ms** max main-thread timer lag | **PASS** |
| **Cache reuse & offline** | Zero re-download after restart | Warm restart transferred **0 external bytes** (7 `transformers-cache` entries retained, **75.99 MiB** total download). True offline restart failed only on CDN `import('https://cdn.jsdelivr.net/...')` | **CONDITIONAL PASS** *(note 4)* |
| **Privacy** | Zero audio upload / non-GET requests | CDP Network audit across all runs: **0 non-GET requests**, 0 outbound audio transfers | **PASS** |

---

## 2. Mandatory Conditions for Product Integration (Phase 1A → Product)

1. **Dedicated Web Worker + `.terminate()` lifecycle (`Note 3`):** `transcriber.dispose()` alone left **1,369.8 MB WS** resident in the renderer process (`probe-wasm-memory.mjs`), whereas terminating a dedicated Web Worker dropped renderer memory from **1,883.4 MB WS** back to **175.9 MB WS** (**122.1 MB** private). Production must run Whisper in a dedicated Worker, reuse one loaded `pipeline` across chunks/clips within an active session, and terminate the Worker on idle timeout or cancellation so peak tab memory stays under 2 GB and total browser memory stays bounded.
2. **Same-origin bundling & offline asset caching (`Note 4`):** True offline browser restart (`context.route` blocking external origins) failed at `import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1')` because the PoC loads runtime JS/WASM from a CDN. Production must bundle `@huggingface/transformers` via Vite and serve/precache ONNX Runtime `.wasm` + `Xenova/whisper-base` (`q8`, **75.99 MiB**) same-origin (matching `focusrecorder/vercel.json` COOP/COEP headers, which verified `crossOriginIsolated: true` and `SharedArrayBuffer: true` cleanly).
3. **Cut-seam seek fix in `Editor.jsx` (`Note 1`):** In `Editor.jsx` (`editedTimeToOriginalTime`), boundary checks use `editedTime <= currentEdited + dur`, which maps an edited cut seam (`t = 9 s`) to the end of the preceding segment (`12 s`) instead of the start of the following segment (`19 s`). Transcript click-to-seek must pass `(chunk.seekOrigTime, chunk.seekEditedTime)` directly to `performSeek`.
4. **Silence boundary padding (`Note 2`):** Pre-inference silence detection skipped pure silence cleanly, and post-inference filtering dropped silent interior chunks (`[13..19 s]`) and a backwards `[30.48, 25]` timestamp, but boundary chunks straddling a speech→silence edge (`[10, 13]` `"and"`, `[19, 22]` `"and"`) remained. Splitting on `≥ 1.5 s` silence gaps before Whisper prevents edge ghost words.
5. **Compatibility & device verification:** Measure `Xenova/whisper-base` `q8` WASM in Firefox, Safari, Edge, and a ≤ 8 GB RAM device (with `ort.env.wasm.numThreads` cap or `whisper-tiny` `q8` **41.60 MiB** fallback if total multi-process browser memory exceeds device budget).

---

## 3. Preserved Multilingual Evidence & Deferred Tamil Roadmap

All prior multilingual measurements are preserved in [docs/transcription-poc.md](file:///c:/Users/sathish%20M/OneDrive/Documents/Focusrecorder/docs/transcription-poc.md). In summary:
- **Whisper Tiny (`30/5`):** Passed English (3.1%–14.9% WER) but failed Tamil (91.9%–348.6% WER), Mixed WASM (`498.5%` on clip 3), and timestamp structure (5/18 failures).
- **Whisper Base (`30/5`):** Fixed timestamp structure (18/18) and passed English (0.0%–13.8%) & Mixed composites (5.0%–31.3%, though short Tamil utterances were omitted in `auto` mode), but **failed Tamil WER (73.0%–128.6% vs ≤ 40% gate)**, failed Tamil WebGPU RTF (2.110–2.344), and exceeded 2 GB peak memory on WebGPU (2,475.9 MB renderer + 2,315.5 MB GPU process).
- **Deferred enhancement path for Tamil:** Re-evaluate Tamil only when testing a Tamil-capable browser-local ASR model (e.g., Whisper Small/Distil/Indic-fine-tuned ONNX or language-specific CTC/Conformer models) against the same 9 human clips and natural code-switching recordings, keeping ≤ 40% Tamil WER, ≤ 45% Mixed WER, ≤ 2 RTF, and ≤ 2 GB memory thresholds intact.
