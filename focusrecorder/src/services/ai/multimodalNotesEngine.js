import {
  ingestMultimodalTimeline,
  prepareNoteUnits,
  segmentIntoTopics,
  deriveGroundedHeading,
  splitAtomicStatements,
  classifyStatementCategory,
} from './notesEngine.js';
import { summarizeExtractive, GREETING_FILLER_RE } from './extractiveSummarizer.js';
import { contentTokens, extractVerifiableEntities } from './textMetrics.js';
import { mapMultimodalItemsToEditedTimeline } from './timelineMapper.js';

export { ingestMultimodalTimeline, mapMultimodalItemsToEditedTimeline };

const NUMBER_WORDS = new Map([
  ['zero', '0'], ['one', '1'], ['two', '2'], ['three', '3'], ['four', '4'],
  ['five', '5'], ['six', '6'], ['seven', '7'], ['eight', '8'], ['nine', '9'], ['ten', '10'],
]);

function jaccardSet(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let hits = 0;
  for (const x of a) if (b.has(x)) hits += 1;
  return hits / (a.size + b.size - hits);
}

/**
 * Extract unit-normalized quantitative values from a statement so equivalent notations
 * ("50 milliseconds" vs "50 ms", "6.1 percent" vs "6.1%") match instead of false-flagging conflicts,
 * while genuine numeric mismatches (250 ms vs 150 ms, 30s vs 45s) are caught deterministically.
 */
export function extractComparableValues(text) {
  const normalized = String(text ?? '')
    .toLowerCase()
    .replace(/\b(zero|one|two|three|four|five|six|seven|eight|nine|ten)\b/g, (m) => NUMBER_WORDS.get(m) ?? m)
    .replace(/\bmilliseconds?\b/g, 'ms')
    .replace(/\bseconds?\b|\bsecs?\b/g, 's')
    .replace(/\bpercent\b/g, '%')
    .replace(/\bmegabytes?\b/g, 'mb')
    .replace(/\bgigabytes?\b/g, 'gb');

  const values = [];
  for (const m of normalized.matchAll(/(\d+(?:\.\d+)?)\s*(ms|s|%|mb|gb|kb|x|px|m)?(?![a-z0-9])/g)) {
    let num = Number(m[1]);
    let unit = m[2] ?? '';
    if (!Number.isFinite(num)) continue;
    // Normalize seconds <-> ms cleanly above 100ms only when explicitly marked in seconds vs ms
    if (unit === 's' && num >= 0.05 && num <= 120) {
      // Keep canonical seconds AND add ms alias on comparison
    }
    values.push({ raw: m[0].trim(), num, unit });
  }
  return values;
}

function valuesEquivalent(a, b) {
  if (a.num === b.num && (!a.unit || !b.unit || a.unit === b.unit)) return true;
  if (a.unit === 's' && b.unit === 'ms' && Math.abs(a.num * 1000 - b.num) < 1e-6) return true;
  if (a.unit === 'ms' && b.unit === 's' && Math.abs(a.num - b.num * 1000) < 1e-6) return true;
  return false;
}

function expandSemanticTokens(tokSet, rawText) {
  const expanded = new Set(tokSet);
  for (const m of String(rawText ?? '').matchAll(/\b[a-z]+(?:[A-Z][a-z0-9]+)+\b/g)) {
    for (const part of m[0].split(/(?=[A-Z])/)) {
      const p = part.toLowerCase();
      if (p.length >= 2) expanded.add(p);
    }
  }
  for (const tok of tokSet) {
    if (tok.endsWith('s') && tok.length >= 5) expanded.add(tok.slice(0, -1));
  }
  return expanded;
}

/**
 * Align speech (transcript) and visual (OCR) units using direct temporal overlap AND
 * configurable delayed-speech / lookahead windows, plus explicit modality conflict detection.
 */
