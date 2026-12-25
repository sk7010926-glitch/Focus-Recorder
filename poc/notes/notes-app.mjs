import {
  generateStructuredNotes,
  renderNotesMarkdown,
  ingestMultimodalTimeline,
  mapTranscriptToEditedTimeline,
} from './notes-engine.mjs';
import { evaluateNotesQuality } from './notes-metrics.mjs';

function readHeapSnapshot() {
  const mem = typeof performance !== 'undefined' && performance.memory ? performance.memory : null;
  return {
    jsHeapUsedBytes: mem ? mem.usedJSHeapSize : null,
    jsHeapTotalBytes: mem ? mem.totalJSHeapSize : null,
  };
}

export function runAutomaticNotes(timelineInput, options = {}) {
  const { units, durationSec } = ingestMultimodalTimeline(timelineInput);
  const notes = generateStructuredNotes({ units, durationSec }, options);
  const quality = evaluateNotesQuality(
    notes,
    notes.summaryBaseline,
    units,
    durationSec,
    options.evalSpec ?? {},
  );
  return {
    notes,
    quality,
    crossOriginIsolated: globalThis.crossOriginIsolated === true,
    ...readHeapSnapshot(),
  };
}

if (typeof window !== 'undefined') {
  window.__focusNotes = {
    generateStructuredNotes,
    renderNotesMarkdown,
    runAutomaticNotes,
    evaluateNotesQuality,
    ingestMultimodalTimeline,
    mapTranscriptToEditedTimeline,
    readHeapSnapshot,
  };
}
