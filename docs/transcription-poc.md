# Phase 1A transcription PoC — NO-GO

## Scope and reproducibility

The isolated harness is in `poc/transcription/`; production files (`focusrecorder/`) were not changed. [Setup and regeneration commands](../poc/transcription/README.md) recreate the test data and launch either the single-click browser harness or the automated Playwright suite. Generated audio, downloaded model files, browser reports, and temporary files are excluded from Git under `poc/transcription/results/` and `poc/transcription/samples/`. A re-score can be regenerated with `node poc/transcription/rescore.mjs <browser-report.json> <output.json>`.

The browser harness uses [Transformers.js 3.8.1](https://huggingface.co/docs/transformers.js/v3.8.1/en/installation) with multilingual `Xenova/whisper-tiny` and [multilingual `Xenova/whisper-base`](https://huggingface.co/Xenova/whisper-base). It decodes locally to mono 16 kHz, runs WebGPU (`fp32`) or WASM (`q8` default, plus `fp32` diagnostic), requests segment timestamps, and records WER, RTF, JS heap, cache, and network diagnostics. Default chunking is `chunk_length_s: 30, stride_length_s: 5`; additional diagnostics tested `none` (no chunking), `20/4`, `no_repeat_ngram_size: 4` + `repetition_penalty: 1.15`, WASM `fp32`, and silence-based pre-segmentation. First use downloads code/model assets; no paid API or cloud inference is used.

## Human-speech data

Nine local 16 kHz WAV composites were assembled: three English (**37.76/32.17/31.11 s**), three Tamil (**35.84/32.43/33.45 s**), and three mixed English/Tamil (**31.20/31.40/33.69 s**). Tamil source rows came from the [OpenSLR 65 Tamil mirror](https://huggingface.co/datasets/deepdml/openslr65-tamil), train split; English rows came from [LibriSpeech ASR](https://huggingface.co/datasets/openslr/librispeech_asr), clean/test split (both **CC BY 4.0**). Dataset-provided transcripts and row IDs were retained in `poc/transcription/samples/human/manifest.json`. References were not independently verified by listening. Mixed clips concatenate separate human utterances and **do not test natural code-switching**.

## Measured Tiny vs Base benchmark (30/5 chunking, Chrome 159)

The Tiny benchmark (**18/18** runs) came from the user's browser report (`human-benchmark-2026-12-20.json`) rescored with the corrected Unicode-preserving WER tokenizer (`metrics.mjs`: NFC, preserve Unicode combining marks, remove zero-width format characters, fold case, strip punctuation). The Base benchmark (**18/18** runs) ran via automated Playwright Chrome (`channel: 'chrome'`, WebGPU + WASM, disposing each pipeline after inference to prevent OOM crash observed when holding WebGPU + WASM sessions simultaneously in `index.html`).

| Language | Backend | Tiny WER (1/2/3) | Base WER (1/2/3) | Tiny RTF (1/2/3) | Base RTF (1/2/3) | WER gate |
| --- | --- | --- | --- | --- | --- | --- |
| English | WebGPU (`fp32`) | 3.1%, 14.9%, 10.1% | 3.1%, 13.8%, 9.0% | 0.326, 0.429, 0.505 | 0.838, 0.895, 0.938 | **PASS** ≤25% (both) |
| English | WASM (`q8`) | 10.3%, 4.6%, 11.2% | 4.1%, 0.0%, 10.1% | 0.326, 0.390, 0.366 | 0.636, 0.766, 0.928 | **PASS** ≤25% (both) |
| Tamil | WebGPU (`fp32`) | 185.7%, 91.9%, 114.3% | 88.1%, 73.0%, 128.6% | 1.710, 0.889, 1.236 | **2.344, 2.110**, 1.807 | **FAIL** ≤40% (both); Base WebGPU fails RTF ≤2 on clips 1 & 2 |
| Tamil | WASM (`q8`) | 100.0%, 137.8%, 348.6% | 88.1%, 102.7%, 120.0% | 0.719, 0.942, 1.128 | 1.521, 1.508, 1.315 | **FAIL** ≤40% (both) |
| Mixed composite | WebGPU (`fp32`) | 35.9%, 10.0%, 31.8% | 31.3%, 5.0%, 22.7% | 0.275, 0.394, 0.203 | 0.599, 0.942, 0.513 | **PASS** ≤45% (both) |
| Mixed composite | WASM (`q8`) | 35.9%, 11.3%, **498.5%** | 31.3%, 7.5%, 22.7% | 0.334, 0.471, 0.670 | 0.834, 0.826, 0.864 | **Base PASS / Tiny FAIL** ≤45% |

## Model download sizes (measured from `transformers-cache`)

| Model | Shared tokenizer/config | `fp32` ONNX (WebGPU) | Total `fp32` download | `q8` ONNX (WASM) | Total `q8` download |
| --- | --- | --- | --- | --- | --- |
| `Xenova/whisper-tiny` | 2.64 MiB | 144.47 MiB | **147.11 MiB** | 38.96 MiB | **41.60 MiB** |
| `Xenova/whisper-base` | 2.64 MiB | 277.55 MiB | **280.19 MiB** | 73.35 MiB | **75.99 MiB** |

## Tamil hallucinations, missing speech, chunking, and timestamp investigation

Inspection of `@huggingface/transformers@3.8.1` (`_call_whisper`) and 40+ targeted diagnostic runs across Tamil and Mixed clips established the following root causes:

1. **Invalid timestamps & missing first ~27 s in Tiny (`tamil-human-1`)**: Even with chunking disabled (`tiny-none-webgpu` and `tiny-none-wasm-q8`), `tamil-human-1.wav` entered a repetition loop (`எடுப்பு` / `அனுக்கும்புத்தில்`) inside the first 30 s and emitted `[0, null]`. With `30/5` chunking (`step = 30 - 2*5 = 20 s`), Chunk 0 (`0..30 s`, usable `0..25 s`) lacked intermediate timestamps while Chunk 1 (`20..35.84 s`) emitted `[27.6, 29.6]` / `[34.48, null]` or `[28, null]`, causing `_decode_asr` to align the loop onto the tail timestamps.
2. **Quantization (`q8`) amplification**: Running Tiny WASM in `fp32` (`tiny-30-5-wasm-fp32`) eliminated the `q8` repetition loops on `tamil-human-2` (137.8% → 91.9%) and `tamil-human-3` (348.6% → 114.3%), matching WebGPU `fp32` bit-for-bit; Base WASM `fp32` similarly eliminated Base `q8` overlap duplication on `tamil-human-2` (102.7% → 73.0%) and ran faster than WebGPU (`1.106–1.203` vs `1.807–2.344` RTF).
3. **No-chunking (`none`) truncates speech after 30 s**: Without `chunk_length_s`, Whisper processes only the first 30.0 s, dropping the final sentences of 31–38 s clips (e.g., Base `mixed-human-3` WER worsened from `22.7%` to `48.5%`, and `tamil-human-1`/`tamil-human-3` omitted their last sentences).
4. **Why Base still fails Tamil (`73.0%–128.6%` WER)**: Base fixed all `null` timestamps (18/18 structural PASS) and Tiny-style infinite loops, but still exhibits severe phonetic/orthographic distortion on agglutinative Tamil words, plus Chunk 2 script-switching and English hallucination on `tamil-human-3` (`"Antham, Arasalam... we don't have any clue about it"`, 128.6%/120.0% WER vs 77.1%/82.9% on `0..30 s`). Neither `20/4` chunking (`82.9%–102.4%` Tamil WER, `[null]` tail on `tamil-human-3`), `no_repeat_ngram_size: 4` + `repetition_penalty: 1.15` (`88.6%–100.0%`, 2× `[null]` failures), nor silence pre-segmentation (hallucinated `"வார்க்கும்"`/`"பார்க்கும்"` loops on silent slices, `304.8%` WER on `tamil-human-1`) brought Tamil below the 40% gate.
5. **Missing Tamil speech in Mixed `auto` clips**: In `30/5` `auto` mode, Whisper locks `<|en|>` across the 30 s window and skips short Tamil utterances (`mixed-human-1` 31.3%, `mixed-human-3` 22.7%). Isolating segments via silence splitting prevented omission, but Base `auto` either translated Tamil to English or transliterated it to Latin script.

## Acceptance checks summary

| Check | Evidence and result |
| --- | --- |
| Accuracy (WER) | **FAIL:** Base passes English (0.0%–13.8%, gate ≤25%) and Mixed composite (5.0%–31.3%, gate ≤45%), but **fails Tamil** on all runs (73.0%–128.6%, gate ≤40%). Tiny fails Tamil (91.9%–348.6%) and Mixed WASM (498.5%). |
| Timestamp structure | **Base PASS (18/18)** on 30/5 human clips. **Tiny FAIL (5/18)**. On 4 s synthetic silence (`silence-4s.wav`), Base emitted `[0, 10]` (out-of-range > `dur + 1`). |
| Timestamp boundary accuracy | **FAIL (75.8% within 2 s):** Evaluated against acoustic utterance start/end spans on the 6 Tamil & Mixed clips (`128` boundaries): Base 30/5 matched **97/128 (75.8%)** (Tamil-only **63/76 = 82.9%**); Tiny 30/5 matched **56/128 (43.8%)**. Gate requires 90% within 2 s. |
| Latency (RTF ≤ 2) | **Base WASM PASS (9/9, RTF 0.636–1.521); Base WebGPU FAIL (2/3 Tamil clips >2: 2.344, 2.110).** Tiny PASS (18/18, RTF 0.203–1.710). |
| Peak memory (≤ 2 GB) | **FAIL on Base WebGPU:** With `transcriber.dispose()`, JS heap peaked at **596.1 MiB**, but OS process-tree memory (`Win32_Process` in Chrome 159) hit **2,475.9 MB WS (2,172.5 MB private)** in the renderer alone plus **2,315.5 MB WS (1,938.6 MB private)** in the GPU process (**5,158.2 MB total WS / 4,247.3 MB private**). Subsequent WASM run in the same browser showed **2,177.3 MB WS (1,862.4 MB private)** renderer + **1,812.0 MB private** retained in the GPU process. |
| Cache reuse | **PASS:** Persistent Chrome profile test across full browser restart on `http://localhost:8766` retained all 18 `transformers-cache` entries and completed Base WebGPU + WASM with **0 bytes** of external network transfer. |
| Privacy / network audit | **PASS (observed requests):** CDP `Network` tracking recorded **0 non-GET requests** and zero audio uploads across cold download, inference, and warm restart. |
| Media edge cases | `audio-4s.webm` (Opus) decoded and transcribed accurately. `video-only.webm` (audio-free) rejected `AudioContext.decodeAudioData` (`Unable to decode audio data`), requiring explicit audio-stream handling before product integration. `silence-4s.wav` returned `" [BLANK_AUDIO]"` with invalid `[0, 10]` timestamp. |
| Compatibility | Chrome 159 WebGPU and WASM verified. Headless Edge launch via Playwright failed (`Target page, context or browser has been closed`) inside sandbox; Firefox, Safari, and lower-RAM devices remain **UNTESTED**. |

## Best configuration & Phase 1A decision

- **Best English/Mixed-only PoC configuration**: `Xenova/whisper-base` (`q8` on WASM, `30/5` chunking, disposing pipeline after inference) — achieves 0.0%–10.1% English WER, 7.5%–31.3% Mixed WER, 9/9 RTF ≤2 (`0.636–1.521`), 18/18 structural timestamp validity, and avoids WebGPU's >2.0 RTF Tamil latency and >2 GB GPU/renderer overhead. (Using `fp32` on WASM further improves Tamil `tamil-human-2` from 102.7% to 73.0% at 280.19 MiB vs 75.99 MiB download, still failing the 40% gate.)
- **Multilingual Phase 1A Decision: NO-GO (Tamil deferred).** Neither `Xenova/whisper-tiny` nor `Xenova/whisper-base` meets the Phase 1A Tamil accuracy gate (≤40% WER), boundary accuracy gate (90% within 2 s), or WebGPU peak memory gate (≤2 GB).
- **English-First Phase 1A Decision: CONDITIONAL GO** — see [Phase 1A Approval Report](phase1a-approval-report.md) and [Phase 1B Live Transcription Plan](phase1b-live-transcription-plan.md). In a fresh WASM-only Chrome 159 session (`Xenova/whisper-base` `q8` WASM, `30/5`, `crossOriginIsolated: true`), English WER measured **4.1%, 0.0%, 10.1%** (5-min clip **3.9%**, WebM **6.2%**), RTF **0.235–0.252** (5-min **0.223**), boundary accuracy **26/26 (100.0%) within 2.0 s**, edited-video seek error **0.000 s**, and renderer memory **1,808.9–1,883.4 MB WS** with singleton/Worker reuse (reclaiming to **175.9 MB WS** on `worker.terminate()`), subject to dedicated Web Worker termination, same-origin bundling for offline use, and `Editor.jsx` cut-seam seek fix. No production code was modified or deployed.
