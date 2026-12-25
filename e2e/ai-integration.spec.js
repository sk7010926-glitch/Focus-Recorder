import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';

const E2E_WEBM_PATH = path.resolve(process.cwd(), 'poc/integration-readiness/fixtures/e2e-session-1080p.webm');

async function seedRealOrMockRecording(page, title = 'Phase 6B Offline AI Recording') {
  const webmB64 = fs.existsSync(E2E_WEBM_PATH)
    ? fs.readFileSync(E2E_WEBM_PATH).toString('base64')
    : null;

  return page.evaluate(async ({ recTitle, b64 }) => {
    let blob;
    let durStr = '00:38';
    if (b64) {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      blob = new Blob([bytes], { type: 'video/webm' });
    } else {
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 360;
      const ctx = canvas.getContext('2d');
      const stream = canvas.captureStream(10);
      const rec = new MediaRecorder(stream, { mimeType: 'video/webm' });
      const chunks = [];
      rec.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
      const done = new Promise((res) => { rec.onstop = () => res(new Blob(chunks, { type: 'video/webm' })); });
      rec.start(100);
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, 0, 640, 360);
      ctx.fillStyle = '#f8fafc';
      ctx.font = 'bold 28px Arial';
      ctx.fillText('FocusRecorder Offline OCR Test', 40, 120);
      await new Promise((r) => setTimeout(r, 2200));
      rec.stop();
      blob = await done;
      durStr = '00:02';
    }

    return new Promise((resolve, reject) => {
      const req = indexedDB.open('focusrecorder');
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('recordings')) {
          db.createObjectStore('recordings', { keyPath: 'id', autoIncrement: true });
        }
        if (!db.objectStoreNames.contains('ai_notes')) {
          db.createObjectStore('ai_notes', { keyPath: 'recordingId' });
        }
      };
      req.onsuccess = (e) => {
        const db = e.target.result;
        const tx = db.transaction('recordings', 'readwrite');
        const addReq = tx.objectStore('recordings').add({
          title: recTitle,
          blob,
          duration: durStr,
          date: '23 Dec 2026',
          size: `${(blob.size / 1048576).toFixed(2)} MB`,
          tag: 'Demo',
        });
        addReq.onsuccess = (ev) => resolve(ev.target.result);
        addReq.onerror = () => reject(addReq.error);
      };
      req.onerror = () => reject(req.error);
    });
  }, { recTitle: title, b64: webmB64 });
}

