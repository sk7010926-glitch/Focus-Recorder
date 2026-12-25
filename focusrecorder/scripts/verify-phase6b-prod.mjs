import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const APP_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(APP_ROOT, "..");
const require = createRequire(path.join(REPO_ROOT, "package.json"));
const { chromium } = require("playwright");

const E2E_WEBM = path.join(REPO_ROOT, "poc/integration-readiness/fixtures/e2e-session-1080p.webm");
const HUMAN_MANIFEST = path.join(REPO_ROOT, "poc/transcription/samples/human/manifest.json");
const RESULTS_FILE = path.join(APP_ROOT, "../poc/integration-readiness/results/phase6b-prod-audit.json");

function normalizeWords(s) {
  return String(s ?? "")
    .toLocaleLowerCase()
    .normalize("NFC")
    .replace(/[\u200B-\u200D\uFEFF]/gu, "")
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
    .trim()
    .split(/\s+/u)
    .filter(Boolean);
}

function calcWer(ref, hyp) {
  const a = normalizeWords(ref);
  const b = normalizeWords(hyp);
  const d = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) d[i][0] = i;
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] !== b[j - 1]));
    }
  }
  return a.length ? d[a.length][b.length] / a.length : null;
}

async function sampleChromeMemory() {
  if (process.platform !== "win32") return null;
  const psScript = `
    $procs = @(Get-Process -Name chrome -ErrorAction SilentlyContinue)
    $totalWS = ($procs | Measure-Object -Property WorkingSet64 -Sum).Sum
    $totalPriv = ($procs | Measure-Object -Property PrivateMemorySize64 -Sum).Sum
    $maxSingleWS = ($procs | Measure-Object -Property WorkingSet64 -Maximum).Maximum
    [PSCustomObject]@{
      processCount = $procs.Count
      totalWS_MB = [math]::Round($totalWS / 1MB, 2)
      totalPriv_MB = [math]::Round($totalPriv / 1MB, 2)
      maxSingleWS_MB = [math]::Round($maxSingleWS / 1MB, 2)
    } | ConvertTo-Json -Compress
  `;
  const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript]);
  return JSON.parse(stdout.trim());
}

