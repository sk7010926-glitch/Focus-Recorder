import { tokens } from '../transcription/metrics.mjs';
import {
  normalizeActiveSegments,
  mapTranscriptToEditedTimeline,
} from '../transcription/pipeline-guards.mjs';
import { contentTokens, extractVerifiableEntities } from './summary-metrics.mjs';

export { normalizeActiveSegments, mapTranscriptToEditedTimeline };

const DOMAIN_CUES = {
  lecture: [
    /\b(defined as|definition|theorem|algorithm|quorum|formula|architecture|trade-?off|therefore|because|requires|invariant|property)\b/i,
  ],
  meeting: [
    /\b(decided|decision|agreed|action|owner|assign(?:ed)?|deadline|due|friday|monday|blocker|ship|release|target|budget)\b/i,
  ],
  coding_tutorial: [
    /\b(function|export|class|const|let|return|async|await|worker|queue|abort|terminate|fix(?:ed)?|bug|leak|refactor|throws?)\b/i,
    /[{}()=>;]/,
  ],
  research: [
    /\b(benchmark|measured|experiment|hypothesis|baseline|evaluated|results?|limitation|dataset|table|accuracy|latency|memory|compared)\b/i,
  ],
};

function cleanDisplayText(raw) {
  return String(raw ?? '')
    .normalize('NFC')
    .replace(/[«¢•]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitIntoStatements(unit) {
  const cleaned = cleanDisplayText(unit.text);
  if (!cleaned) return [];

  // For code-heavy OCR frames, keep semicolon/line blocks compact instead of shattering every token
  const looksLikeCode = (cleaned.match(/[{}();=>]/g) ?? []).length >= 3;
  if (looksLikeCode && cleaned.length <= 420) {
    return [cleaned];
  }

  // Split at sentence boundaries while keeping decimals (1.08), acronyms, and abbreviations intact
  const parts = cleaned
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/g)
    .map((s) => s.trim())
    .filter((s) => s.length >= 16);

  if (parts.length === 0) return [cleaned];

  // Merge overly tiny trailing fragment into previous statement
  const merged = [];
  for (const p of parts) {
    if (merged.length > 0 && tokens(p).length < 4) {
      merged[merged.length - 1] = `${merged[merged.length - 1]} ${p}`;
    } else {
      merged.push(p);
    }
  }
  return merged;
}

function jaccardSimilarity(setA, setB) {
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersect = 0;
  for (const item of setA) {
    if (setB.has(item)) intersect += 1;
  }
  const union = setA.size + setB.size - intersect;
  return union > 0 ? intersect / union : 0;
}

/**
 * Ingest heterogeneous Phase 1A Whisper chunks and Phase 2 OCR segments into
 * a normalized chronological timeline.
 */
export function ingestMultimodalTimeline(input = {}) {
  if (Array.isArray(input?.units)) {
    const maxEnd = input.units.reduce((acc, u) => Math.max(acc, u.end ?? 0), 0);
    const resolvedDuration = Number.isFinite(input.durationSec) && input.durationSec > 0 ? input.durationSec : maxEnd;
    return { units: input.units, durationSec: resolvedDuration };
  }
  const { transcriptChunks = [], ocrSegments = [], durationSec = null } = input;
  const units = [];

  transcriptChunks.forEach((chunk, idx) => {
    const ts = chunk.timestamp ?? [chunk.start, chunk.end];
    const start = Number(ts?.[0] ?? 0);
    const end = Number(ts?.[1] ?? start);
    const raw = String(chunk.text ?? '').trim();
    if (!raw || !Number.isFinite(start) || !Number.isFinite(end)) return;
    units.push({
      id: `T#${idx}`,
      source: 'transcript',
      index: idx,
      start: Math.max(0, start),
      end: Math.max(start, end),
      timestamp: [Math.max(0, start), Math.max(start, end)],
      text: raw,
    });
  });

  ocrSegments.forEach((seg, idx) => {
    const ts = seg.timestamp ?? [seg.start, seg.end];
    const start = Number(ts?.[0] ?? 0);
    const end = Number(ts?.[1] ?? start);
    const raw = String(seg.rawText ?? seg.text ?? '').trim();
    if (!raw || !Number.isFinite(start) || !Number.isFinite(end)) return;
    units.push({
      id: `O#${idx}`,
      source: 'ocr',
      index: idx,
      start: Math.max(0, start),
      end: Math.max(start, end),
      timestamp: [Math.max(0, start), Math.max(start, end)],
      text: raw,
    });
  });

  units.sort((a, b) => a.start - b.start || (a.source === 'transcript' ? -1 : 1));

  const maxEnd = units.reduce((acc, u) => Math.max(acc, u.end), 0);
  const resolvedDuration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : maxEnd;
  return { units, durationSec: resolvedDuration };
}

function detectDomain(units, requestedDomain) {
  if (requestedDomain && requestedDomain !== 'auto') return requestedDomain;
  const full = units.map((u) => u.text).join(' ');
  let best = 'lecture';
  let bestHits = -1;
  for (const [domain, patterns] of Object.entries(DOMAIN_CUES)) {
    let hits = 0;
    for (const rx of patterns) {
      const m = full.match(new RegExp(rx.source, 'gi'));
      hits += m ? m.length : 0;
    }
    if (hits > bestHits) {
      bestHits = hits;
      best = domain;
    }
  }
  return best;
}

/**
 * Deterministic multimodal extractive summarizer using TF-IDF centrality,
 * transcript<->OCR corroboration, unique visual-data signaling, domain cues, and MMR diversity.
 */
export function summarizeExtractive(timelineInput, options = {}) {
  const {
    maxBullets = 8,
    minBullets = 3,
    mmrLambda = 0.72,
    domain: requestedDomain = 'auto',
    clips = null,
  } = options;

  const { units, durationSec } = Array.isArray(timelineInput)
    ? ingestMultimodalTimeline({ transcriptChunks: timelineInput })
    : ingestMultimodalTimeline(timelineInput);

  if (units.length === 0) {
    return {
      method: 'extractive-mmr',
      domain: requestedDomain,
      durationSec,
      overview: '',
      bullets: [],
      chapters: [],
      editedTimeline: clips ? [] : null,
      elapsedMs: 0,
    };
  }

  const t0 = performance.now();
  const domain = detectDomain(units, requestedDomain);

  // 1. Expand units into timestamped atomic candidate statements while preserving exact provenance
  const candidates = [];
  for (const unit of units) {
    const stmts = splitIntoStatements(unit);
    for (const stmt of stmts) {
      const cToks = contentTokens(stmt);
      if (cToks.length < 3) continue;
      const entities = extractVerifiableEntities(stmt);
      candidates.push({
        text: stmt,
        source: unit.source,
        unitId: unit.id,
        start: unit.start,
        end: unit.end,
        timestamp: [unit.start, unit.end],
        quote: unit.text,
        toks: cToks,
        tokSet: new Set(cToks),
        entitySet: new Set(entities),
      });
    }
  }

  if (candidates.length === 0) {
    const first = units[0];
    return {
      method: 'extractive-mmr',
      domain,
      durationSec,
      overview: cleanDisplayText(first.text),
      bullets: [{
        text: cleanDisplayText(first.text),
        start: first.start,
        end: first.end,
        timestamp: first.timestamp,
        source: first.source,
        score: 1,
        evidenceRefs: [{ id: first.id, source: first.source, start: first.start, end: first.end, timestamp: first.timestamp, quote: first.text }],
      }],
      chapters: [],
      editedTimeline: null,
      elapsedMs: performance.now() - t0,
    };
  }

  // 2. Document frequency & TF-IDF vectors across candidates
  const df = new Map();
  for (const cand of candidates) {
    for (const t of cand.tokSet) {
      df.set(t, (df.get(t) ?? 0) + 1);
    }
  }
  const N = candidates.length;
  const transcriptTokensAll = new Set(
    units.filter((u) => u.source === 'transcript').flatMap((u) => contentTokens(u.text)),
  );
  const transcriptEntitiesAll = new Set(
    units.filter((u) => u.source === 'transcript').flatMap((u) => extractVerifiableEntities(u.text)),
  );

  for (const cand of candidates) {
    let tfidfSum = 0;
    for (const t of cand.toks) {
      const idf = Math.log(1 + N / (1 + (df.get(t) ?? 1)));
      tfidfSum += idf;
    }
    cand.tfidfNorm = tfidfSum / Math.sqrt(Math.max(4, cand.toks.length));
  }

  // 3. Score each candidate: salience + cross-modal support + unique OCR value + domain cues + length fit
  const domainPatterns = DOMAIN_CUES[domain] ?? [];
  for (let i = 0; i < candidates.length; i += 1) {
    const c = candidates[i];

    // Centrality vs rest of document
    let centrality = 0;
    for (let j = 0; j < candidates.length; j += 1) {
      if (i === j) continue;
      centrality += jaccardSimilarity(c.tokSet, candidates[j].tokSet);
    }
    centrality = centrality / Math.max(1, candidates.length - 1);

    // Cross-modal alignment (does the opposite modality discuss the same topic nearby?)
    const crossRefs = [];
    for (const other of units) {
      if (other.source === c.source) continue;
      const overlapWindow = c.start <= other.end + 15 && other.start <= c.end + 15;
      const sim = jaccardSimilarity(c.tokSet, new Set(contentTokens(other.text)));
      if ((overlapWindow && sim >= 0.14) || sim >= 0.28) {
        crossRefs.push({ other, sim });
      }
    }
    crossRefs.sort((a, b) => b.sim - a.sim);

    const crossModalBoost = crossRefs.length > 0 ? 0.35 : 0;

    // Novel visual entities on OCR that were not spoken verbatim
    let ocrNovelBoost = 0;
    if (c.source === 'ocr') {
      const unseenEnts = [...c.entitySet].filter((e) => !transcriptEntitiesAll.has(e));
      const unseenToks = [...c.tokSet].filter((t) => !transcriptTokensAll.has(t));
      if (unseenEnts.length > 0) ocrNovelBoost += Math.min(0.65, 0.22 * unseenEnts.length);
      else if (unseenToks.length >= 2) ocrNovelBoost += 0.22;
    }

    // Domain cues & numerical richness
    let cueHits = 0;
    for (const rx of domainPatterns) {
      if (rx.test(c.text)) cueHits += 1;
    }
    const domainBoost = Math.min(0.45, cueHits * 0.2);
    const entityBoost = Math.min(0.4, c.entitySet.size * 0.1);

    // Length sweet spot (10..42 tokens favored)
    const tokLen = c.toks.length;
    const lengthPenalty = tokLen < 5 ? -0.25 : (tokLen > 55 ? -0.15 : 0);

    c.baseScore =
      0.32 * Math.min(2, c.tfidfNorm / 4) +
      0.95 * centrality +
      crossModalBoost +
      ocrNovelBoost +
      domainBoost +
      entityBoost +
      lengthPenalty;

    c.evidenceRefs = [
      {
        id: c.unitId,
        source: c.source,
        start: c.start,
        end: c.end,
        timestamp: c.timestamp,
        quote: c.quote,
      },
      ...crossRefs.slice(0, 1).map(({ other }) => ({
        id: other.id,
        source: other.source,
        start: other.start,
        end: other.end,
        timestamp: other.timestamp,
        quote: other.text,
      })),
    ];
  }

  // 4. Select top target count with Maximal Marginal Relevance (MMR) + temporal bucket spread
  const adaptiveCap = candidates.length >= 8
    ? Math.max(minBullets, Math.min(maxBullets, Math.ceil(candidates.length * 0.55)))
    : Math.min(maxBullets, candidates.length);
  const targetCount = Math.max(
    Math.min(minBullets, candidates.length),
    adaptiveCap,
  );
  const selected = [];
  const selectedIdx = new Set();

  // Ensure each temporal third of the video can contribute at least one high-value point when long
  const spanThird = durationSec > 0 ? durationSec / 3 : 0;
  for (let bucket = 0; bucket < 3 && selected.length < targetCount; bucket += 1) {
    const bStart = bucket * spanThird;
    const bEnd = bucket === 2 ? durationSec + 1 : (bucket + 1) * spanThird;
    let bestIdx = -1;
    let bestScore = -Infinity;
    for (let i = 0; i < candidates.length; i += 1) {
      if (selectedIdx.has(i)) continue;
      const c = candidates[i];
      if (spanThird > 0 && (c.start < bStart || c.start >= bEnd)) continue;
      const maxSim = selected.reduce((m, s) => Math.max(m, jaccardSimilarity(c.tokSet, s.tokSet)), 0);
      if (maxSim >= 0.72) continue;
      const mmr = mmrLambda * c.baseScore - (1 - mmrLambda) * maxSim;
      if (mmr > bestScore) {
        bestScore = mmr;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      selectedIdx.add(bestIdx);
      selected.push(candidates[bestIdx]);
    }
  }

  // If OCR items exist and none selected yet, prioritize top OCR statement
  const hasOcr = candidates.some((c) => c.source === 'ocr');
  if (hasOcr && !selected.some((s) => s.source === 'ocr') && selected.length < targetCount) {
    let bestOcrIdx = -1;
    let bestOcrScore = -Infinity;
    for (let i = 0; i < candidates.length; i += 1) {
      if (selectedIdx.has(i) || candidates[i].source !== 'ocr') continue;
      if (candidates[i].baseScore > bestOcrScore) {
        bestOcrScore = candidates[i].baseScore;
        bestOcrIdx = i;
      }
    }
    if (bestOcrIdx >= 0) {
      selectedIdx.add(bestOcrIdx);
      selected.push(candidates[bestOcrIdx]);
    }
  }

  // Fill remaining slots via global MMR
  while (selected.length < targetCount) {
    let bestIdx = -1;
    let bestMmr = -Infinity;
    for (let i = 0; i < candidates.length; i += 1) {
      if (selectedIdx.has(i)) continue;
      const c = candidates[i];
      const maxSim = selected.reduce((m, s) => Math.max(m, jaccardSimilarity(c.tokSet, s.tokSet)), 0);
      if (maxSim >= 0.75) continue;
      const mmr = mmrLambda * c.baseScore - (1 - mmrLambda) * maxSim;
      if (mmr > bestMmr) {
        bestMmr = mmr;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    selectedIdx.add(bestIdx);
    selected.push(candidates[bestIdx]);
  }

  // Sort bullets chronologically to preserve video timeline flow
  selected.sort((a, b) => a.start - b.start || a.end - b.end);

  const bullets = selected.map((s) => ({
    text: s.text,
    start: s.start,
    end: s.end,
    timestamp: [s.start, s.end],
    source: s.source,
    score: Number(s.baseScore.toFixed(4)),
    evidenceRefs: s.evidenceRefs,
  }));

  // 5. Build compact metadata overview header without duplicating full bullet sentences
  const topAnchor = [...selected].sort((a, b) => b.baseScore - a.baseScore)[0];
  const overview = topAnchor
    ? `${domain.replace('_', ' ')} summary (${bullets.length} timestamped points across ${Math.round(durationSec)}s): lead topic [${topAnchor.start}s-${topAnchor.end}s] ${topAnchor.text.split(/[,.;]/)[0].trim()}.`
    : '';

  // 6. Build coarse chapter buckets anchored to selected timestamps
  const chapters = bullets.map((b, idx) => ({
    index: idx + 1,
    start: b.start,
    end: b.end,
    timestamp: b.timestamp,
    label: b.text.slice(0, 72) + (b.text.length > 72 ? '...' : ''),
    source: b.source,
  }));

  const editedTimeline = Array.isArray(clips) && clips.length > 0
    ? mapTranscriptToEditedTimeline(bullets, clips)
    : null;

  return {
    method: 'extractive-mmr',
    domain,
    durationSec,
    overview,
    bullets,
    chapters,
    editedTimeline,
    elapsedMs: performance.now() - t0,
  };
}
