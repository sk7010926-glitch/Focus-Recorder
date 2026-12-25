let cachedPipeline = null;
let cachedKey = null;

self.addEventListener('message', async (ev) => {
  const { id, type, payload } = ev.data ?? {};
  if (type !== 'transcribe') return;

  try {
    const {
      pcm,
      origin,
      modelId = 'Xenova/whisper-base',
      dtype = 'q8',
      numThreads = 4,
      chunkLengthS = 30,
      strideLengthS = 5,
    } = payload;

    const key = `${modelId}:${dtype}:${numThreads}`;
    const loadStart = performance.now();
    let loadMs = 0;

    if (!cachedPipeline || cachedKey !== key) {
      const mod = await import(`${origin}/vendor/transformers/transformers.min.js`);
      mod.env.allowLocalModels = true;
      mod.env.allowRemoteModels = false;
      mod.env.useBrowserCache = true;
      mod.env.localModelPath = `${origin}/vendor/models/`;
      if (mod.env?.backends?.onnx?.wasm) {
        mod.env.backends.onnx.wasm.wasmPaths = `${origin}/vendor/transformers/`;
        mod.env.backends.onnx.wasm.numThreads = numThreads;
      }

      self.postMessage({ id, type: 'progress', detail: `Loading ${modelId} (${dtype}) from same-origin assets` });
      cachedPipeline = await mod.pipeline('automatic-speech-recognition', modelId, {
        dtype,
        device: 'wasm',
      });
      cachedKey = key;
      loadMs = performance.now() - loadStart;
    }

    const inferStart = performance.now();
    self.postMessage({ id, type: 'progress', detail: 'Running Whisper WASM inference' });
    const rawResult = await cachedPipeline(pcm, {
      task: 'transcribe',
      language: 'english',
      return_timestamps: true,
      chunk_length_s: chunkLengthS,
      stride_length_s: strideLengthS,
    });
    const inferMs = performance.now() - inferStart;

    self.postMessage({
      id,
      type: 'result',
      rawResult,
      loadMs,
      inferMs,
    });
  } catch (err) {
    self.postMessage({
      id,
      type: 'error',
      message: String(err?.message ?? err),
    });
  }
});
