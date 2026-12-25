import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ASSETS_DIR = path.resolve(__dirname, "../public/ai-assets");

export const AI_ASSET_MANIFEST = [
  {
    rel: "transformers/transformers.min.js",
    url: "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/transformers.min.js",
    bytes: 888173,
    sha256: "aa5002b70e789798da263f5f99c62bd3e8fcd0c119258a493c40c180648365fa",
    license: "Apache-2.0 (@huggingface/transformers 3.8.1)",
  },
  {
    rel: "transformers/ort-wasm-simd-threaded.jsep.wasm",
    url: "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/ort-wasm-simd-threaded.jsep.wasm",
    bytes: 21596019,
    sha256: "c46655e8a94afc45338d4cb2b840475f88e5012d524509916e505079c00bfa39",
    license: "MIT (ONNX Runtime Web 1.21 WASM via Transformers.js 3.8.1)",
  },
  {
    rel: "transformers/ort-wasm-simd-threaded.jsep.mjs",
    url: "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/ort-wasm-simd-threaded.jsep.mjs",
    bytes: 44484,
    sha256: "08fb86ec433c78bfb032c5d84a68b8e8e5a8d81268fa39e24314179a5767a5b9",
    license: "MIT (ONNX Runtime Web 1.21 MJS via Transformers.js 3.8.1)",
  },
  {
    rel: "models/Xenova/whisper-tiny/config.json",
    url: "https://huggingface.co/Xenova/whisper-tiny/resolve/main/config.json",
    bytes: 2248,
    sha256: "2b2e4e519084e0ea028b19b153f95202735a971870d6844aa26e559edd292e94",
    license: "MIT / Apache-2.0 (OpenAI Whisper Tiny / Xenova ONNX)",
  },
  {
    rel: "models/Xenova/whisper-tiny/preprocessor_config.json",
    url: "https://huggingface.co/Xenova/whisper-tiny/resolve/main/preprocessor_config.json",
    bytes: 339,
    sha256: "a6a76d28c93edb273669eb9e0b0636a2bddbb1272c3261e47b7ca6dfdbac1b8d",
    license: "MIT / Apache-2.0",
  },
  {
    rel: "models/Xenova/whisper-tiny/generation_config.json",
    url: "https://huggingface.co/Xenova/whisper-tiny/resolve/main/generation_config.json",
    bytes: 3716,
    sha256: "68ac791fcb4999461a313472125042934656240ba1cba7d1c2627fcbb19ac24c",
    license: "MIT / Apache-2.0",
  },
  {
    rel: "models/Xenova/whisper-tiny/tokenizer_config.json",
    url: "https://huggingface.co/Xenova/whisper-tiny/resolve/main/tokenizer_config.json",
    bytes: 282683,
    sha256: "2a4c4281cf9f51ac6ccc406fdc711a087afe6530f671fa7b80953edc498275ce",
    license: "MIT / Apache-2.0",
  },
  {
    rel: "models/Xenova/whisper-tiny/tokenizer.json",
    url: "https://huggingface.co/Xenova/whisper-tiny/resolve/main/tokenizer.json",
    bytes: 2480466,
    sha256: "27fc476bfe7f17299480be2273fc0608e4d5a99aba2ab5dec5374b4482d1a566",
    license: "MIT / Apache-2.0",
  },
  {
    rel: "models/Xenova/whisper-tiny/onnx/encoder_model_quantized.onnx",
    url: "https://huggingface.co/Xenova/whisper-tiny/resolve/main/onnx/encoder_model_quantized.onnx",
    bytes: 10124910,
    sha256: "fd9d995b9dcb0520f0dbf6cf68651af639fc385f594d9d876e69ca2802dc438e",
    license: "MIT / Apache-2.0",
  },
  {
    rel: "models/Xenova/whisper-tiny/onnx/decoder_model_merged_quantized.onnx",
    url: "https://huggingface.co/Xenova/whisper-tiny/resolve/main/onnx/decoder_model_merged_quantized.onnx",
    bytes: 30727765,
    sha256: "6c0c125986b007d2e3734bec84c18bda0152071b90b87fadac6d7764499927a0",
    license: "MIT / Apache-2.0",
  },
  {
    rel: "tesseract/tesseract.min.js",
    url: "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js",
    bytes: 66695,
    sha256: "a8e29918d098b2b06e1012bdaeffb4aec0445c5d5654709023e0bd1f442a80e8",
    license: "Apache-2.0 (tesseract.js 5.1.1)",
  },
  {
    rel: "tesseract/worker.min.js",
    url: "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js",
    bytes: 123724,
    sha256: "aca1229639fc9907d86f96e825955a2b7c5716d17f3bc3acd71f9c7ab66181fc",
    license: "Apache-2.0 (tesseract.js 5.1.1)",
  },
  {
    rel: "tesseract/core/tesseract-core-simd-lstm.wasm.js",
    url: "https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.0/tesseract-core-simd-lstm.wasm.js",
    bytes: 3938656,
    sha256: "18797eef96bab787636c40b53efaa445cf5ca1c97abd735c4fd8dc3d03652959",
    license: "Apache-2.0 (tesseract.js-core 5.1.0)",
  },
  {
    rel: "tesseract/core/tesseract-core-lstm.wasm.js",
    url: "https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.0/tesseract-core-lstm.wasm.js",
    bytes: 3938276,
    sha256: "50ec33088c93e69135b09917072c1b2c8cb77eb256946f16723cf6a83c7f8e49",
    license: "Apache-2.0 (tesseract.js-core 5.1.0)",
  },
  {
    rel: "tesseract/lang/eng.traineddata.gz",
    url: "https://tessdata.projectnaptha.com/4.0.0/eng.traineddata.gz",
    bytes: 10923060,
    sha256: "ed350f3752f81ee8f38769edc14d92d997dababe23b565c59879372cc46a2468",
    license: "Apache-2.0 (Tesseract tessdata 4.0.0)",
  },
];

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

