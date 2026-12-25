import fs from 'node:fs';
import { test, expect } from '@playwright/test';

async function installFakeMediaHarness(page, { forceWebm = false } = {}) {
  await page.addInitScript(({ shouldForceWebm }) => {
    window.__trackedStreams = [];
    localStorage.setItem(
      'focusrecorder_settings',
      JSON.stringify({
        countdownTimer: false,
        autoSave: true,
        recordingQuality: '1080p',
        fps: 30,
      })
    );

    if (shouldForceWebm && typeof MediaRecorder !== 'undefined') {
      const origIsSupported = MediaRecorder.isTypeSupported.bind(MediaRecorder);
      MediaRecorder.isTypeSupported = (mime) => {
        if (mime && mime.includes('mp4')) return false;
        return origIsSupported(mime);
      };
    }

    const mediaDevices = navigator.mediaDevices;
    if (mediaDevices && typeof mediaDevices.getUserMedia === 'function') {
      const origGetUserMedia = mediaDevices.getUserMedia.bind(mediaDevices);
      mediaDevices.getUserMedia = async (constraints) => {
        const stream = await origGetUserMedia(constraints);
        window.__trackedStreams.push({
          kind: constraints?.video ? 'cam' : 'mic',
          tracks: stream.getTracks(),
        });
        return stream;
      };
    }

    if (mediaDevices) {
      mediaDevices.getDisplayMedia = async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 1920;
        canvas.height = 1080;
        const ctx = canvas.getContext('2d');
        let frame = 0;
        const draw = () => {
          frame += 1;
          ctx.fillStyle = frame % 2 === 0 ? '#0f172a' : '#1e293b';
          ctx.fillRect(0, 0, 1920, 1080);
          ctx.fillStyle = '#38bdf8';
          ctx.font = 'bold 48px sans-serif';
          ctx.fillText(`FocusRecorder E2E Frame ${frame}`, 80, 140);
        };
        draw();
        const timer = setInterval(draw, 100);

        const videoStream = canvas.captureStream(30);
        const videoTrack = videoStream.getVideoTracks()[0];
        const origStop = videoTrack.stop.bind(videoTrack);
        videoTrack.stop = () => {
          clearInterval(timer);
          origStop();
        };

        const ac = new AudioContext();
        const osc = ac.createOscillator();
        const gain = ac.createGain();
        gain.gain.value = 0.05;
        const dest = ac.createMediaStreamDestination();
        osc.connect(gain);
        gain.connect(dest);
        osc.start();
        const audioTrack = dest.stream.getAudioTracks()[0];
        const origAudioStop = audioTrack.stop.bind(audioTrack);
        audioTrack.stop = () => {
          try { osc.stop(); ac.close(); } catch { /* ignore */ }
          origAudioStop();
        };

        const displayStream = new MediaStream([videoTrack, audioTrack]);
        window.__trackedStreams.push({ kind: 'display', tracks: displayStream.getTracks() });
        return displayStream;
      };
    }
  }, { shouldForceWebm: forceWebm });
}

async function assertAllTrackedStreamsStopped(page) {
  const states = await page.evaluate(() =>
    (window.__trackedStreams || []).map((entry) => ({
      kind: entry.kind,
      readyStates: entry.tracks.map((t) => t.readyState),
    }))
  );
  expect(states.length).toBeGreaterThan(0);
  for (const entry of states) {
    for (const rs of entry.readyStates) {
      expect(rs).toBe('ended');
    }
  }
}

async function readStoredRecordings(page) {
  return page.evaluate(() =>
    new Promise((resolve, reject) => {
      const req = indexedDB.open('focusrecorder');
      req.onsuccess = (e) => {
        const db = e.target.result;
        const tx = db.transaction('recordings', 'readonly');
        const getAll = tx.objectStore('recordings').getAll();
        getAll.onsuccess = (ev) => {
          const rows = (ev.target.result || []).map((r) => ({
            id: r.id,
            title: r.title,
            size: r.size,
            duration: r.duration,
            blobSize: r.blob?.size || 0,
            blobType: r.blob?.type || '',
          }));
          db.close();
          resolve(rows);
        };
        getAll.onerror = () => reject(getAll.error);
      };
      req.onerror = () => reject(req.error);
    })
  );
}

async function assertFilePlayableInBrowser(page, filePath, mimeType) {
  const b64 = fs.readFileSync(filePath).toString('base64');
  const probe = await page.evaluate(async ({ base64Data, type }) => {
    const bin = atob(base64Data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    const url = URL.createObjectURL(new Blob([bytes], { type }));
    const video = document.createElement('video');
    video.muted = true;
    video.preload = 'metadata';
    video.src = url;
    try {
      const meta = await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('Metadata load timed out')), 10_000);
        video.onloadedmetadata = () => {
          clearTimeout(t);
          resolve({
            videoWidth: video.videoWidth,
            videoHeight: video.videoHeight,
            duration: video.duration,
          });
        };
        video.onerror = () => {
          clearTimeout(t);
          reject(new Error(`Video decode error code ${video.error?.code}`));
        };
      });
      return { ok: true, ...meta };
    } finally {
      URL.revokeObjectURL(url);
    }
  }, { base64Data: b64, type: mimeType });

  expect(probe.ok).toBe(true);
  expect(probe.videoWidth).toBeGreaterThan(0);
  expect(probe.videoHeight).toBeGreaterThan(0);
}