export function alignSpeechAndVisualEvidence(preparedUnits, options = {}) {
  const {
    delayAfterVisualSec = 25,
    delayBeforeVisualSec = 10,
  } = options;

  const speechUnits = preparedUnits.filter((u) => u.source === 'transcript');
  const visualUnits = preparedUnits.filter((u) => u.source === 'ocr');

  const alignmentsByUnitId = new Map();
  const alignedPairs = [];
  const conflicts = [];

  for (const t of speechUnits) {
    let bestMatch = null;
    let bestScore = 0;
    const tEnts = new Set(extractVerifiableEntities(t.text));
    const tSem = expandSemanticTokens(t.tokSet, t.rawText ?? t.text);

    for (const o of visualUnits) {
      const overlap = Math.min(t.end, o.end) - Math.max(t.start, o.start);
      let relation;
      let offsetSec;
      let temporalScore;

      if (overlap >= 0) {
        relation = 'overlapping';
        offsetSec = Number((t.start - o.start).toFixed(2));
        temporalScore = 1.0;
      } else if (t.start > o.end && t.start - o.end <= delayAfterVisualSec) {
        relation = 'delayed_speech';
        offsetSec = Number((t.start - o.start).toFixed(2));
        temporalScore = Math.exp(-(t.start - o.end) / 15);
      } else if (o.start > t.end && o.start - t.end <= delayBeforeVisualSec) {
        relation = 'delayed_visual';
        offsetSec = Number((o.start - t.start).toFixed(2));
        temporalScore = Math.exp(-(o.start - t.end) / 12);
      } else {
        continue;
      }

      const oSem = expandSemanticTokens(o.tokSet, o.rawText ?? o.text);
      const sim = jaccardSet(tSem, oSem);
      const oEnts = new Set(extractVerifiableEntities(o.text));
      const sharedEnts = [...tEnts].filter((e) => oEnts.has(e)).length;

      if (sim < 0.14 && sharedEnts === 0) continue;

      const score = temporalScore * (0.65 + sim + 0.25 * Math.min(3, sharedEnts));
      if (score > bestScore) {
        bestScore = score;
        bestMatch = { ocrUnit: o, relation, offsetSec, sim, sharedEnts, temporalScore };
      }
    }

    if (bestMatch) {
      const o = bestMatch.ocrUnit;
      const tVals = extractComparableValues(t.text);
      const oVals = extractComparableValues(o.text);

      // Detect genuine quantitative conflicts when matching metric contexts share high overlap
      let conflict = null;
      if (o.ocrNoisy && tVals.some((v) => v.num === 0) && o.rawText.includes('©')) {
        conflict = {
          kind: 'ocr_corruption_vs_speech',
          spokenValues: tVals.map((v) => v.raw),
          visualValues: ['©'],
          spokenRef: t.evidenceRefs[0],
          visualRef: o.evidenceRefs[0],
          description: `Speech states ${tVals.filter((v) => v.num === 0).map((v) => v.raw).join('/')} while OCR contains noisy glyph '©'`,
        };
      } else if (tVals.length > 0 && oVals.length > 0 && (bestMatch.sim >= 0.20 || bestMatch.sharedEnts >= 1)) {
        const unmatchedSpoken = tVals.filter((tv) => !oVals.some((ov) => valuesEquivalent(tv, ov)));
        const unmatchedVisual = oVals.filter((ov) => !tVals.some((tv) => valuesEquivalent(tv, ov)));
        // Flag conflict if corresponding units exist on the same topic AND both sides present differing values of same unit
        const sameUnitMismatch = unmatchedSpoken.filter((sv) =>
          unmatchedVisual.some((vv) => sv.unit === vv.unit && Math.abs(sv.num - vv.num) > 1e-6),
        );
        if (sameUnitMismatch.length > 0) {
          const matchingVis = unmatchedVisual.filter((vv) =>
            sameUnitMismatch.some((sv) => sv.unit === vv.unit && Math.abs(sv.num - vv.num) > 1e-6),
          );
          conflict = {
            kind: 'numeric_value_mismatch',
            spokenValues: sameUnitMismatch.map((x) => x.raw),
            visualValues: matchingVis.map((x) => x.raw),
            spokenRef: t.evidenceRefs[0],
            visualRef: o.evidenceRefs[0],
            description: `Spoken mentions [${sameUnitMismatch.map((x) => x.raw).join(', ')}] while visual OCR shows [${matchingVis.map((x) => x.raw).join(', ')}]`,
          };
        }
      }

      if (conflict) conflicts.push(conflict);
      const pairRecord = {
        transcriptId: t.id,
        ocrId: o.id,
        relation: bestMatch.relation,
        offsetSec: bestMatch.offsetSec,
        similarity: Number(bestMatch.sim.toFixed(4)),
        conflict,
        spokenTimestamp: t.timestamp,
        visualTimestamp: o.timestamp,
      };
      alignedPairs.push(pairRecord);

      if (!alignmentsByUnitId.has(t.id)) alignmentsByUnitId.set(t.id, []);
      if (!alignmentsByUnitId.has(o.id)) alignmentsByUnitId.set(o.id, []);
      alignmentsByUnitId.get(t.id).push({ partner: o, ...pairRecord });
      alignmentsByUnitId.get(o.id).push({ partner: t, ...pairRecord });
    }
  }

  // Track uncovered intervals for explicit missing-evidence diagnostics
  const missingSpeechForVisual = visualUnits
    .filter((v) => !alignmentsByUnitId.has(v.id))
    .map((v) => ({ unitId: v.id, timestamp: v.timestamp, reason: 'No corroborated speech within delayed alignment window' }));
  const missingVisualForSpeech = speechUnits
    .filter((s) => !GREETING_FILLER_RE.test(s.text) && !alignmentsByUnitId.has(s.id))
    .map((s) => ({ unitId: s.id, timestamp: s.timestamp, reason: 'Spoken-only segment (no aligned visual frame)' }));

  return {
    alignmentsByUnitId,
    alignedPairs,
    conflicts,
    missingSpeechForVisual,
    missingVisualForSpeech,
  };
}