async function verifyExistingFile(filePath, entry) {
  const st = await fs.stat(filePath).catch(() => null);
  if (!st || !st.isFile() || st.size !== entry.bytes) return false;
  const buf = await fs.readFile(filePath);
  return sha256Hex(buf) === entry.sha256;
}

export async function stageAssets(targetDir = process.env.FOCUSRECORDER_AI_ASSETS_DIR || DEFAULT_ASSETS_DIR) {
  let verified = 0;
  let downloaded = 0;
  let totalBytes = 0;

  for (const entry of AI_ASSET_MANIFEST) {
    const dest = path.join(targetDir, entry.rel);
    if (await verifyExistingFile(dest, entry)) {
      verified += 1;
      totalBytes += entry.bytes;
      continue;
    }

    await fs.mkdir(path.dirname(dest), { recursive: true });
    let buf = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const res = await fetch(entry.url, { redirect: "follow" });
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${entry.url}`);
        const candidate = Buffer.from(await res.arrayBuffer());
        const actualSha = sha256Hex(candidate);
        if (candidate.length !== entry.bytes || actualSha !== entry.sha256) {
          throw new Error(
            `Checksum mismatch for ${entry.rel}: got ${candidate.length}B (${actualSha}), expected ${entry.bytes}B (${entry.sha256})`
          );
        }
        buf = candidate;
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (attempt < 3) await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
    if (!buf) throw lastErr ?? new Error(`Failed staging ${entry.url}`);

    const tmp = `${dest}.part`;
    await fs.writeFile(tmp, buf);
    await fs.rename(tmp, dest);
    downloaded += 1;
    totalBytes += buf.length;
    console.log(`[stage-ai-assets] Downloaded & verified ${entry.rel} (${(buf.length / 1048576).toFixed(2)} MiB)`);
  }

  console.log(
    `[stage-ai-assets] Verified SHA-256: ${verified} existing, ${downloaded} downloaded, ${(totalBytes / 1048576).toFixed(2)} MiB total`
  );
  return { verified, downloaded, totalMiB: Number((totalBytes / 1048576).toFixed(2)) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  stageAssets().catch((err) => {
    console.error("[stage-ai-assets] Failed:", err?.message ?? err);
    process.exitCode = 1;
  });
}
