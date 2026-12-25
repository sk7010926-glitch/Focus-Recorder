import { tokens } from '../transcription/metrics.mjs';
import {
  normalizeActiveSegments,
  mapTranscriptToEditedTimeline,
} from '../transcription/pipeline-guards.mjs';
import { codeTokens } from '../ocr/ocr-metrics.mjs';
import { contentTokens, extractVerifiableEntities } from '../summarization/summary-metrics.mjs';
import {
  ingestMultimodalTimeline,
  summarizeExtractive,
} from '../summarization/extractive-summarizer.mjs';

export { normalizeActiveSegments, mapTranscriptToEditedTimeline, ingestMultimodalTimeline };

const GREETING_FILLER_RE = /^(?:good (?:morning|afternoon|evening)|hey (?:everyone|developers|team)|welcome (?:back|to)|thanks for (?:joining|hopping)|can everyone see|let me (?:check if|switch over|zoom)|hope everyone|sounds good|drop a comment|questions welcome|thank you and see you)\b/i;

const TRANSITION_CUE_RE = /^(?:now let us|moving on to|next topic|in summary|second bug|first bug|first decision|finally|key limitation|root cause|action summary|for phase 2|however,|in section|part \d)\b/i;

const CODE_LINE_RE = /(?:^\s*(?:export|import|function|class|const|let|var|try|catch|finally|async|await|if|for|while|return)\b|=>|\{\s*\}|\w+\.\w+\([^)]*\)|^\s*node\s+\S+\.(?:mjs|js|ts))/;

const DEFINITION_RE = /\b(?:defined as|is called|means(?:\s+that)?\b|refers to|requires strictly|formula|quorum rule|invariant|theorem|rule\b|target\s+(?:commit|heap|ram)|policy\s*=|backoff\b.*\bfactor|q\s*=|f\s*=|t_[a-z]+\s*=)/i;

const EXAMPLE_RE = /\b(?:for example|for instance|e\.g\.|such as|suppose\b|case in point|tolerates\s+(?:one|two|\d+)|rescued\s+\d+|reclaimed\s+\d+|leaked\b|dropped?\b.*\bbackpressure|causes out-of-memory|3-node|5-node|demo\b|illustration)\b/i;

function cleanOcrText(raw) {
  return String(raw ?? '')
    .normalize('NFC')
    .replace(/[«¢•]+/g, ' ')
    .replace(/\|/g, ' | ')
    .replace(/\s+/g, ' ')
    .trim();
}

function jaccardSet(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let hits = 0;
  for (const x of a) if (b.has(x)) hits += 1;
  return hits / (a.size + b.size - hits);
}

function looksLikeCodeBlock(text) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  const syntaxCount = (s.match(/[{}();=>\[\]]/g) ?? []).length;
  const hasKeyword = CODE_LINE_RE.test(s);
  const cmd = /^(?:node|npm|npx|git|ffmpeg)\s+[\w./-]+/i.test(s);
  return (hasKeyword && syntaxCount >= 2) || syntaxCount >= 5 || cmd;
}

function hasLikelyOcrNoise(rawText) {
  const s = String(rawText ?? '');
  if (!s.trim()) return false;
  // Detect known OCR symbol artifacts like © substituting 0 or stray bullets without changing code identifiers
  return /[«¢©]|<\s*©|=\s*©|\b[A-Za-z]+\s+[IJ]\s*$/.test(s);
}

