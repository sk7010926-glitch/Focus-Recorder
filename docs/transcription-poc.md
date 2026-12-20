# Phase 1A transcription PoC — NO-GO

## Scope and reproducibility

The isolated harness is in `poc/transcription/`; production files were not changed. [Setup and regeneration commands](../poc/transcription/README.md) recreate the test data. Generated audio, downloaded model files, browser reports, and temporary files are excluded from Git. The original browser report was saved locally as `poc/transcription/results/human-benchmark-2026-12-20.json` and left unchanged; this path is **ignored and will not exist in a fresh checkout**. A re-score can be regenerated with `node poc/transcription/rescore.mjs <browser-report.json> <output.json>`.

The browser harness uses [Transformers.js 3.8.1](https://huggingface.co/docs/transformers.js/v3.8.1/en/installation) and multilingual `Xenova/whisper-tiny`; it now also offers [multilingual `Xenova/whisper-base`](https://huggingface.co/Xenova/whisper-base). It decodes locally to mono 16 kHz, runs WebGPU or WASM, requests segment timestamps, and records WER, RTF, JS heap, cache and visible request diagnostics. The default remains 30-second chunks with 5-second overlap; no-chunking is an untested diagnostic. First use downloads code/model assets. No paid API or cloud inference is used.

## Human-speech data

Nine local 16 kHz WAV composites were assembled: three English (**37.76/32.17/31.11 s**), three Tamil (**35.84/32.43/33.45 s**), and three mixed English/Tamil (**31.20/31.40/33.69 s**). Tamil source rows came from the [OpenSLR 65 Tamil mirror](https://huggingface.co/datasets/deepdml/openslr65-tamil), train split; English rows came from [LibriSpeech ASR](https://huggingface.co/datasets/openslr/librispeech_asr), clean/test split. Both dataset cards identify **CC BY 4.0**; see also the [original LibriSpeech license](https://www.openslr.org/12). Dataset-provided transcripts and row IDs were retained in the locally generated manifest. References were not independently verified by listening. Mixed clips concatenate separate human utterances and **do not test natural code-switching**. A separate local FFmpeg `flite` English synthetic set is available but was not used for the human benchmark.

## Measured Tiny benchmark

The user ran the normal browser's one-click workflow. It completed **18/18** inferences: nine clips × WebGPU/WASM. The original browser WER tokenizer stripped Tamil combining marks, so the original WER values are preserved in the ignored browser report and corrected values below were recomputed without rerunning inference. The corrected tokenizer uses NFC, preserves Unicode combining marks, removes zero-width format characters, folds case, and strips punctuation. Regression tests cover Tamil vowels, zero-width characters, English punctuation and substitutions.

| Language | Backend | Corrected WER, clips 1/2/3 | RTF, clips 1/2/3 | WER gate |
| --- | --- | --- | --- | --- |
| English | WebGPU | 3.1%, 14.9%, 10.1% | 0.326, 0.429, 0.505 | **PASS** ≤25% |
| English | WASM | 10.3%, 4.6%, 11.2% | 0.326, 0.390, 0.366 | **PASS** ≤25% |
| Tamil | WebGPU | 185.7%, 91.9%, 114.3% | 1.710, 0.889, 1.236 | **FAIL** ≤40% |
| Tamil | WASM | 100.0%, 137.8%, 348.6% | 0.719, 0.942, 1.128 | **FAIL** ≤40% |
| Mixed composite | WebGPU | 35.9%, 10.0%, 31.8% | 0.275, 0.394, 0.203 | **PASS** ≤45% |
| Mixed composite | WASM | 35.9%, 11.3%, 498.5% | 0.334, 0.471, 0.670 | **FAIL** ≤45% |

WER can exceed 100% when insertions exceed the reference length. All 18 runs met the **RTF ≤2** threshold. An earlier single English WebGPU run, 13.8659 s audio, measured load **2.092 s**, inference **3.8146 s**, RTF **0.2751**, WER **24%**, seven cached entries, zero visible model transfer and zero non-GET fetch requests; it is separate from the nine-sample benchmark.

## Other acceptance checks

| Check | Evidence and result |
| --- | --- |
| Timestamp structure | **FAIL:** 5/18 runs had missing, nonmonotonic or out-of-range timestamps. One Tamil WASM run repeated a short phrase many times and returned `[28, null]`. Hand-labelled boundary accuracy (90% within 2 s) is **UNTESTED**. |
| Latency | **PASS:** RTF range 0.203–1.710 across all 18 runs. |
| Memory | Maximum *reported JS heap after inference* was about **1,027 MiB**. Peak browser process/GPU memory against the ≤2 GB gate is **UNTESTED**. |
| Cache | Nine model entries in Cache Storage, zero visible model transfer and no visible model resource requests during the benchmark. Persistent reuse after browser restart and actual transfer bytes are **UNTESTED**. |
| Privacy | Zero non-GET `fetch` calls recorded. The guard cannot observe every browser network API or prove zero audio uploads; a full network audit is **UNTESTED**. |
| Compatibility | WebGPU and WASM completed all runs on this device. Other browsers/devices are **UNTESTED**. |

## Optimization status and decision

The severe Tamil repetition and missing timestamp are confirmed in the saved Tiny output. Because 31–38 s clips cross the 30 s/5 s chunk boundary, chunking is a possible contributor, **not a proven cause**. The Base and no-chunking controls are ready, but the user could not run that comparison now. Base WER, RTF, timestamp validity, memory and model size are **UNTESTED**. The earlier headless Chromium launch failed with `spawn EPERM`; it was not retried. Normal Chrome/Edge did not expose an automation endpoint, so browser inference required one user click.

No best all-language configuration can be selected from measured evidence. Tiny passes English but fails Tamil, and one mixed WASM clip fails. **Phase 1A remains NO-GO** until a configuration meets the original accuracy, timestamp, memory, cache, privacy and compatibility criteria. No production integration or deployment occurred.
