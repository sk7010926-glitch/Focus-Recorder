let cachedPipeline = null;
let cachedKey = null;

self.addEventListener("message", async (ev) => {
  const { id, type, payload } = ev.data ?? {};
  if (type !== "transcribe") return;

  try {
    const {
      pcm,
      segments,
      origin,
      modelId = "Xenova/whisper-tiny",
      dtype = "q8",
      numThreads = 1,
      chunkLengthS = 28,
      strideLengthS = 4,
    } = payload;

    const key = `${modelId}:${dtype}:${numThreads}`;
    const loadStart = performance.now();
    let loadMs = 0;

    if (!cachedPipeline || cachedKey !== key) {
      // Load strictly from same-origin /ai-assets/ — never contact remote CDNs or HuggingFace Hub
      const mod = await import(`${origin}/ai-assets/transformers/transformers.min.js`);
      mod.env.allowLocalModels = true;
      mod.env.allowRemoteModels = false;
      mod.env.useBrowserCache = true;
      mod.env.localModelPath = `${origin}/ai-assets/models/`;
      if (mod.env?.backends?.onnx?.wasm) {
        mod.env.backends.onnx.wasm.wasmPaths = `${origin}/ai-assets/transformers/`;
        mod.env.backends.onnx.wasm.numThreads = numThreads;
      }

      self.postMessage({
        id,
        type: "progress",
        detail: `Loading ${modelId} (${dtype}, ${numThreads}t) offline`,
      });
      cachedPipeline = await mod.pipeline("automatic-speech-recognition", modelId, {
        dtype,
        device: "wasm",
      });
      cachedKey = key;
      loadMs = performance.now() - loadStart;
    }

    const inferStart = performance.now();
    let rawResult;
    if (Array.isArray(segments) && segments.length > 0) {
      const mergedChunks = [];
      const textParts = [];
      for (let idx = 0; idx < segments.length; idx += 1) {
        const seg = segments[idx];
        self.postMessage({
          id,
          type: "progress",
          detail: `Transcribing English speech (${idx + 1}/${segments.length})`,
        });
        const segResult = await cachedPipeline(seg.pcm, {
          task: "transcribe",
          language: "english",
          return_timestamps: true,
          chunk_length_s: chunkLengthS,
          stride_length_s: strideLengthS,
        });
        const segText = String(segResult?.text ?? "").trim();
        if (segText) textParts.push(segText);
        const segChunks = Array.isArray(segResult?.chunks) && segResult.chunks.length > 0
          ? segResult.chunks
          : (segText ? [{ timestamp: [0, seg.endSec - seg.startSec], text: segText }] : []);
        for (const ch of segChunks) {
          const [relStart, relEnd] = Array.isArray(ch?.timestamp) ? ch.timestamp : [0, null];
          const absStart = Math.max(seg.startSec, Math.min(seg.endSec, seg.startSec + (Number.isFinite(relStart) ? relStart : 0)));
          const absEnd = Math.max(absStart, Math.min(seg.endSec, Number.isFinite(relEnd) ? seg.startSec + relEnd : seg.endSec));
          mergedChunks.push({
            timestamp: [+absStart.toFixed(3), +absEnd.toFixed(3)],
            text: ch?.text ?? "",
          });
        }
      }
      rawResult = { text: textParts.join(" ").trim(), chunks: mergedChunks };
    } else {
      self.postMessage({ id, type: "progress", detail: "Transcribing English speech locally" });
      rawResult = await cachedPipeline(pcm, {
        task: "transcribe",
        language: "english",
        return_timestamps: true,
        chunk_length_s: chunkLengthS,
        stride_length_s: strideLengthS,
      });
    }
    const inferMs = performance.now() - inferStart;

    self.postMessage({
      id,
      type: "result",
      rawResult,
      loadMs,
      inferMs,
    });
  } catch (err) {
    self.postMessage({
      id,
      type: "error",
      message: String(err?.message ?? err),
    });
  }
});
