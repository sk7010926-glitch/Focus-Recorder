import {
  generateTimestampedMultimodalNotes,
  renderMultimodalNotesMarkdown,
  ingestMultimodalTimeline,
  mapMultimodalItemsToEditedTimeline,
} from './multimodal-notes-engine.mjs';
import {
  originalTimeToEditedTime,
  editedTimeToOriginalTime,
} from './timeline-mapper.mjs';
import { evaluateMultimodalNotes } from './multimodal-metrics.mjs';

function readHeapSnapshot() {
  const mem = typeof performance !== 'undefined' && performance.memory ? performance.memory : null;
  return {
    jsHeapUsedBytes: mem ? mem.usedJSHeapSize : null,
    jsHeapTotalBytes: mem ? mem.totalJSHeapSize : null,
  };
}

export function runMultimodalNotes(timelineInput, options = {}) {
  const { units, durationSec } = ingestMultimodalTimeline(timelineInput);
  const notes = generateTimestampedMultimodalNotes({ units, durationSec }, options);
  const quality = evaluateMultimodalNotes(notes, units, durationSec, options.evalSpec ?? {});
  return {
    notes,
    quality,
    crossOriginIsolated: globalThis.crossOriginIsolated === true,
    ...readHeapSnapshot(),
  };
}

async function seekVideo(video, targetSec) {
  if (Math.abs(video.currentTime - targetSec) < 0.002 && video.readyState >= 2) {
    return;
  }
  await new Promise((resolve, reject) => {
    let done = false;
    const onSeeked = () => {
      if (done) return;
      done = true;
      cleanup();
      resolve();
    };
    const onErr = () => {
      if (done) return;
      done = true;
      cleanup();
      reject(new Error(`Seek error at ${targetSec}s`));
    };
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      cleanup();
      reject(new Error(`Seek timeout at ${targetSec}s`));
    }, 10000);
    const cleanup = () => {
      clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onErr);
    };
    video.addEventListener('seeked', onSeeked, { once: true });
    video.addEventListener('error', onErr, { once: true });
    video.currentTime = targetSec;
  });
}

/**
 * Verify actual browser <video>.currentTime navigation across both original items and edited clip seams.
 */
export async function verifyVideoNavigation(videoUrl, mappedItems, clips = []) {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = videoUrl;

  try {
    await new Promise((resolve, reject) => {
      const clean = () => {
        video.removeEventListener('loadeddata', onLoad);
        video.removeEventListener('error', onErr);
      };
      const onLoad = () => { clean(); resolve(); };
      const onErr = () => { clean(); reject(new Error('Video load failed')); };
      video.addEventListener('loadeddata', onLoad, { once: true });
      video.addEventListener('error', onErr, { once: true });
      video.load();
    });

    const checks = [];
    let maxVideoSeekErrorSec = 0;
    let maxRoundTripErrorSec = 0;

    for (const item of mappedItems) {
      const m = item.editedMapping ?? item;
      if (m.status === 'trimmed' || m.seekOrigTime === null || m.seekOrigTime === undefined) {
        continue;
      }

      // Navigate via editedTime -> editedTimeToOriginalTime -> video.currentTime
      const invOrig = editedTimeToOriginalTime(m.seekEditedTime, clips, { seamBias: 'next' });
      const rtErr = Math.abs(invOrig - m.seekOrigTime);
      if (rtErr > maxRoundTripErrorSec) maxRoundTripErrorSec = rtErr;

      await seekVideo(video, invOrig);
      const vidErr = Math.abs(video.currentTime - invOrig);
      if (vidErr > maxVideoSeekErrorSec) maxVideoSeekErrorSec = vidErr;

      checks.push({
        text: item.text?.slice(0, 64),
        status: m.status,
        seekOrigTime: m.seekOrigTime,
        seekEditedTime: m.seekEditedTime,
        roundTripOrigTime: invOrig,
        actualVideoCurrentTime: video.currentTime,
        roundTripErrorSec: rtErr,
        videoSeekErrorSec: vidErr,
        sliceCount: m.editedSlices?.length ?? 0,
      });
    }

    return {
      checkedItems: checks.length,
      maxVideoSeekErrorSec,
      maxRoundTripErrorSec,
      checks,
    };
  } finally {
    video.removeAttribute('src');
    video.load();
  }
}

if (typeof window !== 'undefined') {
  window.__focusMultimodal = {
    generateTimestampedMultimodalNotes,
    renderMultimodalNotesMarkdown,
    runMultimodalNotes,
    verifyVideoNavigation,
    originalTimeToEditedTime,
    editedTimeToOriginalTime,
    mapMultimodalItemsToEditedTimeline,
    evaluateMultimodalNotes,
    readHeapSnapshot,
  };
}
