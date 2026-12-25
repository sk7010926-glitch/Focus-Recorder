import { evaluateNotesQuality } from '../notes/notes-metrics.mjs';

/**
 * Evaluate Phase 5 Multimodal Notes against all quantitative acceptance gates:
 * alignment precision/recall, conflict detection precision/recall, provenance accuracy,
 * bounded merge spans, cut-seam seek round-trip error, and reused Phase 4 note quality.
 */
export function evaluateMultimodalNotes(multimodalResult, sourceUnits, durationSec, spec = {}) {
  const baseQuality = evaluateNotesQuality(
    multimodalResult,
    multimodalResult.summaryBaseline,
    sourceUnits,
    durationSec,
    spec,
  );

  // 1. Speech <-> Visual Alignment Precision & Recall vs ground truth annotated pairs
  const detectedPairs = multimodalResult?.alignment?.alignedPairs ?? [];
  const expectedPairs = Array.isArray(spec.expectedAlignments) ? spec.expectedAlignments : null;
  let alignmentPrecision = null;
  let alignmentRecall = null;
  if (expectedPairs) {
    const detSet = new Set(detectedPairs.map((p) => `${p.transcriptId}->${p.ocrId}`));
    const expSet = new Set(expectedPairs.map((p) => `${p.transcriptId}->${p.ocrId}`));
    let tp = 0;
    for (const k of expSet) if (detSet.has(k)) tp += 1;
    alignmentPrecision = detSet.size > 0 ? tp / detSet.size : (expSet.size === 0 ? 1 : 0);
    alignmentRecall = expSet.size > 0 ? tp / expSet.size : 1;
  }

  // 2. Modality Conflict Detection Precision & Recall
  const detectedConflicts = multimodalResult?.alignment?.conflicts ?? [];
  const expectedConflicts = Array.isArray(spec.expectedConflicts) ? spec.expectedConflicts : null;
  let conflictPrecision = null;
  let conflictRecall = null;
  if (expectedConflicts) {
    const matchedExpected = expectedConflicts.filter((ec) =>
      detectedConflicts.some((dc) =>
        (!ec.kind || dc.kind === ec.kind) &&
        (!ec.spokenContains || dc.spokenValues.some((v) => v.includes(ec.spokenContains))) &&
        (!ec.visualContains || dc.visualValues.some((v) => v.includes(ec.visualContains))),
      ),
    ).length;
    conflictRecall = expectedConflicts.length > 0 ? matchedExpected / expectedConflicts.length : 1;
    conflictPrecision = detectedConflicts.length > 0
      ? Math.min(1, matchedExpected / detectedConflicts.length)
      : (expectedConflicts.length === 0 ? 1 : 0);
  }

  // 3. Provenance label integrity & cut-seam round-trip check
  const items = multimodalResult?.items ?? [];
  const validProvenanceCount = items.filter((it) => {
    const hasT = it.evidenceRefs?.some((r) => r.source === 'transcript');
    const hasO = it.evidenceRefs?.some((r) => r.source === 'ocr');
    if (hasT && hasO) return it.evidenceModality === 'combined' || it.evidenceModality === 'combined_conflict';
    if (hasO) return it.evidenceModality === 'visual';
    if (hasT) return it.evidenceModality === 'spoken';
    return false;
  }).length;
  const provenanceConsistencyRate = items.length > 0 ? validProvenanceCount / items.length : 1;

  const nonTrimmed = items.filter((it) => it.editedMapping && it.editedMapping.status !== 'trimmed');
  const maxCutSeamRoundTripErr = nonTrimmed.reduce(
    (mx, it) => Math.max(mx, it.editedMapping.seekRoundTripErrorSec ?? 0),
    0,
  );

  return {
    ...baseQuality,
    maxMergedSpanSec: multimodalResult?.maxMergedSpanSec ?? 0,
    collapsedDuplicates: multimodalResult?.collapsedDuplicates ?? 0,
    alignedPairCount: detectedPairs.length,
    conflictCount: detectedConflicts.length,
    provenanceCounts: multimodalResult?.provenanceCounts ?? {},
    provenanceConsistencyRate,
    alignmentPrecision,
    alignmentRecall,
    conflictPrecision,
    conflictRecall,
    maxCutSeamRoundTripErr,
  };
}