function isSentenceIncomplete(text) {
  const t = String(text ?? '').trim();
  if (!t) return false;
  if (/[.!?}"')\]]$/.test(t)) return false;
  if (looksLikeCodeBlock(t)) return false;
  return tokens(t).length >= 3;
}

/**
 * Stitch consecutive incomplete transcript segments without fabricating words,
 * strip upstream OCR glyphs for readable display (keeping raw verbatim quotes in evidenceRefs),
 * and collapse intra-modal & cross-modal duplicates.
 */
export function prepareNoteUnits(units, options = {}) {
  const { maxMergeGapSec = 90, maxMergeSpanSec = Infinity } = options;
  const warnings = [];
  const rawUnits = [...(units ?? [])].sort((a, b) => a.start - b.start);

  // 1. Stitch incomplete contiguous transcript fragments cleanly
  const stitched = [];
  for (let i = 0; i < rawUnits.length; i += 1) {
    const cur = rawUnits[i];
    const clean = cleanOcrText(cur.text);
    if (!clean || contentTokens(clean).length < 2) {
      if (clean && /[^\s\w]{3,}/.test(clean)) {
        warnings.push(`Skipped low-signal noisy ${cur.source} segment at ${cur.start}s`);
      }
      continue;
    }

    // Find the last incomplete segment of the same modality so interleaved OCR spans don't block ASR stitching
    let prevSame = null;
    for (let k = stitched.length - 1; k >= 0; k -= 1) {
      if (stitched[k].source === cur.source) {
        prevSame = stitched[k];
        break;
      }
    }
    if (
      prevSame &&
      cur.source === 'transcript' &&
      cur.start - prevSame.end <= 2.5 &&
      isSentenceIncomplete(prevSame.text)
    ) {
      prevSame.end = Math.max(prevSame.end, cur.end);
      prevSame.timestamp = [prevSame.start, prevSame.end];
      prevSame.text = `${prevSame.text} ${clean}`.replace(/\s+/g, ' ').trim();
      prevSame.evidenceRefs.push({
        id: cur.id,
        source: cur.source,
        start: cur.start,
        end: cur.end,
        timestamp: [cur.start, cur.end],
        quote: cur.text,
      });
      continue;
    }

    const ocrNoisy = cur.source === 'ocr' && hasLikelyOcrNoise(cur.text);
    if (ocrNoisy) {
      warnings.push(`Upstream OCR symbol noise detected in ${cur.id} (${cur.start}s-${cur.end}s); preserved verbatim.`);
    }

    stitched.push({
      id: cur.id,
      source: cur.source,
      start: cur.start,
      end: cur.end,
      timestamp: [cur.start, cur.end],
      text: clean,
      rawText: cur.text,
      ocrNoisy,
      isCode: cur.source === 'ocr' && looksLikeCodeBlock(cur.text),
      tokSet: new Set(contentTokens(clean)),
      evidenceRefs: [
        {
          id: cur.id,
          source: cur.source,
          start: cur.start,
          end: cur.end,
          timestamp: [cur.start, cur.end],
          quote: cur.text,
        },
      ],
    });
  }

  const lastTranscript = [...stitched].reverse().find((u) => u.source === 'transcript');
  if (lastTranscript && isSentenceIncomplete(lastTranscript.text)) {
    warnings.push(`Trailing transcript segment (${lastTranscript.id} @ ${lastTranscript.end}s) appears incomplete.`);
  }

  // 2. Collapse redundant duplicates (both repeated identical captures & cross-modal duplicates)
  const deduped = [];
  let collapsedCount = 0;

  for (const unit of stitched) {
    // Re-evaluate tokSet cleanly after any stitching
    unit.tokSet = new Set(contentTokens(unit.text));

    // Check recent and same-modality/cross-modality entries
    let mergedInto = null;
    for (let j = deduped.length - 1; j >= 0; j -= 1) {
      const existing = deduped[j];
      // Only merge intervals that are temporally adjacent/nearby and within capped total merge span
      // so long-range repeats never stretch an early item's timestamp across unrelated topics.
      if (unit.start - existing.end > maxMergeGapSec) continue;
      if (Number.isFinite(maxMergeSpanSec) && (unit.end - existing.start > maxMergeSpanSec)) continue;
      const sim = jaccardSet(unit.tokSet, existing.tokSet);

      if (existing.source === unit.source && sim >= 0.80) {
        mergedInto = existing;
        break;
      }
      if (
        existing.source !== unit.source &&
        !existing.isCode &&
        !unit.isCode &&
        sim >= 0.72 &&
        unit.start <= existing.end + 30 &&
        existing.start <= unit.end + 30
      ) {
        mergedInto = existing;
        break;
      }
    }

    if (mergedInto) {
      collapsedCount += 1;
      mergedInto.end = Math.max(mergedInto.end, unit.end);
      mergedInto.timestamp = [mergedInto.start, mergedInto.end];
      for (const ref of unit.evidenceRefs) {
        if (!mergedInto.evidenceRefs.some((r) => r.id === ref.id)) {
          mergedInto.evidenceRefs.push(ref);
        }
      }
    } else {
      deduped.push(unit);
    }
  }

  return { units: deduped, warnings, collapsedCount };
}

export function splitAtomicStatements(unit) {
  if (unit.isCode) {
    return [{ text: unit.rawText.trim(), cleanText: unit.text, isCode: true, unit }];
  }

  // OCR frames separated by '|' or newlines often represent distinct slide/board bullets or headers
  const isOcrStructured = unit.source === 'ocr' && (unit.rawText.includes('\n') || unit.rawText.includes('|'));
  const rawSegments = isOcrStructured
    ? unit.rawText.split(/\n+|\s+\|\s+/g).map((s) => cleanOcrText(s)).filter(Boolean)
    : cleanOcrText(unit.text)
      .split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/g)
      .map((s) => s.trim())
      .filter(Boolean);

  const out = [];
  for (const seg of rawSegments) {
    if (contentTokens(seg).length < 2) continue;
    // Skip pure conversational filler/housekeeping when not containing metrics/code
    const hasEntities = extractVerifiableEntities(seg).length > 0;
    if (GREETING_FILLER_RE.test(seg) && !hasEntities && rawSegments.length > 1) {
      continue;
    }
    out.push({
      text: seg,
      cleanText: seg,
      isCode: looksLikeCodeBlock(seg),
      unit,
    });
  }
  return out;
}

