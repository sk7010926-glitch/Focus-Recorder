let transformersMod = null;
let transcriber = null;
let loadedModel = null;
let loadedThreads = null;
let disposed = false;

self.onmessage = async (e) => {
  const msg = e.data || {};
  try {
    if (msg.type === 'init') {
      const model = msg.model || 'Xenova/whisper-base';
      const threads = Number(msg.numThreads) || 4;
      if (!transcriber || loadedModel !== model || loadedThreads !== threads) {
        if (transcriber) {
          try { await transcriber.dispose?.(); } catch {}
        }
        const t0 = performance.now();
        let lastErr = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            if (!transformersMod) {
              transformersMod = await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1');
            }
            const { pipeline, env } = transformersMod;
            if (env?.backends?.onnx?.wasm) {
              env.backends.onnx.wasm.numThreads = threads;
            }
            transcriber = await pipeline('automatic-speech-recognition', model, {
              device: 'wasm',
              dtype: 'q8',
              progress_callback: (p) => {
                if (p.status === 'progress' || p.status === 'initiate' || p.status === 'done') {
                  self.postMessage({ type: 'progress', file: p.file, status: p.status, loaded: p.loaded ?? null, total: p.total ?? null });
                }
              },
            });
            lastErr = null;
            break;
          } catch (err) {
            lastErr = err;
            if (attempt < 3) {
              self.postMessage({ type: 'progress', file: model, status: 'initiate', loaded: 0, total: 0 });
              await new Promise((r) => setTimeout(r, 2000 * attempt));
            }
          }
        }
        if (lastErr) throw lastErr;
        loadedModel = model;
        loadedThreads = threads;
        self.postMessage({ type: 'ready', model, numThreads: threads, loadMs: +(performance.now() - t0).toFixed(1) });
      } else {
        self.postMessage({ type: 'ready', model, numThreads: threads, loadMs: 0 });
      }
      return;
    }

    if (msg.type === 'transcribe') {
      if (disposed || !transcriber) {
        self.postMessage({ type: 'error', id: msg.id, message: 'Worker pipeline not initialized' });
        return;
      }
      const t0 = performance.now();
      const raw = await transcriber(msg.pcm, {
        task: 'transcribe',
        language: 'english',
        chunk_length_s: 30,
        stride_length_s: 5,
        return_timestamps: true,
      });
      const inferMs = +(performance.now() - t0).toFixed(1);
      self.postMessage({
        type: 'result',
        id: msg.id,
        kind: msg.kind,
        inferMs,
        raw,
      });
      return;
    }

    if (msg.type === 'dispose') {
      disposed = true;
      if (transcriber) {
        try { await transcriber.dispose?.(); } catch {}
        transcriber = null;
      }
      self.postMessage({ type: 'disposed' });
    }
  } catch (err) {
    self.postMessage({
      type: 'error',
      id: msg.id ?? null,
      message: err?.message || String(err),
    });
  }
};
