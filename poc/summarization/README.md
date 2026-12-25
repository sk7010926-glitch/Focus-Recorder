# Phase 3 Isolated Browser-Local Summarization PoC

Evaluates deterministic extractive multimodal summarization (`extractive-mmr`), browser-local ONNX seq2seq (`Xenova/flan-t5-small` `q8`), and causal instruction LLM (`onnx-community/SmolLM2-360M-Instruct` `q4` raw and hybrid-grounded) using FocusRecorder's Phase 1A Whisper transcripts and Phase 2 Tesseract OCR segments.

## Components

- `summary-metrics.mjs` / `summary-metrics.test.mjs`: Factual grounding audit (`entityHallucinationRate`, `lexicalGroundingRate`, `citationSupportRate`, `timestampCoverageRate`, `keyFactCoverage`, `ocrOnlyFactCoverage`).
- `extractive-summarizer.mjs` / `extractive-summarizer.test.mjs`: Multimodal timeline ingestion, BM25/TF-IDF + cross-modal corroboration + unique visual data + domain cue + MMR ranking with verbatim `evidenceRefs` and `Editor.jsx` edited-timeline seek mapping.
- `hybrid-grounding.mjs`: Post-hoc timestamp/citation matching and entity-hallucination filtering for generative outputs.
- `fixtures.mjs`: Domain fixtures (`lecture`, `meeting`, `coding_tutorial`, `research`) plus loader integration for real Phase 1A/Phase 2 results.
- `index.html` / `summarizer-app.mjs` / `start.ps1`: COOP/COEP browser harness.
- `run-phase3-summarization.mjs`: Automated Chrome benchmark, `Win32_Process` memory audit, CDP network privacy & warm-cache verification writing `poc/summarization/results/phase3-summarization-audit.json`.

## Manual Launch

```powershell
powershell -ExecutionPolicy Bypass -File poc/summarization/start.ps1
```

Open `http://127.0.0.1:8771/summarization/index.html`.
