# Isolated transcription PoC

From the repository root on Windows, run `powershell -File poc/transcription/start.ps1`, then open `http://localhost:8765`. No production application files are used.

To regenerate optional local test data:

```powershell
powershell -File poc/transcription/generate-english.ps1
python poc/transcription/prepare-human.py
```

The human-sample command downloads a small CC BY 4.0 subset from the [Tamil OpenSLR 65 mirror](https://huggingface.co/datasets/deepdml/openslr65-tamil) and [LibriSpeech ASR](https://huggingface.co/datasets/openslr/librispeech_asr), then processes it locally with FFmpeg. It records source row IDs in `samples/human/manifest.json`. The mixed clips concatenate English and Tamil utterances; they are not natural code-switching. Sample audio, downloaded report JSON, and temporary files are ignored by Git.

Click **Run licensed human samples** for the Tiny benchmark or **Run Base comparison on licensed human samples** for Base. Each runs nine clips on WebGPU and WASM and downloads a JSON report. To re-score an existing browser report with corrected Tamil normalization:

```powershell
node poc/transcription/rescore.mjs path/to/browser-report.json path/to/rescored.json
```

Model inference stays in the browser. First use downloads model/runtime assets; the PoC is not an offline deployment.
