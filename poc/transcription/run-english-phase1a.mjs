import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';

const execFileAsync = promisify(execFile);
const require = createRequire(path.resolve('package.json'));
const { chromium } = require('playwright');

const POC_DIR = path.resolve('poc/transcription');
const RESULTS_DIR = path.join(POC_DIR, 'results');
const TMP_DIR = path.join(POC_DIR, '_tmp_eng');
fs.mkdirSync(RESULTS_DIR, { recursive: true });
fs.mkdirSync(TMP_DIR, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
};

function startServer(rootDir, { port = 8767, coopCoep = false } = {}) {
  const srv = http.createServer((req, res) => {
    const cleanUrl = (req.url || '/').split('?')[0];
    const rel = cleanUrl === '/' ? 'index.html' : cleanUrl.replace(/^\/+/, '');
    const filePath = path.resolve(rootDir, rel);
    if (!filePath.startsWith(rootDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream' };
    if (coopCoep) {
      headers['Cross-Origin-Opener-Policy'] = 'same-origin';
      headers['Cross-Origin-Embedder-Policy'] = 'require-corp';
      headers['Cross-Origin-Resource-Policy'] = 'cross-origin';
    }
    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve(srv)));
}

async function sampleChromeMemory(profileToken) {
  try {
    const cmd = `$all = Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'chrome' }; $roots = @($all | Where-Object { $_.CommandLine -like '*${profileToken}*' } | Select-Object -ExpandProperty ProcessId); $pids = [System.Collections.Generic.HashSet[int]]::new(); foreach($r in $roots){ [void]$pids.Add([int]$r) }; $changed = $true; while($changed){ $changed = $false; foreach($p in $all){ if($pids.Contains([int]$p.ParentProcessId) -and -not $pids.Contains([int]$p.ProcessId)){ [void]$pids.Add([int]$p.ProcessId); $changed = $true } } }; $matched = @($all | Where-Object { $pids.Contains([int]$_.ProcessId) }); $matched | ForEach-Object { $t = if($_.CommandLine -match '--type=([^\\s]+)'){$matches[1]}else{'browser'}; [pscustomobject]@{ pid=$_.ProcessId; type=$t; wsMB=[math]::Round($_.WorkingSetSize/1MB,1); privMB=[math]::Round($_.PrivatePageCount/1MB,1) } } | ConvertTo-Json -Compress`;
    const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-Command', cmd], { timeout: 6000 });
    const parsed = JSON.parse(stdout || '[]');
    const procs = Array.isArray(parsed) ? parsed : [parsed];
    return {
      procs,
      totalWsMB: +procs.reduce((s, p) => s + (p.wsMB || 0), 0).toFixed(1),
      totalPrivMB: +procs.reduce((s, p) => s + (p.privMB || 0), 0).toFixed(1),
    };
  } catch {
    return null;
  }
}

async function attachNetworkTracker(context, page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  const pending = new Map();
  const events = [];
  cdp.on('Network.requestWillBeSent', (ev) => {
    pending.set(ev.requestId, { url: ev.request.url, method: ev.request.method, type: ev.type, status: null, encodedBytes: 0, fromDiskCache: false });
  });
  cdp.on('Network.responseReceived', (ev) => {
    const item = pending.get(ev.requestId);
    if (!item) return;
    item.status = ev.response.status;
    item.fromDiskCache = !!ev.response.fromDiskCache;
  });
  cdp.on('Network.loadingFinished', (ev) => {
    const item = pending.get(ev.requestId);
    if (!item) return;
    item.encodedBytes = ev.encodedDataLength || 0;
    events.push(item);
    pending.delete(ev.requestId);
  });
  cdp.on('Network.loadingFailed', (ev) => {
    const item = pending.get(ev.requestId);
    if (!item) return;
    item.error = ev.errorText || 'failed';
    events.push(item);
    pending.delete(ev.requestId);
  });
  return {
    snapshot: () => [...events, ...pending.values()],
    reset: () => { events.length = 0; },
  };
}

function summarizeNetwork(events) {
  const nonGet = events.filter((e) => e.method !== 'GET');
  const external = events.filter((e) => !e.url.startsWith('http://127.0.0.1') && !e.url.startsWith('http://localhost') && !e.url.startsWith('blob:') && !e.url.startsWith('data:'));
  const failed = events.filter((e) => e.error || (e.status && e.status >= 400));
  return {
    totalRequests: events.length,
    nonGetCount: nonGet.length,
    nonGetUrls: nonGet.map((e) => `${e.method} ${e.url}`),
    externalRequestCount: external.length,
    externalTransferredBytes: external.reduce((s, e) => s + (e.encodedBytes || 0), 0),
    failedCount: failed.length,
    failedUrls: failed.map((e) => ({ url: e.url.split('?')[0], status: e.status, error: e.error })),
  };
}

async function ffprobeDuration(filePath) {
  const { stdout } = await execFileAsync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', filePath]);
  return parseFloat(stdout.trim());
}

async function fetchEnglishGroundTruthSpans(manifest) {
  console.log('--- Fetching LibriSpeech source row durations for ground-truth English boundaries ---');
  const resp = await fetch('https://datasets-server.huggingface.co/first-rows?dataset=openslr%2Flibrispeech_asr&config=clean&split=test');
  if (!resp.ok) throw new Error(`datasets-server HTTP ${resp.status}`);
  const data = await resp.json();
  const byRow = new Map();
  for (const r of data.rows || []) {
    byRow.set(r.row_idx, r.row);
  }

  const spansByClip = {};
  for (const item of manifest.filter((x) => x.language === 'english')) {
    const fn = item.url.split('/').pop();
    const utts = [];
    let t = 0;
    for (const src of item.sources) {
      const row = byRow.get(src.row);
      const audioSrc = Array.isArray(row.audio) ? row.audio[0]?.src : row.audio?.src;
      const tmpWav = path.join(TMP_DIR, `src-row-${src.row}.audio`);
      if (!fs.existsSync(tmpWav)) {
        const ab = await (await fetch(audioSrc)).arrayBuffer();
        fs.writeFileSync(tmpWav, Buffer.from(ab));
      }
      const dur = await ffprobeDuration(tmpWav);
      utts.push({ row: src.row, start: +t.toFixed(3), end: +(t + dur).toFixed(3), duration: +dur.toFixed(3), text: row.text });
      t += dur;
    }
    spansByClip[fn] = { declaredDuration: item.durationSeconds, sumRowDuration: +t.toFixed(3), utterances: utts };
    console.log(`  ${fn}: sumRowDur=${t.toFixed(3)}s vs manifest=${item.durationSeconds}s (${utts.length} utterances)`);
  }
  return spansByClip;
}

async function buildTestFixtures(manifest) {
  console.log('--- Building local English test fixtures (WebM, trimmed WebM, silence, speech+silence, 5-min WAV) ---');
  const eng1 = path.join(POC_DIR, 'samples/human/english-human-1.wav');
  const eng2 = path.join(POC_DIR, 'samples/human/english-human-2.wav');
  const eng3 = path.join(POC_DIR, 'samples/human/english-human-3.wav');

  // 1. 4s pure silence WAV & audio-free WebM
  const silenceWav = path.join(TMP_DIR, 'silence-4s.wav');
  const videoOnlyWebm = path.join(TMP_DIR, 'video-only.webm');
  await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '4', silenceWav]);
  await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=navy:s=320x240:r=15', '-t', '4', '-c:v', 'libvpx', videoOnlyWebm]);

  // 2. Speech + 12s silence + Speech WAV (for interior silence hallucination guard test)
  const silence12Wav = path.join(TMP_DIR, 'silence-12s.wav');
  await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '12', silence12Wav]);
  const speechSilList = path.join(TMP_DIR, 'speech-sil.txt');
  const segA = path.join(TMP_DIR, 'segA.wav');
  const segB = path.join(TMP_DIR, 'segB.wav');
  await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', eng1, '-t', '10', segA]);
  await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', eng2, '-t', '10', segB]);
  fs.writeFileSync(speechSilList, `file '${segA.replace(/'/g, "'\\''")}'\nfile '${silence12Wav.replace(/'/g, "'\\''")}'\nfile '${segB.replace(/'/g, "'\\''")}'\n`);
  const speechSilenceWav = path.join(TMP_DIR, 'english-speech-silence.wav');
  await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', speechSilList, '-ar', '16000', '-ac', '1', speechSilenceWav]);

  // 3. WebM video with English speech (english-human-1.wav) + Exported trimmed WebM ([3..12] + [19..33] = 23s)
  const engVideoWebm = path.join(TMP_DIR, 'english-video-1.webm');
  await execFileAsync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=37.76',
    '-i', eng1, '-c:v', 'libvpx', '-c:a', 'libopus', '-shortest', engVideoWebm,
  ]);
  const trimPart1 = path.join(TMP_DIR, 'trim-p1.webm');
  const trimPart2 = path.join(TMP_DIR, 'trim-p2.webm');
  const engVideoTrimmedWebm = path.join(TMP_DIR, 'english-video-1-trimmed.webm');
  await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', '3', '-t', '9', '-i', engVideoWebm, '-c:v', 'libvpx', '-c:a', 'libopus', trimPart1]);
  await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', '19', '-t', '14', '-i', engVideoWebm, '-c:v', 'libvpx', '-c:a', 'libopus', trimPart2]);
  const trimList = path.join(TMP_DIR, 'trim-list.txt');
  fs.writeFileSync(trimList, `file '${trimPart1.replace(/'/g, "'\\''")}'\nfile '${trimPart2.replace(/'/g, "'\\''")}'\n`);
  await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', trimList, '-c', 'copy', engVideoTrimmedWebm]);

  // 4. 5-minute (~303s) long English WAV (3x english-human-1,2,3 concatenated)
  const engRefs = manifest.filter((x) => x.language === 'english').map((x) => x.reference);
  const longRef = [...engRefs, ...engRefs, ...engRefs].join(' ');
  const longList = path.join(TMP_DIR, 'long-5m.txt');
  fs.writeFileSync(
    longList,
    [eng1, eng2, eng3, eng1, eng2, eng3, eng1, eng2, eng3].map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n') + '\n'
  );
  const longWav = path.join(TMP_DIR, 'english-long-5m.wav');
  await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', longList, '-ar', '16000', '-ac', '1', longWav]);
  const longDur = await ffprobeDuration(longWav);
  console.log(`  5-minute clip duration: ${longDur.toFixed(2)}s`);

  return { silenceWav, videoOnlyWebm, speechSilenceWav, engVideoWebm, engVideoTrimmedWebm, longWav, longDur, longRef };
}

