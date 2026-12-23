# Phase 5 Isolated Timestamp-Based Multimodal Notes PoC

Extends verified Phase 1A/2/3/4 pipelines with delayed-speech & overlapping speech ↔ visual evidence alignment, modality conflict detection, bounded duplicate merge spans (`<= 120 s`), cut-seam-accurate edited-timeline navigation (`split_gap`, contiguous split, trim/delete), and source provenance tracking (`spoken`, `visual`, `combined`, `combined_conflict`).

## Manual Launch

```powershell
powershell -ExecutionPolicy Bypass -File poc/multimodal-notes/start.ps1
```

Open `http://127.0.0.1:8771/multimodal-notes/index.html`.
