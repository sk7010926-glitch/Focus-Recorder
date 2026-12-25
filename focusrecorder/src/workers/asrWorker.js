let cachedPipeline = null;
let cachedKey = null;

function hasDecoderRepetitionLoop(result) {
  const text = String(result?.text ?? "").trim();
  const chunks = Array.isArray(result?.chunks) ? result.chunks : [];
  if (chunks.length >= 4) {
    let consecutiveDup = 1;
    let prev = "";
    for (const ch of chunks) {
      const norm = String(ch?.text ?? "").toLowerCase().replace(/[^a-z0-9\s]/g, "").trim();
      if (norm && norm === prev) {
        consecutiveDup += 1;
        if (consecutiveDup >= 4) return true;
      } else {
        consecutiveDup = 1;
        prev = norm;
      }
    }
  }
  const words = text.toLowerCase().replace(/[^a-z0-9\s]/g, " ").trim().split(/\s+/).filter(Boolean);
  if (words.length >= 20) {
    const uniqueRatio = new Set(words).size / words.length;
    if (uniqueRatio < 0.32) return true;
    const trigramCounts = new Map();
    for (let i = 0; i <= words.length - 3; i += 1) {
      const tri = `${words[i]} ${words[i + 1]} ${words[i + 2]}`;
      const c = (trigramCounts.get(tri) ?? 0) + 1;
      if (c >= 4) return true;
      trigramCounts.set(tri, c);
    }
  }
  return false;
}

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
      numThreads = 2,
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

    const transcribeSlice = async (slicePcm) => {
      let res = await cachedPipeline(slicePcm, {
        task: "transcribe",
        language: "english",
        return_timestamps: true,
        chunk_length_s: chunkLengthS,
        stride_length_s: strideLengthS,
      });
      let retried = false;
      if (hasDecoderRepetitionLoop(res)) {
        res = await cachedPipeline(slicePcm, {
          task: "transcribe",
          language: "english",
          return_timestamps: true,
          chunk_length_s: chunkLengthS,
          stride_length_s: strideLengthS,
          max_new_tokens: 200,
          repetition_penalty: 1.22,
          condition_on_previous_text: false,
        });
        retried = true;
      }
      return { res, retried };
    };

    const inferStart = performance.now();
    let rawResult;
    let retriedLoopSegments = 0;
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
        const { res: segResult, retried } = await transcribeSlice(seg.pcm);
        if (retried) retriedLoopSegments += 1;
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
      const { res, retried } = await transcribeSlice(pcm);
      rawResult = res;
      if (retried) retriedLoopSegments = 1;
    }
    const inferMs = performance.now() - inferStart;

    self.postMessage({
      id,
      type: "result",
      rawResult,
      retriedLoopSegments,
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