test.describe('Phase 6B: AI Integration, DB v2 Migration & Offline Privacy', () => {
  test('should upgrade IndexedDB v1 -> v2 preserving existing recordings and adding ai_notes store', async ({ page }) => {
    await page.route('**/*', (route) => {
      const url = route.request().url();
      if (url.startsWith('http://localhost:') || url.startsWith('http://127.0.0.1:') || url.startsWith('blob:') || url.startsWith('data:')) {
        return route.continue();
      }
      return route.abort();
    });

    await page.goto('/');

    // Create genuine IndexedDB v1 database with legacy recording BEFORE opening Library
    const legacyId = await page.evaluate(async () => {
      await new Promise((res) => {
        const del = indexedDB.deleteDatabase('focusrecorder');
        del.onsuccess = res;
        del.onerror = res;
        del.onblocked = res;
      });
      return new Promise((resolve, reject) => {
        const req = indexedDB.open('focusrecorder', 1);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          db.createObjectStore('recordings', { keyPath: 'id', autoIncrement: true });
        };
        req.onsuccess = (e) => {
          const db = e.target.result;
          const tx = db.transaction('recordings', 'readwrite');
          const addReq = tx.objectStore('recordings').add({
            title: 'Legacy v1 Recording Preserved',
            blob: new Blob(['legacy-v1-bytes'], { type: 'video/mp4' }),
            duration: '00:15',
            date: '01 Sep 2026',
            size: '1.2 MB',
            tag: 'Meeting',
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
    });

    // Navigate to Library which runs v2 migration
    await page.goto('/library');
    await expect(page.getByText('Legacy v1 Recording Preserved')).toBeVisible();

    const dbMeta = await page.evaluate(async (id) => {
      return new Promise((resolve, reject) => {
        const req = indexedDB.open('focusrecorder');
        req.onsuccess = (e) => {
          const db = e.target.result;
          const stores = Array.from(db.objectStoreNames);
          const version = db.version;
          const tx = db.transaction('recordings', 'readonly');
          const getReq = tx.objectStore('recordings').get(id);
          getReq.onsuccess = () => {
            db.close();
            resolve({ version, stores, title: getReq.result?.title ?? null });
          };
          getReq.onerror = () => reject(getReq.error);
        };
        req.onerror = () => reject(req.error);
      });
    }, legacyId);

    expect(dbMeta.version).toBe(2);
    expect(dbMeta.stores).toContain('recordings');
    expect(dbMeta.stores).toContain('ai_notes');
    expect(dbMeta.title).toBe('Legacy v1 Recording Preserved');
  });

  test('should expose AI settings with Live Transcription disabled on roadmap', async ({ page }) => {
    await page.goto('/settings');
    await expect(page.getByText('Local AI Notes (Offline)')).toBeVisible();
    await expect(page.getByText('Disabled (Roadmap)')).toBeVisible();

    const threadSelect = page.locator('.setting-row', { hasText: 'Transcription WASM threads' }).locator('select');
    await threadSelect.selectOption('2');
    await expect(threadSelect).toHaveValue('2');

    await page.reload();
    await expect(page.locator('.setting-row', { hasText: 'Transcription WASM threads' }).locator('select')).toHaveValue('2');
    // Reset back to 1 thread default for safety
    await page.locator('.setting-row', { hasText: 'Transcription WASM threads' }).locator('select').selectOption('1');
  });

  test('should run full offline AI pipeline in Editor, navigate across edited cut seams, persist in v2 DB, cancel safely, and cascade delete', async ({ page }) => {
    test.setTimeout(90000);
    const externalRequests = [];
    await page.route('**/*', (route) => {
      const url = route.request().url();
      if (url.startsWith('http://localhost:') || url.startsWith('http://127.0.0.1:') || url.startsWith('blob:') || url.startsWith('data:')) {
        return route.continue();
      }
      externalRequests.push(url);
      return route.abort();
    });

    await page.goto('/library');
    const recId = await seedRealOrMockRecording(page, 'Phase 6B Offline Session');
    await page.goto(`/editor?id=${recId}`);

    const crossOriginIsolated = await page.evaluate(() => window.crossOriginIsolated === true);
    expect(crossOriginIsolated).toBe(true);

    // Wait for video metadata to initialize clip timeline
    await expect(page.locator('video')).toBeVisible();
    await expect(page.locator('.clip')).toHaveCount(1);

    // Open AI Notes tab in right panel
    await page.getByRole('tab', { name: /AI Notes/i }).click();
    const generateBtn = page.getByRole('button', { name: /Generate AI Notes/i });
    await expect(generateBtn).toBeVisible();

    // Verify cancellation mid-run & 3-stage pills
    await generateBtn.click();
    const cancelBtn = page.getByRole('button', { name: /Cancel AI Processing/i });
    await expect(cancelBtn).toBeVisible();
    await expect(page.locator('.ai-step-pills')).toBeVisible();
    await cancelBtn.click();
    await expect(page.getByText('AI processing cancelled.')).toBeVisible();

    // Now run full offline pipeline
    await page.getByRole('button', { name: /Generate AI Notes/i }).click();
    await expect(page.getByText(/Completed offline in/i)).toBeVisible({ timeout: 180000 });

    // Check all sub-tabs render grounded results
    await expect(page.locator('.ai-note-card').first()).toBeVisible();
    await page.getByRole('tab', { name: 'Notes', exact: true }).click();
    await expect(page.locator('.ai-note-card .ai-card-heading').first()).toBeVisible();
    await page.getByRole('tab', { name: 'Summary', exact: true }).click();
    await expect(page.locator('.ai-note-card').first()).toBeVisible();
    await page.getByRole('tab', { name: 'Transcript & OCR', exact: true }).click();
    await expect(page.locator('.ai-scroll-body')).toContainText('Speech Transcript');
    await expect(page.locator('.ai-scroll-body')).toContainText('Screen OCR');

    // Back to Multimodal tab and verify cut-seam + timestamp click seeking after splitting timeline
    await page.getByRole('tab', { name: 'Multimodal', exact: true }).click();
    const track = page.locator('.timeline-track');
    const box = await track.boundingBox();
    // Click near 35% of timeline and split, creating a 2-segment seam
    await track.click({ position: { x: box.width * 0.35, y: box.height * 0.5 } });
    await page.getByRole('button', { name: /Split/i }).click();
    await expect(page.locator('.clip')).toHaveCount(2);

    // Click an active timestamp chip and confirm video seek advances cleanly without NaN
    const tsChip = page.locator('button.ai-ts-chip').last();
    if (await tsChip.count()) {
      await tsChip.click();
      await page.waitForTimeout(300);
      const vidTime = await page.evaluate(() => document.querySelector('video')?.currentTime ?? -1);
      expect(vidTime).toBeGreaterThanOrEqual(0);
    }

    // Reload page and confirm persisted AI notes load from IndexedDB v2 immediately
    await page.reload();
    await page.getByRole('tab', { name: /AI Notes/i }).click();
    await expect(page.getByRole('button', { name: /Regenerate AI Notes/i })).toBeVisible();
    await expect(page.locator('.ai-note-card').first()).toBeVisible();
    await expect(page.getByRole('button', { name: /Copy \.md/i })).toBeVisible();
    await expect(page.getByRole('button', { name: /Clear/i })).toBeVisible();

    // Cascade delete via Library and verify ai_notes store is cleared too
    page.once('dialog', (d) => d.accept());
    await page.goto('/library');
    const deleteBtn = page.locator('.recording-card', { hasText: 'Phase 6B Offline Session' }).locator('button[title="Delete"]');
    await deleteBtn.click();
    await expect(page.getByText('Phase 6B Offline Session')).toHaveCount(0);

    const remainingNotes = await page.evaluate(async (id) => {
      return new Promise((resolve) => {
        const req = indexedDB.open('focusrecorder');
        req.onsuccess = (e) => {
          const db = e.target.result;
          const getReq = db.transaction('ai_notes', 'readonly').objectStore('ai_notes').get(id);
          getReq.onsuccess = () => {
            db.close();
            resolve(getReq.result || null);
          };
        };
      });
    }, recId);
    expect(remainingNotes).toBeNull();
    expect(externalRequests).toEqual([]);
  });
});