/**
 * Generate Timestamp-Based Multimodal Notes reusing Phase 1A/2/3/4 pipelines with:
 * - Capped duplicate merge spans (maxMergeSpanSec = 120)
 * - Accurate delayed-speech & overlapping speech<->OCR alignment
 * - Modality provenance ('spoken' | 'visual' | 'combined' | 'combined_conflict')
 * - Modality conflict preservation & cut-seam-accurate edited-timeline navigation
 */
export function generateTimestampedMultimodalNotes(timelineInput, options = {}) {
  const {
    domain: requestedDomain = 'auto',
    clips = null,
    maxMergeSpanSec = 120,
    maxMergeGapSec = 90,
    delayAfterVisualSec = 25,
    delayBeforeVisualSec = 10,
  } = options;

  const t0 = performance.now();
  const { units: rawUnits, durationSec } = ingestMultimodalTimeline(timelineInput);
  const { units: preparedUnits, warnings, collapsedCount } = prepareNoteUnits(rawUnits, {
    maxMergeSpanSec,
    maxMergeGapSec,
  });

  if (preparedUnits.length === 0) {
    return {
      status: 'empty',
      method: 'timestamp-multimodal-notes-v1',
      domain: requestedDomain,
      durationSec,
      warnings: warnings.length > 0 ? warnings : ['Empty or whitespace-only transcript and OCR input.'],
      maxMergedSpanSec: 0,
      collapsedDuplicates: collapsedCount,
      alignment: { alignedPairs: [], conflicts: [], missingSpeechForVisual: [], missingVisualForSpeech: [] },
      provenanceCounts: { spoken: 0, visual: 0, combined: 0, combined_conflict: 0 },
      topics: [],
      items: [],
      editedTimeline: clips ? [] : null,
      markdownNotes: '# Multimodal Timestamp Notes\n\n_No extractable speech or screen text detected._\n',
      elapsedMs: performance.now() - t0,
    };
  }

  const maxMergedSpanSec = preparedUnits
    .filter((u) => u.evidenceRefs.length > 1)
    .reduce((mx, u) => Math.max(mx, Number((u.end - u.start).toFixed(3))), 0);

  const summaryBaseline = summarizeExtractive({ units: rawUnits, durationSec }, { domain: requestedDomain, clips });
  const resolvedDomain = summaryBaseline?.domain ?? (requestedDomain === 'auto' ? 'lecture' : requestedDomain);

  const alignment = alignSpeechAndVisualEvidence(preparedUnits, {
    delayAfterVisualSec,
    delayBeforeVisualSec,
  });

  const topicGroups = segmentIntoTopics(preparedUnits, durationSec);
  const globalSeenTokenSets = [];
  const globalSeenCodeKeys = new Set();
  const topics = [];
  const allItems = [];
  const provenanceCounts = { spoken: 0, visual: 0, combined: 0, combined_conflict: 0 };

  for (let idx = 0; idx < topicGroups.length; idx += 1) {
    const grp = topicGroups[idx];
    const heading = deriveGroundedHeading(grp, idx + 1);
    const definitions = [];
    const importantInstructions = [];
    const decisions = [];
    const keyPoints = [];
    const examples = [];
    const codeSnippets = [];

    for (const u of grp.units) {
      const stmts = splitAtomicStatements(u);
      for (const st of stmts) {
        if (GREETING_FILLER_RE.test(st.cleanText) && extractVerifiableEntities(st.cleanText).length === 0) {
          continue;
        }
        const normStmt = st.cleanText.toLowerCase().replace(/[:\-|]+$/, '').trim();
        const normHead = heading.toLowerCase().replace(/[:\-|]+$/, '').trim();
        if (!st.isCode && normStmt === normHead && grp.units.length > 0 && stmts.length > 1) {
          continue;
        }
        if (st.isCode) {
          const codeKey = st.text.replace(/\s+/g, '');
          if (globalSeenCodeKeys.has(codeKey)) continue;
          globalSeenCodeKeys.add(codeKey);
        }
        const stTokSet = new Set(contentTokens(st.cleanText));
        if (!st.isCode && stTokSet.size > 0) {
          const dup = globalSeenTokenSets.some((prev) => jaccardSet(stTokSet, prev) >= 0.62);
          if (dup) continue;
          globalSeenTokenSets.push(stTokSet);
        }

        const unitMatches = alignment.alignmentsByUnitId.get(u.id) ?? [];
        const refs = [...u.evidenceRefs];
        for (const m of unitMatches) {
          for (const pr of m.partner.evidenceRefs) {
            if (!refs.some((x) => x.id === pr.id)) refs.push(pr);
          }
        }

        const hasSpeech = refs.some((r) => r.source === 'transcript');
        const hasVisual = refs.some((r) => r.source === 'ocr');
        const primaryConflict = unitMatches.find((m) => m.conflict)?.conflict ?? null;

        let evidenceModality = 'spoken';
        if (hasSpeech && hasVisual) {
          evidenceModality = primaryConflict ? 'combined_conflict' : 'combined';
        } else if (hasVisual) {
          evidenceModality = 'visual';
        }
        provenanceCounts[evidenceModality] += 1;

        const speechRef = refs.find((r) => r.source === 'transcript') ?? null;
        const visualRef = refs.find((r) => r.source === 'ocr') ?? null;
        const primaryMatch = unitMatches[0] ?? null;

        const category = classifyStatementCategory(st);
        const item = {
          kind: category,
          topicIndex: topics.length + 1,
          text: st.cleanText,
          ...(st.isCode ? { code: st.text } : {}),
          start: u.start,
          end: u.end,
          timestamp: [u.start, u.end],
          source: u.source,
          evidenceModality,
          spokenTimestamp: speechRef ? [speechRef.start, speechRef.end] : null,
          visualTimestamp: visualRef ? [visualRef.start, visualRef.end] : null,
          alignment: primaryMatch
            ? { relation: primaryMatch.relation, offsetSec: primaryMatch.offsetSec }
            : null,
          conflict: primaryConflict,
          ...(u.ocrNoisy ? { upstreamOcrWarning: true } : {}),
          evidenceRefs: refs,
        };

        if (category === 'codeSnippets') codeSnippets.push(item);
        else if (category === 'definitions') definitions.push(item);
        else if (category === 'importantInstructions') importantInstructions.push(item);
        else if (category === 'decisions') decisions.push(item);
        else if (category === 'examples') examples.push(item);
        else keyPoints.push(item);
        allItems.push(item);
      }
    }

    if (
      definitions.length +
        importantInstructions.length +
        decisions.length +
        keyPoints.length +
        examples.length +
        codeSnippets.length ===
      0
    ) {
      continue;
    }

    topics.push({
      index: topics.length + 1,
      heading,
      start: grp.start,
      end: grp.end,
      timestamp: [grp.start, grp.end],
      definitions,
      importantInstructions,
      decisions,
      keyPoints,
      examples,
      codeSnippets,
    });
  }

  // Apply cut-seam-accurate edited-timeline mapping to every note item & attach directly
  const editedTimeline = mapMultimodalItemsToEditedTimeline(allItems, clips ?? []);
  for (let i = 0; i < allItems.length; i += 1) {
    allItems[i].editedMapping = {
      status: editedTimeline[i].status,
      seekOrigTime: editedTimeline[i].seekOrigTime,
      seekEditedTime: editedTimeline[i].seekEditedTime,
      editedStart: editedTimeline[i].editedStart,
      editedEnd: editedTimeline[i].editedEnd,
      editedSlices: editedTimeline[i].editedSlices,
      seekRoundTripErrorSec: editedTimeline[i].seekRoundTripErrorSec,
    };
  }

  const out = {
    status: topics.length > 0 ? 'ok' : 'empty',
    method: 'timestamp-multimodal-notes-v1',
    domain: resolvedDomain,
    durationSec,
    warnings,
    maxMergedSpanSec,
    collapsedDuplicates: collapsedCount,
    alignment: {
      alignedPairCount: alignment.alignedPairs.length,
      alignedPairs: alignment.alignedPairs,
      conflictCount: alignment.conflicts.length,
      conflicts: alignment.conflicts,
      missingSpeechCount: alignment.missingSpeechForVisual.length,
      missingVisualCount: alignment.missingVisualForSpeech.length,
    },
    provenanceCounts,
    topics,
    items: allItems,
    editedTimeline: Array.isArray(clips) && clips.length > 0 ? editedTimeline : null,
    summaryBaseline,
    elapsedMs: performance.now() - t0,
  };
  out.markdownNotes = renderMultimodalNotesMarkdown(out);
  return out;
}