async function runWithMemorySampling(profileToken, fn) {
  let peakMem = null;
  let active = true;
  const poller = (async () => {
    while (active) {
      const m = await sampleChromeMemory(profileToken);
      if (m && (!peakMem || m.totalWsMB > peakMem.totalWsMB)) peakMem = m;
      await new Promise((r) => setTimeout(r, 1200));
    }
  })();
  try {
    const result = await fn();
    active = false;
    await poller;
    const after = await sampleChromeMemory(profileToken);
    if (after && (!peakMem || after.totalWsMB > peakMem.totalWsMB)) peakMem = after;
    return { result, peakMem, afterMem: after };
  } finally {
    active = false;
  }
}

async function main() {
  const profileToken = 'focusrecorder-wasm-only-profile';
  const profileDir = path.join(os.tmpdir(), profileToken);
  fs.rmSync(profileDir, { recursive: true, force: true });
  fs.mkdirSync(profileDir, { recursive: true });

  const manifest = JSON.parse(fs.readFileSync(path.join(POC_DIR, 'samples/human/manifest.json'), 'utf8'));
  const groundTruthSpans = await fetchEnglishGroundTruthSpans(manifest);
  const fixtures = await buildTestFixtures(manifest);

  const audit = {
    startedAt: new Date().toISOString(),
    candidateConfig: { model: 'Xenova/whisper-base', dtype: 'q8', backend: 'wasm', chunking: '30/5' },
    coopCoepCheck: null,
    englishCandidateRuns: null,
    boundaryAccuracy: null,
    freshWasmMemoryAudit: { baseline: null, duringEnglish3Clips: null, duringLong5Min: null, disposalCycles: [] },
    edgeCases: {},
    editedVideoSeekValidation: null,
    longRecording5Min: null,
    workerResponsivenessCheck: null,
    offlineRestartCacheCheck: null,
    networkPrivacyAudit: null,
  };

  // First test COOP/COEP header compatibility (matches focusrecorder/vercel.json & vite.config.js)
  let srv = await startServer(POC_DIR, { port: 8767, coopCoep: true });
  let baseUrl = 'http://localhost:8767';
  let context = await chromium.launchPersistentContext(profileDir, { channel: 'chrome', headless: true });

  try {
    let page = await context.newPage();
    let tracker = await attachNetworkTracker(context, page);
    page.on('pageerror', (err) => console.error('[pageerror]', err.message));

    await page.goto(`${baseUrl}/index.html`, { waitUntil: 'networkidle' });
    const coiStatus = await page.evaluate(async () => {
      try {
        const m = await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1');
        return { crossOriginIsolated, transformersLoaded: !!m.pipeline, sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined' };
      } catch (e) {
        return { crossOriginIsolated, transformersLoaded: false, error: e.message };
      }
    });
    console.log('COOP/COEP compatibility check:', coiStatus);
    audit.coopCoepCheck = coiStatus;

    // If COEP: require-corp blocked jsdelivr, restart server without COEP for remaining PoC tests and record blocker!
    if (!coiStatus.transformersLoaded) {
      await context.close();
      srv.close();
      srv = await startServer(POC_DIR, { port: 8767, coopCoep: false });
      context = await chromium.launchPersistentContext(profileDir, { channel: 'chrome', headless: true });
      page = await context.newPage();
      tracker = await attachNetworkTracker(context, page);
      await page.goto(`${baseUrl}/index.html`, { waitUntil: 'networkidle' });
    }

    // 1. Baseline fresh WASM-only memory before any model load
    audit.freshWasmMemoryAudit.baseline = await sampleChromeMemory(profileToken);
    console.log('Fresh WASM-only baseline OS memory:', audit.freshWasmMemoryAudit.baseline?.totalWsMB, 'MB WS,', audit.freshWasmMemoryAudit.baseline?.totalPrivMB, 'MB Priv');

    // 2. Run single-click #englishCandidate workflow (3 human English clips, Base q8 WASM 30/5)
    console.log('--- Running #englishCandidate (Base q8 WASM 30/5 on 3 English human clips) ---');
    const candExec = await runWithMemorySampling(profileToken, async () => {
      await page.click('#englishCandidate');
      await page.waitForFunction(() => {
        const st = document.getElementById('status')?.textContent || '';
        return st.startsWith('English candidate complete') || st.startsWith('English candidate error');
      }, null, { timeout: 10 * 60 * 1000 });
      return JSON.parse(await page.textContent('#out'));
    });
    audit.englishCandidateRuns = candExec.result;
    audit.freshWasmMemoryAudit.duringEnglish3Clips = {
      peakMem: candExec.peakMem,
      afterMem: candExec.afterMem,
    };
    console.log('English candidate peak OS memory:', candExec.peakMem?.totalWsMB, 'MB WS,', candExec.peakMem?.totalPrivMB, 'MB Priv');
    for (const r of candExec.result.runs) {
      console.log(`  ${r.file.name}: WER=${(r.accuracy.wordErrorRate * 100).toFixed(1)}% RTF=${r.realTimeFactor.toFixed(3)} TS=${r.acceptance.timestampStructure.status} Heap=${(r.heapAfterInference / 1048576).toFixed(1)}MB`);
    }

    // 3. Evaluate English timestamp boundary accuracy against exact LibriSpeech source-row spans
    const boundaryDetails = [];
    let totalUtteranceBounds = 0;
    let matchedWithin2s = 0;
    for (const r of candExec.result.runs) {
      const fn = r.file.name;
      const gt = groundTruthSpans[fn];
      const chunks = r.result?.chunks || [];
      const starts = chunks.map((c) => c.timestamp[0]);
      const ends = chunks.map((c) => c.timestamp[1]);
      let clipMatched = 0;
      const clipTotal = gt.utterances.length * 2;
      const diffs = [];
      for (const u of gt.utterances) {
        const startDiff = Math.min(...starts.map((s) => Math.abs(s - u.start)));
        const endDiff = Math.min(...ends.map((e) => Math.abs(e - u.end)));
        if (startDiff <= 2.0) clipMatched++;
        if (endDiff <= 2.0) clipMatched++;
        diffs.push({ row: u.row, start: u.start, end: u.end, startErr: +startDiff.toFixed(3), endErr: +endDiff.toFixed(3) });
      }
      totalUtteranceBounds += clipTotal;
      matchedWithin2s += clipMatched;
      boundaryDetails.push({ file: fn, matched: clipMatched, total: clipTotal, pct: +((100 * clipMatched) / clipTotal).toFixed(1), diffs });
      console.log(`  Boundary accuracy ${fn}: ${clipMatched}/${clipTotal} (${((100 * clipMatched) / clipTotal).toFixed(1)}%) within 2.0s`);
    }
    audit.boundaryAccuracy = {
      matchedWithin2s,
      totalBoundaries: totalUtteranceBounds,
      pctWithin2s: +((100 * matchedWithin2s) / totalUtteranceBounds).toFixed(1),
      gatePass: matchedWithin2s / totalUtteranceBounds >= 0.9,
      details: boundaryDetails,
    };

    // 4. Edge cases via #run UI: silence-4s.wav, video-only.webm, english-speech-silence.wav
    console.log('--- Testing Silence, Hallucination Guards, and Audio-Free Media via index.html UI ---');
    async function runFileThroughUI(filePath, lang = 'english', ref = '') {
      await page.setInputFiles('#file', filePath);
      await page.selectOption('#model', 'Xenova/whisper-base');
      await page.selectOption('#backend', 'wasm');
      await page.selectOption('#chunking', '30/5');
      await page.selectOption('#lang', lang);
      await page.fill('#reference', ref);
      await page.click('#run');
      await page.waitForFunction(() => !document.getElementById('run').disabled, null, { timeout: 5 * 60 * 1000 });
      return JSON.parse(await page.textContent('#out'));
    }

    audit.edgeCases.silenceOnly = await runFileThroughUI(fixtures.silenceWav, 'english', '');
    audit.edgeCases.audioFreeWebm = await runFileThroughUI(fixtures.videoOnlyWebm, 'english', '');
    audit.edgeCases.speechWith12sSilence = await runFileThroughUI(fixtures.speechSilenceWav, 'english', '');
    console.log('  silence-4s.wav -> outcome:', audit.edgeCases.silenceOnly.outcome, 'skipped:', audit.edgeCases.silenceOnly.skippedInference, 'chunks:', audit.edgeCases.silenceOnly.result?.chunks?.length);
    console.log('  video-only.webm -> outcome:', audit.edgeCases.audioFreeWebm.outcome, 'reason:', audit.edgeCases.audioFreeWebm.reason);
    console.log('  english-speech-silence.wav -> outcome:', audit.edgeCases.speechWith12sSilence.outcome, 'guardStats:', audit.edgeCases.speechWith12sSilence.result?.guardStats, 'chunks:', audit.edgeCases.speechWith12sSilence.result?.chunks?.map((c) => c.timestamp));

    // 5. Edited-video seek mapping validation on real <video> elements in Chrome
    console.log('--- Testing Edited-Video Seek Mapping on WebM <video> elements ---');
    const uneditedWebmReport = await runFileThroughUI(fixtures.engVideoWebm, 'english', manifest[0].reference);
    const trimmedWebmReport = await runFileThroughUI(fixtures.engVideoTrimmedWebm, 'english', '');

    const webmB64 = fs.readFileSync(fixtures.engVideoWebm).toString('base64');
    const trimmedB64 = fs.readFileSync(fixtures.engVideoTrimmedWebm).toString('base64');

    const seekResults = await page.evaluate(async ({ webmB64, trimmedB64, chunks }) => {
      const { mapTranscriptToEditedTimeline, editedTimeToOriginalTime } = await import('./pipeline-guards.mjs');
      const clips = [
        { id: 'seg1', startTime: 3, endTime: 12 },
        { id: 'seg2', startTime: 19, endTime: 33 },
      ];
      const mapped = mapTranscriptToEditedTimeline(chunks, clips);

      async function makeVideo(b64) {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const url = URL.createObjectURL(new Blob([bytes], { type: 'video/webm' }));
        const v = document.createElement('video');
        v.preload = 'auto';
        v.muted = true;
        v.src = url;
        document.body.appendChild(v);
        await new Promise((res, rej) => {
          v.onloadedmetadata = res;
          v.onerror = () => rej(new Error('video load failed'));
        });
        return { v, url };
      }

      async function seekAndMeasure(v, target) {
        await new Promise((res) => {
          const onSeeked = () => { v.removeEventListener('seeked', onSeeked); res(); };
          v.addEventListener('seeked', onSeeked);
          v.currentTime = target;
        });
        return v.currentTime;
      }

      const origVid = await makeVideo(webmB64);
      const trimVid = await makeVideo(trimmedB64);
      const checks = [];
      for (const item of mapped) {
        if (item.status === 'trimmed') {
          checks.push({ text: item.text, status: 'trimmed', seekOrigTime: null, seekEditedTime: null });
          continue;
        }
        const actualOrig = await seekAndMeasure(origVid.v, item.seekOrigTime);
        const actualTrim = await seekAndMeasure(trimVid.v, item.seekEditedTime);
        const roundTripOrig = editedTimeToOriginalTime(item.seekEditedTime, clips);
        checks.push({
          text: item.text,
          status: item.status,
          origSpan: item.timestamp,
          seekOrigTime: item.seekOrigTime,
          actualOrigCurrentTime: +actualOrig.toFixed(3),
          origSeekErrorSec: +Math.abs(actualOrig - item.seekOrigTime).toFixed(4),
          seekEditedTime: item.seekEditedTime,
          actualTrimmedCurrentTime: +actualTrim.toFixed(3),
          trimmedSeekErrorSec: +Math.abs(actualTrim - item.seekEditedTime).toFixed(4),
          roundTripOrigErrorSec: +Math.abs(roundTripOrig - item.seekOrigTime).toFixed(4),
        });
      }
      origVid.v.remove();
      trimVid.v.remove();
      URL.revokeObjectURL(origVid.url);
      URL.revokeObjectURL(trimVid.url);
      return {
        uneditedDuration: origVid.v.duration,
        trimmedExportDuration: trimVid.v.duration,
        totalChunks: mapped.length,
        trimmedCount: checks.filter((c) => c.status === 'trimmed').length,
        keptCount: checks.filter((c) => c.status !== 'trimmed').length,
        maxOrigSeekErrorSec: Math.max(...checks.filter((c) => c.status !== 'trimmed').map((c) => c.origSeekErrorSec)),
        maxTrimmedSeekErrorSec: Math.max(...checks.filter((c) => c.status !== 'trimmed').map((c) => c.trimmedSeekErrorSec)),
        checks,
      };
    }, { webmB64, trimmedB64, chunks: uneditedWebmReport.result.chunks });

    audit.editedVideoSeekValidation = {
      uneditedWebmWer: uneditedWebmReport.accuracy.wordErrorRate,
      trimmedWebmText: trimmedWebmReport.result.text,
      ...seekResults,
    };
    console.log('  Edited seek check -> kept:', seekResults.keptCount, 'trimmed:', seekResults.trimmedCount, 'maxOrigErr:', seekResults.maxOrigSeekErrorSec, 'maxTrimErr:', seekResults.maxTrimmedSeekErrorSec);

    // 6. Model disposal cycle test (4 load -> infer -> dispose cycles)
    console.log('--- Testing Model Disposal Stability (4 load/infer/dispose cycles) ---');
    for (let cycle = 1; cycle <= 4; cycle++) {
      const cycleReport = await runFileThroughUI(path.join(POC_DIR, 'samples/human/english-human-1.wav'), 'english', manifest[0].reference);
      const osMem = await sampleChromeMemory(profileToken);
      audit.freshWasmMemoryAudit.disposalCycles.push({
        cycle,
        heapBeforeMB: +(cycleReport.heapBefore / 1048576).toFixed(1),
        heapAfterMB: +(cycleReport.heapAfterInference / 1048576).toFixed(1),
        osWsMB: osMem?.totalWsMB ?? null,
        osPrivMB: osMem?.totalPrivMB ?? null,
        loadMs: +cycleReport.loadMs.toFixed(1),
        inferMs: +cycleReport.inferMs.toFixed(1),
      });
      console.log(`  Cycle ${cycle}: heapBefore=${(cycleReport.heapBefore / 1048576).toFixed(1)}MB heapAfter=${(cycleReport.heapAfterInference / 1048576).toFixed(1)}MB OS_WS=${osMem?.totalWsMB}MB OS_Priv=${osMem?.totalPrivMB}MB`);
    }

    // 7. 5-minute (~303s) long English recording stability + main-thread responsiveness check
    console.log('--- Testing 5-Minute (~303s) Long English Recording Stability ---');
    const longExec = await runWithMemorySampling(profileToken, async () => {
      await page.setInputFiles('#file', fixtures.longWav);
      await page.selectOption('#model', 'Xenova/whisper-base');
      await page.selectOption('#backend', 'wasm');
      await page.selectOption('#chunking', '30/5');
      await page.selectOption('#lang', 'english');
      await page.fill('#reference', fixtures.longRef);
      await page.click('#run');
      await page.waitForFunction(() => !document.getElementById('run').disabled, null, { timeout: 15 * 60 * 1000 });
      return JSON.parse(await page.textContent('#out'));
    });
    const longR = longExec.result;
    // Check timestamp monotonicity on sanitized chunks
    let longTsValid = true;
    let prevT = 0;
    for (const c of longR.result?.chunks || []) {
      const [a, b] = c.timestamp;
      if (!Number.isFinite(a) || !Number.isFinite(b) || a < prevT || b < a || b > longR.durationSeconds + 1) {
        longTsValid = false;
        break;
      }
      prevT = b;
    }
    audit.longRecording5Min = {
      durationSeconds: longR.durationSeconds,
      inferMs: longR.inferMs,
      realTimeFactor: longR.realTimeFactor,
      wer: longR.accuracy?.wordErrorRate,
      chunkCount: longR.result?.chunks?.length ?? 0,
      timestampValid: longTsValid,
      guardStats: longR.result?.guardStats,
      heapAfterMB: +(longR.heapAfterInference / 1048576).toFixed(1),
      peakOsMemory: longExec.peakMem,
    };
    audit.freshWasmMemoryAudit.duringLong5Min = longExec.peakMem;
    console.log(`  5-min run: dur=${longR.durationSeconds.toFixed(1)}s WER=${(longR.accuracy.wordErrorRate * 100).toFixed(1)}% RTF=${longR.realTimeFactor.toFixed(3)} chunks=${longR.result.chunks.length} tsValid=${longTsValid} OS_WS=${longExec.peakMem?.totalWsMB}MB OS_Priv=${longExec.peakMem?.totalPrivMB}MB`);

    // 8. Web Worker off-main-thread execution & responsiveness check (using English-1 37.76s)
    console.log('--- Testing Web Worker Off-Main-Thread Inference & UI Responsiveness ---');
    const workerTest = await page.evaluate(async () => {
      const resp = await fetch('samples/human/english-human-1.wav');
      const buf = await resp.arrayBuffer();
      const ctx = new AudioContext({ sampleRate: 16000 });
      const audio = await ctx.decodeAudioData(buf);
      const pcm = audio.getChannelData(0).slice();
      await ctx.close();

      const workerCode = `
        import { pipeline } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';
        self.onmessage = async (e) => {
          const t0 = performance.now();
          const p = await pipeline('automatic-speech-recognition', 'Xenova/whisper-base', { device: 'wasm', dtype: 'q8' });
          const res = await p(e.data.pcm, { task: 'transcribe', language: 'english', chunk_length_s: 30, stride_length_s: 5, return_timestamps: true });
          await p.dispose?.();
          self.postMessage({ ok: true, ms: performance.now() - t0, text: res.text, chunks: res.chunks?.length || 0 });
        };
      `;
      const workerUrl = URL.createObjectURL(new Blob([workerCode], { type: 'application/javascript' }));
      const worker = new Worker(workerUrl, { type: 'module' });

      // Measure main-thread event loop lag via 50ms timer while worker runs
      let maxLagMs = 0;
      let last = performance.now();
      const timer = setInterval(() => {
        const now = performance.now();
        const lag = now - last - 50;
        if (lag > maxLagMs) maxLagMs = lag;
        last = now;
      }, 50);

      try {
        const res = await new Promise((resolve, reject) => {
          worker.onmessage = (e) => resolve(e.data);
          worker.onerror = (e) => reject(new Error(e.message || 'worker error'));
          worker.postMessage({ pcm }, [pcm.buffer]);
        });
        return { ...res, maxMainThreadLagMs: +maxLagMs.toFixed(1) };
      } finally {
        clearInterval(timer);
        worker.terminate();
        URL.revokeObjectURL(workerUrl);
      }
    });
    audit.workerResponsivenessCheck = workerTest;
    console.log('  Worker run -> ok:', workerTest.ok, 'ms:', workerTest.ms?.toFixed(0), 'maxMainThreadLagMs:', workerTest.maxMainThreadLagMs);

    audit.networkPrivacyAudit = summarizeNetwork(tracker.snapshot());
    console.log('Cold/Run Network Privacy -> nonGet:', audit.networkPrivacyAudit.nonGetCount, 'failed:', audit.networkPrivacyAudit.failedCount, JSON.stringify(audit.networkPrivacyAudit.failedUrls));
    const outPath = path.join(RESULTS_DIR, 'english-phase1a-audit.json');
    fs.writeFileSync(outPath, JSON.stringify(audit, null, 2));

    await context.close();
    context = null;

    // 9. Restart browser & test cache reuse (blocking external internet while serving localhost)
    console.log('--- Testing Cache Reuse Across Browser Restart (External-Offline Check) ---');
    context = await chromium.launchPersistentContext(profileDir, { channel: 'chrome', headless: true });
    const blockExternal = (route) => {
      const u = route.request().url();
      if (u.startsWith('http://localhost:8767') || u.startsWith('http://127.0.0.1:8767') || u.startsWith('blob:') || u.startsWith('data:')) {
        return route.continue();
      }
      return route.abort('internetdisconnected');
    };
    await context.route('**/*', blockExternal);
    page = await context.newPage();
    tracker = await attachNetworkTracker(context, page);
    await page.goto(`${baseUrl}/index.html`, { waitUntil: 'networkidle' });

    let offlineSuccess = false;
    let offlineError = null;
    let offlineReport = null;
    try {
      offlineReport = await runFileThroughUI(path.join(POC_DIR, 'samples/human/english-human-1.wav'), 'english', manifest[0].reference);
      offlineSuccess = offlineReport.outcome === 'completed';
    } catch (e) {
      offlineError = e.message;
    }
    const offlineNet = summarizeNetwork(tracker.snapshot());
    console.log('  Offline restart test -> success:', offlineSuccess, 'outcome:', offlineReport?.outcome, 'err:', offlineError || offlineReport?.error?.message, 'externalBytes:', offlineNet.externalTransferredBytes);

    // Also test warm online restart (checking 0 model transfer from HuggingFace)
    await context.unroute('**/*', blockExternal);
    tracker.reset();
    await page.reload({ waitUntil: 'networkidle' });
    const warmReport = await runFileThroughUI(path.join(POC_DIR, 'samples/human/english-human-1.wav'), 'english', manifest[0].reference);
    const warmNet = summarizeNetwork(tracker.snapshot());
    console.log('  Warm online restart -> outcome:', warmReport.outcome, 'externalBytes:', warmNet.externalTransferredBytes, 'cacheAfter:', JSON.stringify(warmReport.cacheAfter));

    audit.offlineRestartCacheCheck = {
      offlineSuccess,
      offlineOutcome: offlineReport?.outcome,
      offlineError: offlineError || offlineReport?.error?.message || null,
      offlineNetwork: offlineNet,
      warmOnlineOutcome: warmReport.outcome,
      warmOnlineWer: warmReport.accuracy?.wordErrorRate,
      warmOnlineRtf: warmReport.realTimeFactor,
      warmOnlineNetwork: warmNet,
      cacheEntries: warmReport.cacheAfter,
    };

    audit.finishedAt = new Date().toISOString();
    fs.writeFileSync(outPath, JSON.stringify(audit, null, 2));
    console.log('ALL ENGLISH PHASE 1A CHECKS COMPLETE! Saved to', outPath);
  } finally {
    if (context) await context.close();
    srv.close();
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