async function startVitePreview(port = 4179) {
  const viteBin = path.join(APP_ROOT, "node_modules/vite/bin/vite.js");
  const child = spawn(process.execPath, [viteBin, "preview", "--port", String(port), "--strictPort", "--host", "127.0.0.1"], {
    cwd: APP_ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(baseUrl);
      if (res.ok) return { baseUrl, stop: () => child.kill("SIGKILL") };
    } catch {
      /* waiting for preview server */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  child.kill("SIGKILL");
  throw new Error("Vite preview server failed to start on port " + port);
}

async function main() {
  const webmBuf = await fs.readFile(E2E_WEBM);
  const webmB64 = webmBuf.toString("base64");
  const manifest = JSON.parse(await fs.readFile(HUMAN_MANIFEST, "utf8"));
  const speechRef = manifest[0]?.reference ?? "";

  const preview = await startVitePreview(4179);
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), "focusrec-6b-prod-"));
  let context = null;

  try {
    context = await chromium.launchPersistentContext(profileDir, {
      channel: "chrome",
      headless: true,
      args: [
        "--disable-quic",
        "--enable-features=SharedArrayBuffer",
        "--no-first-run",
        "--no-default-browser-check",
      ],
    });

    const page = await context.newPage();
    page.setDefaultTimeout(180000);

    const cspErrors = [];
    const pageErrors = [];
    const externalRequests = [];

    page.on("pageerror", (err) => pageErrors.push(err?.message ?? String(err)));
    page.on("console", (msg) => {
      if (msg.type() === "error" && /content security policy|refused to/i.test(msg.text())) {
        cspErrors.push(msg.text());
      }
    });

    await page.route("**/*", (route) => {
      const url = route.request().url();
      if (
        url.startsWith(preview.baseUrl) ||
        url.startsWith("blob:") ||
        url.startsWith("data:")
      ) {
        return route.continue();
      }
      externalRequests.push(url);
      return route.abort();
    });

    // Listen for DOM securitypolicyviolation events inside page
    await page.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener("securitypolicyviolation", (e) => {
        window.__cspViolations.push({
          violatedDirective: e.violatedDirective,
          blockedURI: e.blockedURI,
        });
      });
    });

    await page.goto(`${preview.baseUrl}/library`, { waitUntil: "networkidle" });
    const coi = await page.evaluate(() => window.crossOriginIsolated === true);
    const baselineMem = await sampleChromeMemory();

    // Seed real 1080p session into IndexedDB
    const recId = await page.evaluate(async (b64) => {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: "video/webm" });

      return new Promise((resolve, reject) => {
        const req = indexedDB.open("focusrecorder");
        req.onsuccess = (e) => {
          const db = e.target.result;
          const addReq = db.transaction("recordings", "readwrite").objectStore("recordings").add({
            title: "Phase 6B Benchmark Recording",
            blob,
            duration: "00:38",
            date: "23 Dec 2026",
            size: `${(blob.size / 1048576).toFixed(2)} MB`,
            tag: "Demo",
          });
          addReq.onsuccess = (ev) => {
            const id = ev.target.result;
            db.close();
            resolve(id);
          };
          addReq.onerror = () => reject(addReq.error);
        };
        req.onerror = () => reject(req.error);
      });
    }, webmB64);

    await page.goto(`${preview.baseUrl}/editor?id=${recId}`, { waitUntil: "networkidle" });
    await page.locator(".clip").first().waitFor({ state: "visible" });
    await page.getByRole("tab", { name: /AI Notes/i }).click();

    let sampling = true;
    const memSamples = [];
    const sampler = (async () => {
      while (sampling) {
        const snap = await sampleChromeMemory().catch(() => null);
        if (snap) memSamples.push(snap);
        await new Promise((r) => setTimeout(r, 400));
      }
    })();

    const tStart = performance.now();
    await page.getByRole("button", { name: /Generate AI Notes/i }).click();
    await page.getByText(/Completed offline in/i).waitFor({ state: "visible", timeout: 180000 });
    const wallMs = Math.round(performance.now() - tStart);

    sampling = false;
    await sampler;
    await new Promise((r) => setTimeout(r, 1000));
    const postAiMem = await sampleChromeMemory().catch(() => null);

    const audit = await page.evaluate(async (id) => {
      const cacheKeys = typeof caches !== "undefined" ? await caches.keys() : [];
      const cacheEntries = [];
      for (const k of cacheKeys) {
        const c = await caches.open(k);
        const ks = await c.keys();
        cacheEntries.push({ cache: k, entries: ks.length });
      }
      const aiRec = await new Promise((resolve) => {
        const req = indexedDB.open("focusrecorder");
        req.onsuccess = (e) => {
          const db = e.target.result;
          const g = db.transaction("ai_notes", "readonly").objectStore("ai_notes").get(id);
          g.onsuccess = () => {
            db.close();
            resolve(g.result || null);
          };
        };
      });
      return {
        cspViolations: window.__cspViolations || [],
        cacheEntries,
        aiRec,
      };
    }, recId);

    const werScore = calcWer(speechRef, audit.aiRec?.asr?.text ?? "");
    const peakTotalWS = memSamples.length ? Math.max(...memSamples.map((m) => m.totalWS_MB)) : null;
    const peakTotalPriv = memSamples.length ? Math.max(...memSamples.map((m) => m.totalPriv_MB)) : null;
    const peakSingleWS = memSamples.length ? Math.max(...memSamples.map((m) => m.maxSingleWS_MB)) : null;

    await fs.mkdir(path.dirname(RESULTS_FILE), { recursive: true });
    // Inspect dist/ai-assets bundle inventory & response headers for deployment feasibility
    const distAssetsDir = path.join(APP_ROOT, "dist/ai-assets");
    const distFiles = [];
    async function walk(dir) {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) await walk(full);
        else {
          const st = await fs.stat(full);
          distFiles.push({
            rel: path.relative(distAssetsDir, full).replace(/\\/g, "/"),
            bytes: st.size,
          });
        }
      }
    }
    await walk(distAssetsDir);
    const totalDistBytes = distFiles.reduce((s, f) => s + f.bytes, 0);
    const largestDist = distFiles.reduce((m, f) => (f.bytes > m.bytes ? f : m), { rel: "", bytes: 0 });
    const headerProbeRes = await fetch(`${preview.baseUrl}/ai-assets/transformers/transformers.min.js`);
    const headerAudit = {
      status: headerProbeRes.status,
      coop: headerProbeRes.headers.get("cross-origin-opener-policy"),
      coep: headerProbeRes.headers.get("cross-origin-embedder-policy"),
      corp: headerProbeRes.headers.get("cross-origin-resource-policy"),
      cspPresent: Boolean(headerProbeRes.headers.get("content-security-policy")),
    };

    const report = {
      date: new Date().toISOString(),
      buildMode: "vite-preview-dist",
      crossOriginIsolated: coi,
      cspErrorsCount: cspErrors.length + (audit.cspViolations?.length ?? 0),
      pageErrorsCount: pageErrors.length,
      externalRequestCount: externalRequests.length,
      assetDistribution: {
        fileCount: distFiles.length,
        totalMiB: Number((totalDistBytes / 1048576).toFixed(2)),
        largestFile: largestDist.rel,
        largestFileMiB: Number((largestDist.bytes / 1048576).toFixed(2)),
        under100MiBVercelFileLimit: largestDist.bytes < 100 * 1024 * 1024,
        headers: headerAudit,
      },
      wallSec: Number((wallMs / 1000).toFixed(2)),
      asrModel: audit.aiRec?.modelVersions?.asr ?? null,
      asrWerPct: werScore !== null ? Number((werScore * 100).toFixed(2)) : null,
      asrChunksCount: audit.aiRec?.asr?.chunks?.length ?? 0,
      ocrExecutedFrames: audit.aiRec?.ocr?.ocrExecutedFrames ?? 0,
      ocrDedupSkipPct: Number(((audit.aiRec?.ocr?.dedupSkipRate ?? 0) * 100).toFixed(2)),
      summaryBulletsCount: audit.aiRec?.summary?.bullets?.length ?? 0,
      notesTopicsCount: audit.aiRec?.automaticNotes?.topics?.length ?? 0,
      multimodalItemsCount: audit.aiRec?.multimodalNotes?.items?.length ?? 0,
      memory: {
        baseline: baselineMem,
        peakTotalWS_MB: peakTotalWS,
        peakTotalPriv_MB: peakTotalPriv,
        peakSingleWS_MB: peakSingleWS,
        postAiTerminate: postAiMem,
        under2GBGate: peakTotalWS !== null && peakTotalWS <= 2048,
      },
      cacheEntries: audit.cacheEntries,
      pass:
        coi &&
        cspErrors.length === 0 &&
        (audit.cspViolations?.length ?? 0) === 0 &&
        pageErrors.length === 0 &&
        externalRequests.length === 0 &&
        distFiles.filter((f) => f.rel !== "THIRD_PARTY_NOTICES.txt").length === 15 &&
        largestDist.bytes < 100 * 1024 * 1024 &&
        werScore !== null &&
        werScore <= 0.25 &&
        peakTotalWS !== null &&
        peakTotalWS <= 2048,
    };
    await fs.writeFile(RESULTS_FILE, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    if (!report.pass) process.exitCode = 1;
  } finally {
    await context?.close().catch(() => {});
    preview.stop();
    await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