test.describe('Recorder Save & MP4 Recovery Pipeline', () => {
  test('saves original recording before FFmpeg runs and recovers cleanly with playable .webm when CDN fails', async ({ page }) => {
    test.setTimeout(90_000);
    await installFakeMediaHarness(page, { forceWebm: true });
    await page.route('https://unpkg.com/**', (route) => route.abort('failed'));

    await page.goto('/recorder');
    await page.getByRole('button', { name: /Webcam PIP/i }).click();
    await expect(page.getByRole('button', { name: /Webcam PIP/i }).locator('.badge')).toHaveText('ON');

    const downloadPromise = page.waitForEvent('download', { timeout: 30_000 });
    await page.getByRole('button', { name: /Start Recording/i }).click();
    await expect(page.locator('.status-pill')).toContainText('Recording', { timeout: 15_000 });

    await page.waitForTimeout(3000);
    await page.getByRole('button', { name: /Stop/i }).click();

    await expect(page.locator('.status-pill')).toContainText('Completed', { timeout: 25_000 });
    await expect(page.locator('.warning-banner')).toContainText('WebM format');

    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/\.webm$/);
    const dlPath = await download.path();
    expect(dlPath).toBeTruthy();
    expect(fs.statSync(dlPath).size).toBeGreaterThan(5000);
    await assertFilePlayableInBrowser(page, dlPath, 'video/webm');

    const rows = await readStoredRecordings(page);
    expect(rows.length).toBe(1);
    expect(rows[0].blobSize).toBeGreaterThan(5000);
    expect(rows[0].blobType).toContain('webm');

    await assertAllTrackedStreamsStopped(page);
    await expect(page.getByRole('button', { name: /Webcam PIP/i }).locator('.badge')).toHaveText('OFF');

    await page.goto('/library');
    await expect(page.locator('.library-card, .recording-card, [data-testid="recording-card"]').first()).toBeVisible({ timeout: 10_000 });
  });

  test('times out stalled FFmpeg WASM download instead of hanging and recovers on next attempt', async ({ page }) => {
    test.setTimeout(90_000);
    await installFakeMediaHarness(page, { forceWebm: true });
    await page.route('https://unpkg.com/**/ffmpeg-core.wasm', async () => {
      // Leave request stalled intentionally so AbortController LOAD_TIMEOUT_MS (25s) fires.
    });

    await page.goto('/recorder');
    const downloadPromise = page.waitForEvent('download', { timeout: 45_000 });
    await page.getByRole('button', { name: /Start Recording/i }).click();
    await expect(page.locator('.status-pill')).toContainText('Recording', { timeout: 15_000 });

    await page.waitForTimeout(2500);
    await page.getByRole('button', { name: /Stop/i }).click();

    // Must recover from 25s fetch abort timeout and NEVER remain stuck on "Converting to MP4 & Saving…"
    await expect(page.locator('.status-pill')).toContainText('Completed', { timeout: 38_000 });
    await expect(page.locator('.warning-banner')).toContainText('WebM format');

    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/\.webm$/);
    const rows = await readStoredRecordings(page);
    expect(rows.length).toBe(1);
    expect(rows[0].blobSize).toBeGreaterThan(5000);
    await assertAllTrackedStreamsStopped(page);
  });

  test('completes real FFmpeg MP4 remux and produces playable .mp4 download', async ({ page }) => {
    test.setTimeout(90_000);
    await installFakeMediaHarness(page, { forceWebm: false });

    await page.goto('/recorder');
    await page.getByRole('button', { name: /Webcam PIP/i }).click();

    const downloadPromise = page.waitForEvent('download', { timeout: 60_000 });
    await page.getByRole('button', { name: /Start Recording/i }).click();
    await expect(page.locator('.status-pill')).toContainText('Recording', { timeout: 15_000 });

    await page.waitForTimeout(3000);
    await page.getByRole('button', { name: /Stop/i }).click();

    await expect(page.locator('.status-pill')).toContainText('Completed', { timeout: 50_000 });
    const download = await downloadPromise;
    const filename = download.suggestedFilename();
    expect(filename).toMatch(/\.mp4$/);

    const dlPath = await download.path();
    expect(dlPath).toBeTruthy();
    expect(fs.statSync(dlPath).size).toBeGreaterThan(5000);
    await assertFilePlayableInBrowser(page, dlPath, 'video/mp4');

    const rows = await readStoredRecordings(page);
    expect(rows.length).toBe(1);
    expect(rows[0].blobType).toContain('mp4');
    expect(rows[0].blobSize).toBeGreaterThan(5000);
    await assertAllTrackedStreamsStopped(page);
  });
});