/**
 * Segment timeline units into coherent multimodal topics by detecting OCR topic transitions,
 * discourse boundary cues, temporal gaps, and local lexical similarity dips.
 */
export function segmentIntoTopics(preparedUnits, durationSec = 0) {
  if (preparedUnits.length === 0) return [];

  const groups = [];
  let current = {
    units: [],
    tokSet: new Set(),
    start: preparedUnits[0].start,
    end: preparedUnits[0].end,
  };

  const minTopicGap = Math.max(20, Math.min(60, durationSec > 0 ? durationSec * 0.08 : 30));

  for (let i = 0; i < preparedUnits.length; i += 1) {
    const u = preparedUnits[i];
    if (current.units.length === 0) {
      current.units.push(u);
      for (const t of u.tokSet) current.tokSet.add(t);
      current.start = u.start;
      current.end = u.end;
      continue;
    }

    const prevEnd = current.units[current.units.length - 1].end;
    const simWithTopic = jaccardSet(u.tokSet, current.tokSet);
    const hasSubstantiveTopic = current.units.length >= 2 || (current.end - current.start) >= 45;

    const isOcrShift = u.source === 'ocr' && u.start > current.start + 15 && simWithTopic < 0.14 && hasSubstantiveTopic;
    const isCueShift = u.source === 'transcript' && TRANSITION_CUE_RE.test(u.text) && hasSubstantiveTopic && simWithTopic < 0.22;
    const isGapShift = u.start - prevEnd >= minTopicGap && simWithTopic < 0.18 && current.units.length >= 2;
    const isLexicalDip = hasSubstantiveTopic && current.units.length >= 3 && simWithTopic < 0.08 && (u.start - current.start) >= 90;

    if (isOcrShift || isCueShift || isGapShift || isLexicalDip) {
      groups.push(current);
      current = {
        units: [u],
        tokSet: new Set(u.tokSet),
        start: u.start,
        end: u.end,
      };
    } else {
      current.units.push(u);
      for (const t of u.tokSet) current.tokSet.add(t);
      current.end = Math.max(current.end, u.end);
    }
  }
  if (current.units.length > 0) groups.push(current);

  // Merge tiny trailing single-unit topic without OCR anchors into closest neighbor if topic-less
  const consolidated = [];
  for (const g of groups) {
    const prev = consolidated[consolidated.length - 1];
    if (
      prev &&
      g.units.length === 1 &&
      !g.units[0].isCode &&
      g.units[0].source === 'transcript' &&
      (jaccardSet(prev.tokSet, g.tokSet) >= 0.12 || g.units[0].text.length < 70)
    ) {
      prev.units.push(...g.units);
      for (const t of g.tokSet) prev.tokSet.add(t);
      prev.end = Math.max(prev.end, g.end);
    } else {
      consolidated.push(g);
    }
  }

  return consolidated;
}

