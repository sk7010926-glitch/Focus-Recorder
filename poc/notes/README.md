# Phase 4 Isolated Browser-Local Automatic Notes PoC

Generates structured, section-by-section Automatic Notes with topic segmentation, formal definitions, key points, concrete examples, syntax-preserved code snippets, timestamps, and grounded `evidenceRefs` on top of Phase 1A Whisper, Phase 2 Tesseract OCR, and Phase 3 `extractive-mmr`.

## Components

- `notes-engine.mjs`: Preprocessing & incomplete fragment stitching, cross-modal duplicate collapse, topic segmentation & grounded heading derivation, typed element classification, Markdown rendering, and `Editor.jsx` edited-timeline seek alignment.
- `notes-metrics.mjs`: Quantitative quality evaluator (hallucination rate, lexical grounding, citation support, topic boundary recall, code token preservation, pairwise redundancy, distinct structural value vs Phase 3 `extractive-mmr`).
- `holdout-fixtures.mjs`: Blind holdout domain recordings (`lecture`, `meeting`, `coding_tutorial`, `research`) plus 5 edge cases (45-min long session, incomplete transcript, noisy OCR, repeated content, empty input).
- `index.html` / `notes-app.mjs` / `start.ps1`: Interactive COOP/COEP browser UI.
- `run-phase4-notes.mjs`: Automated Chrome benchmark & `Win32_Process` / CDP verification runner saving results to `poc/notes/results/phase4-notes-audit.json`.

## Manual Launch

```powershell
powershell -ExecutionPolicy Bypass -File poc/notes/start.ps1
```

Open `http://127.0.0.1:8771/notes/index.html`.
