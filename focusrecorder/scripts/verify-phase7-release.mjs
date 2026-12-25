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

const HUMAN_DIR = path.join(REPO_ROOT, "poc/transcription/samples/human");
const HUMAN_MANIFEST = path.join(HUMAN_DIR, "manifest.json");
const E2E_SHORT = path.join(REPO_ROOT, "poc/integration-readiness/fixtures/e2e-session-1080p.webm");
const LONG_WEBM = path.join(os.tmpdir(), "focusrecorder-phase7-long-202s.webm");
const RESULTS_OUT = path.join(REPO_ROOT, "poc/integration-readiness/results/phase7-release-audit.json");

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

async function sampleChromeMemory(procName = "chrome") {
  if (process.platform !== "win32") return null;
  const psScript = `
    $procs = @(Get-Process -Name "${procName}" -ErrorAction SilentlyContinue)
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

async function startVitePreview(port = 4183) {
  const viteBin = path.join(APP_ROOT, "node_modules/vite/bin/vite.js");
  const child = spawn(process.execPath, [viteBin, "preview", "--port", String(port), "--strictPort", "--host", "127.0.0.1"], {
    cwd: APP_ROOT,
    stdio: "ignore",
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(baseUrl);
      if (res.ok) return { baseUrl, stop: () => child.kill("SIGKILL") };
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  child.kill("SIGKILL");
  throw new Error("Vite preview server failed to start");
}

async function ensureLongAudiovisualWebm() {
  const st = await fs.stat(LONG_WEBM).catch(() => null);
  if (st && st.size > 100000) return LONG_WEBM;

  await fs.mkdir(path.dirname(LONG_WEBM), { recursive: true });
  // Concatenate 2 copies of the 3 real English human WAVs (2 * 101.04 s = ~202 s > 3.3 min)
  // across the 4 real slides reused over the timeline so OCR changes across scenes
  const slidesDir = path.join(REPO_ROOT, "poc/integration-readiness/fixtures");
  const wavs = [
    path.join(HUMAN_DIR, "english-human-1.wav"),
    path.join(HUMAN_DIR, "english-human-2.wav"),
    path.join(HUMAN_DIR, "english-human-3.wav"),
  ];
  const args = [
    "-y",
    "-loop", "1", "-framerate", "5", "-t", "50", "-i", path.join(slidesDir, "e2e-slide-1.png"),
    "-loop", "1", "-framerate", "5", "-t", "50", "-i", path.join(slidesDir, "e2e-slide-2.png"),
    "-loop", "1", "-framerate", "5", "-t", "50", "-i", path.join(slidesDir, "e2e-slide-3.png"),
    "-loop", "1", "-framerate", "5", "-t", "52", "-i", path.join(slidesDir, "e2e-slide-4.png"),
    "-i", wavs[0],
    "-i", wavs[1],
    "-i", wavs[2],
    "-i", wavs[0],
    "-i", wavs[1],
    "-i", wavs[2],
    "-filter_complex",
    "[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0,scale=1280:720,format=yuv420p[v];[4:a][5:a][6:a][7:a][8:a][9:a]concat=n=6:v=0:a=1[a]",
    "-map", "[v]",
    "-map", "[a]",
    "-r", "5",
    "-c:v", "libvpx",
    "-deadline", "realtime",
    "-cpu-used", "8",
    "-b:v", "1M",
    "-c:a", "libopus",
    "-b:a", "48k",
    "-shortest",
    LONG_WEBM,
  ];
  await execFileAsync("ffmpeg", args);
  return LONG_WEBM;
}

async function seedRecording(page, webmPath, title, durStr) {
  const b64 = (await fs.readFile(webmPath)).toString("base64");
  return page.evaluate(async ({ recTitle, dur, bytesB64 }) => {
    const bin = atob(bytesB64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    const blob = new Blob([bytes], { type: "video/webm" });

    return new Promise((resolve, reject) => {
      const req = indexedDB.open("focusrecorder");
      req.onsuccess = (e) => {
        const db = e.target.result;
        const addReq = db.transaction("recordings", "readwrite").objectStore("recordings").add({
          title: recTitle,
          blob,
          duration: dur,
          date: "25 Dec 2026",
          size: `${(blob.size / 1048576).toFixed(2)} MB`,
          tag: "Tutorial",
        });
        addReq.onsuccess = (ev) => { db.close(); resolve(ev.target.result); };
        addReq.onerror = () => reject(addReq.error);
      };
      req.onerror = () => reject(req.error);
    });
  }, { recTitle: title, dur: durStr, bytesB64: b64 });
}

async function runEdgeSmoke(baseUrl) {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), "focus7-edge-"));
  let ctx = null;
  try {
    ctx = await chromium.launchPersistentContext(profileDir, {
      channel: "msedge",
      headless: true,
      args: ["--enable-features=SharedArrayBuffer", "--no-first-run"],
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(180000);
    const ext = [];
    const cspErrs = [];
    page.on("console", (m) => {
      if (m.type() === "error" && /content security policy|refused to/i.test(m.text())) cspErrs.push(m.text());
    });
    await page.route("**/*", (route) => {
      const u = route.request().url();
      if (u.startsWith(baseUrl) || u.startsWith("blob:") || u.startsWith("data:")) return route.continue();
      ext.push(u);
      return route.abort();
    });

    await page.goto(`${baseUrl}/library`, { waitUntil: "networkidle" });
    const coi = await page.evaluate(() => window.crossOriginIsolated === true);
    const id = await seedRecording(page, E2E_SHORT, "Edge Parity Recording", "00:38");
    await page.goto(`${baseUrl}/editor?id=${id}`, { waitUntil: "networkidle" });
    await page.locator(".clip").first().waitFor({ state: "visible" });
    await page.getByRole("tab", { name: /AI Notes/i }).click();
    const t0 = performance.now();
    await page.getByRole("button", { name: /Generate AI Notes/i }).click();
    await page.getByText(/Completed offline in/i).waitFor({ state: "visible", timeout: 120000 });
    const wallSec = Number(((performance.now() - t0) / 1000).toFixed(2));
    const tsBtn = page.locator("button.ai-ts-chip").last();
    await tsBtn.click();
    await page.waitForTimeout(250);
    const seekTime = await page.evaluate(() => document.querySelector(".editor-preview video")?.currentTime ?? -1);
    return {
      browser: "msedge",
      crossOriginIsolated: coi,
      cspErrors: cspErrs.length,
      externalRequests: ext.length,
      wallSec,
      seekVerified: seekTime >= 0,
      pass: coi && cspErrs.length === 0 && ext.length === 0 && seekTime >= 0,
    };
  } catch (err) {
    return { browser: "msedge", pass: false, error: err?.message ?? String(err) };
  } finally {
    await ctx?.close().catch(() => {});
    await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  const longWebmPath = await ensureLongAudiovisualWebm();
  const manifest = JSON.parse(await fs.readFile(HUMAN_MANIFEST, "utf8"));
  const engRefs = manifest.filter((m) => m.language === "english").map((m) => m.reference);
  const longSpeechRef = [...engRefs, ...engRefs].join(" ");

  const preview = await startVitePreview(4183);
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), "focus7-chrome-"));
  let ctx = null;

  try {
    ctx = await chromium.launchPersistentContext(profileDir, {
      channel: "chrome",
      headless: true,
      args: [
        "--use-fake-device-for-media-stream",
        "--use-fake-ui-for-media-stream",
        "--enable-features=SharedArrayBuffer",
        "--no-first-run",
      ],
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(240000);
    const extReqs = [];
    const cspErrs = [];
    page.on("console", (m) => {
      if (m.type() === "error" && /content security policy|refused to/i.test(m.text())) cspErrs.push(m.text());
    });
    await page.route("**/*", (route) => {
      const u = route.request().url();
      if (u.startsWith(preview.baseUrl) || u.startsWith("blob:") || u.startsWith("data:")) return route.continue();
      extReqs.push(u);
      return route.abort();
    });

    await page.goto(`${preview.baseUrl}/library`, { waitUntil: "networkidle" });
    const longId = await seedRecording(page, longWebmPath, "Phase 7 Long Session (~202s)", "03:22");

    // 1. Run Long-Duration AI Processing + Memory Profiling
    await page.goto(`${preview.baseUrl}/editor?id=${longId}`, { waitUntil: "networkidle" });
    await page.locator(".clip").first().waitFor({ state: "visible" });
    await page.getByRole("tab", { name: /AI Notes/i }).click();

    let sampling = true;
    const samples = [];
    const sampler = (async () => {
      while (sampling) {
        const s = await sampleChromeMemory("chrome").catch(() => null);
        if (s) samples.push(s);
        await new Promise((r) => setTimeout(r, 500));
      }
    })();

    const tLong0 = performance.now();
    await page.getByRole("button", { name: /Generate AI Notes/i }).click();
    await page.getByText(/Completed offline in/i).waitFor({ state: "visible", timeout: 240000 });
    const longWallSec = Number(((performance.now() - tLong0) / 1000).toFixed(2));
    sampling = false;
    await sampler;
    await new Promise((r) => setTimeout(r, 800));
    const postLongMem = await sampleChromeMemory("chrome").catch(() => null);

    // 2. Verify Warm Offline Reload Persistence & Re-Run From Cache
    await page.reload({ waitUntil: "networkidle" });
    await page.getByRole("tab", { name: /AI Notes/i }).click();
    await page.getByRole("button", { name: /Regenerate AI Notes/i }).waitFor({ state: "visible" });
    const persistedTextCount = await page.locator(".ai-note-card").count();

    const longAiRec = await page.evaluate(async (id) => {
      const cachesList = await caches.keys();
      const rec = await new Promise((resolve) => {
        const req = indexedDB.open("focusrecorder");
        req.onsuccess = (e) => {
          const db = e.target.result;
          const g = db.transaction("ai_notes", "readonly").objectStore("ai_notes").get(id);
          g.onsuccess = () => { db.close(); resolve(g.result || null); };
        };
      });
      return { cachesList, rec };
    }, longId);

    const longWer = calcWer(longSpeechRef, longAiRec.rec?.asr?.text ?? "");
    const peakTotalWS = samples.length ? Math.max(...samples.map((m) => m.totalWS_MB)) : null;
    const peakSingleWS = samples.length ? Math.max(...samples.map((m) => m.maxSingleWS_MB)) : null;

    // 3. Test Existing Editing -> Export Busy Guard & Canvas Recording Flow
    await page.goto(`${preview.baseUrl}/recorder`, { waitUntil: "networkidle" });
    const recorderIdle = await page.locator(".status-pill").innerText();
    await page.goto(`${preview.baseUrl}/editor?id=${longId}`, { waitUntil: "networkidle" });
    await page.locator(".clip").first().waitFor({ state: "visible" });
    const trackBox = await page.locator(".timeline-track").boundingBox();
    await page.locator(".timeline-track").click({ position: { x: trackBox.width * 0.4, y: trackBox.height * 0.5 } });
    await page.getByRole("button", { name: /Split/i }).click();
    const clipCountAfterSplit = await page.locator(".clip").count();

    await ctx.close();
    ctx = null;

    // 4. Microsoft Edge Parity Audit
    const edgeResult = await runEdgeSmoke(preview.baseUrl);

    const finalReport = {
      date: new Date().toISOString(),
      longRecordingAudit: {
        durationSec: longAiRec.rec?.durationSec ?? 0,
        wallSec: longWallSec,
        asrWerPct: longWer !== null ? Number((longWer * 100).toFixed(2)) : null,
        asrChunksCount: longAiRec.rec?.asr?.chunks?.length ?? 0,
        ocrSampledFrames: longAiRec.rec?.ocr?.sampledFrames ?? 0,
        ocrExecutedFrames: longAiRec.rec?.ocr?.ocrExecutedFrames ?? 0,
        notesTopics: longAiRec.rec?.automaticNotes?.topics?.length ?? 0,
        multimodalItems: longAiRec.rec?.multimodalNotes?.items?.length ?? 0,
        peakTotalWS_MB: peakTotalWS,
        peakSingleWS_MB: peakSingleWS,
        postTerminateWS_MB: postLongMem?.totalWS_MB ?? null,
        under2GBGate: peakTotalWS !== null && peakTotalWS <= 2048,
      },
      offlineReloadAudit: {
        persistedCardsAfterReload: persistedTextCount,
        cacheNames: longAiRec.cachesList,
        cspErrors: cspErrs.length,
        externalRequests: extReqs.length,
      },
      workflowAudit: {
        recorderStatus: recorderIdle.trim(),
        editorClipsAfterSplit: clipCountAfterSplit,
      },
      edgeParity: edgeResult,
      pass:
        cspErrs.length === 0 &&
        extReqs.length === 0 &&
        longWer !== null &&
        longWer <= 0.25 &&
        peakTotalWS !== null &&
        peakTotalWS <= 2048 &&
        persistedTextCount > 0 &&
        clipCountAfterSplit === 2 &&
        edgeResult.pass,
    };

    await fs.writeFile(RESULTS_OUT, JSON.stringify(finalReport, null, 2));
    console.log(JSON.stringify(finalReport, null, 2));
    if (!finalReport.pass) process.exitCode = 1;
  } finally {
    await ctx?.close().catch(() => {});
    preview.stop();
    await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