export function renderMultimodalNotesMarkdown(res) {
  if (!res || res.status === 'empty' || res.topics.length === 0) {
    return '# Multimodal Timestamp Notes\n\n_No extractable speech or screen text detected._\n';
  }
  const lines = [`# Multimodal Timestamp Notes (${res.domain.replace('_', ' ')})`, ''];
  if (res.warnings?.length) lines.push('> Warnings: ' + res.warnings.join(' | '), '');
  if (res.alignment?.conflicts?.length) {
    lines.push('> Modality Conflicts: ' + res.alignment.conflicts.map((c) => c.description).join(' | '), '');
  }

  for (const topic of res.topics) {
    lines.push(`## ${topic.index}. ${topic.heading} [${topic.start.toFixed(1)}s - ${topic.end.toFixed(1)}s]`, '');
    for (const [label, list] of [
      ['Definitions', topic.definitions],
      ['Important Instructions', topic.importantInstructions],
      ['Decisions & Action Items', topic.decisions],
      ['Key Points', topic.keyPoints],
      ['Examples', topic.examples],
      ['Code Snippets & Commands', topic.codeSnippets],
    ]) {
      if (!list?.length) continue;
      lines.push(`### ${label}`);
      for (const it of list) {
        const badge = `[${it.evidenceModality.toUpperCase()}]`;
        const nav = it.editedMapping?.seekOrigTime !== null && it.editedMapping?.seekOrigTime !== undefined
          ? `orig=${it.editedMapping.seekOrigTime}s/edit=${it.editedMapping.seekEditedTime}s`
          : 'trimmed';
        const conflictNote = it.conflict ? ` ⚠️ CONFLICT: ${it.conflict.description}` : '';
        if (it.kind === 'codeSnippets') {
          lines.push(`- ${badge} (${nav}):${conflictNote}`);
          lines.push('```text');
          lines.push(it.code ?? it.text);
          lines.push('```');
        } else {
          lines.push(`- ${badge} (${nav}) ${it.text}${conflictNote}`);
        }
      }
      lines.push('');
    }
  }
  return lines.join('\n');
}