export function deriveGroundedHeading(group, index) {
  // 1. Prefer grounded OCR slide/board title if concise and non-code
  for (const u of group.units) {
    if (u.source !== 'ocr' || u.isCode) continue;
    const firstPart = u.rawText.split(/\n+|\s+\|\s+/)[0].replace(/[«¢•]+/g, ' ').replace(/\s+/g, ' ').trim();
    const wc = tokens(firstPart).length;
    if (wc >= 2 && wc <= 10 && !looksLikeCodeBlock(firstPart)) {
      return firstPart.replace(/[:\-|]+$/, '').trim();
    }
  }

  // 2. If topic centers on a code class/function, derive grounded Code heading
  for (const u of group.units) {
    if (!u.isCode) continue;
    const m = /(?:class|function|const|def)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(u.rawText);
    if (m) return `Code: ${m[1]}`;
  }

  // 3. Otherwise derive heading from leading clause in first substantive unit without cutting decimals/filenames
  const substantive = group.units.find((u) => !GREETING_FILLER_RE.test(u.text)) ?? group.units[0];
  const firstClause = cleanOcrText(substantive.text)
    .split(/(?<=[.!?])(?:\s+(?=[A-Z0-9"'(])|$)|;|\s+\|\s+/)[0]
    .trim();
  const words = firstClause.split(/\s+/);
  if (words.length <= 9) return firstClause;
  return `${words.slice(0, 8).join(' ')}...`;
}

export function classifyStatementCategory(stmt) {
  if (stmt.isCode) return 'codeSnippets';
  if (DEFINITION_RE.test(stmt.cleanText)) return 'definitions';
  if (EXAMPLE_RE.test(stmt.cleanText)) return 'examples';
  return 'keyPoints';
}

export function buildEvidenceLinkItem(stmt, crossRefs = []) {
  const refs = [...stmt.unit.evidenceRefs];
  for (const cr of crossRefs) {
    for (const r of cr.evidenceRefs) {
      if (!refs.some((x) => x.id === r.id)) refs.push(r);
    }
  }
  return {
    text: stmt.cleanText,
    ...(stmt.isCode ? { code: stmt.text } : {}),
    start: stmt.unit.start,
    end: stmt.unit.end,
    timestamp: [stmt.unit.start, stmt.unit.end],
    source: stmt.unit.source,
    ...(stmt.unit.ocrNoisy ? { upstreamOcrWarning: true } : {}),
    evidenceRefs: refs,
  };
}

/**
 * Render structured notes into clean readable Markdown preserving exact timestamps and citations.
 */
export function renderNotesMarkdown(notesResult) {
  if (!notesResult || notesResult.status === 'empty' || notesResult.topics.length === 0) {
    return '# Automatic Notes\n\n_No extractable speech or screen text detected._\n';
  }

  const lines = [`# Automatic Notes (${notesResult.domain.replace('_', ' ')})`, ''];
  if (notesResult.warnings?.length) {
    lines.push('> Warnings: ' + notesResult.warnings.join(' | '), '');
  }

  for (const topic of notesResult.topics) {
    lines.push(`## ${topic.index}. ${topic.heading} [${topic.start.toFixed(1)}s - ${topic.end.toFixed(1)}s]`, '');

    const writeSection = (label, items) => {
      if (!items || items.length === 0) return;
      lines.push(`### ${label}`);
      for (const it of items) {
        const cite = it.evidenceRefs.map((r) => `${r.id}@${Math.round(r.start)}s`).join(', ');
        lines.push(`- [${it.start.toFixed(1)}s-${it.end.toFixed(1)}s] (${cite}) ${it.text}`);
      }
      lines.push('');
    };

    writeSection('Definitions & Rules', topic.definitions);
    writeSection('Key Points & Decisions', topic.keyPoints);
    writeSection('Examples & Benchmarks', topic.examples);

    if (topic.codeSnippets?.length) {
      lines.push('### Code Snippets & Commands');
      for (const c of topic.codeSnippets) {
        const cite = c.evidenceRefs.map((r) => `${r.id}@${Math.round(r.start)}s`).join(', ');
        lines.push(`- [${c.start.toFixed(1)}s-${c.end.toFixed(1)}s] (${cite}):`);
        lines.push('```text');
        lines.push(c.code ?? c.text);
        lines.push('```');
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

/**
 * Generate structured hierarchical browser-local Automatic Notes from multimodal timelines,
 * distinct from Phase 3's flat AI Summary while reusing Phase 1A/2/3 components.
 */
export function generateStructuredNotes(timelineInput, options = {}) {
  const {
    domain: requestedDomain = 'auto',
    clips = null,
    includeSummaryComparison = true,
  } = options;

  const t0 = performance.now();
  const { units: rawUnits, durationSec } = ingestMultimodalTimeline(timelineInput);
  const { units: preparedUnits, warnings, collapsedCount } = prepareNoteUnits(rawUnits);

  if (preparedUnits.length === 0) {
    return {
      status: 'empty',
      method: 'structured-notes-v1',
      domain: requestedDomain,
      durationSec,
      warnings: warnings.length > 0 ? warnings : ['Empty or whitespace-only transcript and OCR input.'],
      collapsedDuplicates: collapsedCount,
      topics: [],
      flatItems: [],
      editedTimeline: clips ? [] : null,
      markdownNotes: '# Automatic Notes\n\n_No extractable speech or screen text detected._\n',
      summaryBaseline: null,
      elapsedMs: performance.now() - t0,
    };
  }

  // Run Phase 3 Extractive MMR as domain detector & flat baseline comparison
  const summaryBaseline = includeSummaryComparison
    ? summarizeExtractive({ units: rawUnits, durationSec }, { domain: requestedDomain, clips })
    : null;
  const resolvedDomain = summaryBaseline?.domain ?? (requestedDomain === 'auto' ? 'lecture' : requestedDomain);

  const topicGroups = segmentIntoTopics(preparedUnits, durationSec);
  const globalSeenTokenSets = [];
  const topics = [];
  const flatItems = [];

  for (let idx = 0; idx < topicGroups.length; idx += 1) {
    const grp = topicGroups[idx];
    const heading = deriveGroundedHeading(grp, idx + 1);
    const definitions = [];
    const keyPoints = [];
    const examples = [];
    const codeSnippets = [];

    // Expand units inside topic into atomic statements + skip pure greetings
    const allStmts = [];
    for (const u of grp.units) {
      const stmts = splitAtomicStatements(u);
      for (const st of stmts) allStmts.push(st);
    }

    for (const st of allStmts) {
      if (GREETING_FILLER_RE.test(st.cleanText) && extractVerifiableEntities(st.cleanText).length === 0) {
        continue;
      }

      const stTokSet = new Set(contentTokens(st.cleanText));
      // Global non-code redundancy filter (skip near-identical restatements across or within topics)
      if (!st.isCode && stTokSet.size > 0) {
        const isRedundant = globalSeenTokenSets.some((prevSet) => jaccardSet(stTokSet, prevSet) >= 0.68);
        if (isRedundant) continue;
        globalSeenTokenSets.push(stTokSet);
      }

      // Link any corroborating cross-modal unit in the same topic
      const crossRefs = grp.units.filter(
        (other) => other.source !== st.unit.source && jaccardSet(stTokSet, other.tokSet) >= 0.16,
      );

      const category = classifyStatementCategory(st);
      const item = buildEvidenceLinkItem(st, crossRefs);
      if (category === 'codeSnippets') codeSnippets.push(item);
      else if (category === 'definitions') definitions.push(item);
      else if (category === 'examples') examples.push(item);
      else keyPoints.push(item);

      flatItems.push({ kind: category, topicIndex: idx + 1, ...item });
    }

    if (definitions.length + keyPoints.length + examples.length + codeSnippets.length === 0) {
      continue;
    }

    topics.push({
      index: topics.length + 1,
      heading,
      start: grp.start,
      end: grp.end,
      timestamp: [grp.start, grp.end],
      definitions,
      keyPoints,
      examples,
      codeSnippets,
    });
  }

  const editedTimeline = Array.isArray(clips) && clips.length > 0
    ? mapTranscriptToEditedTimeline(flatItems, clips)
    : null;

  const result = {
    status: topics.length > 0 ? 'ok' : 'empty',
    method: 'structured-notes-v1',
    domain: resolvedDomain,
    durationSec,
    warnings,
    collapsedDuplicates: collapsedCount,
    topics,
    flatItems,
    editedTimeline,
    summaryBaseline,
    elapsedMs: performance.now() - t0,
  };
  result.markdownNotes = renderNotesMarkdown(result);
  return result;
}
