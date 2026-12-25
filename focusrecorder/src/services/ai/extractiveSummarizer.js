import { tokens } from './textMetrics.js';
import {
  normalizeActiveSegments,
  mapTranscriptToEditedTimeline,
} from './timelineMapper.js';
import { contentTokens, extractVerifiableEntities } from './textMetrics.js';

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

export const GREETING_FILLER_RE = /^(?:good (?:morning|afternoon|evening)|hey (?:everyone|developers|team)|welcome (?:back|to)|thanks for (?:joining|hopping)|can everyone see|let me (?:check if|switch over|zoom)|hope everyone|sounds good|drop a comment|questions welcome|thank you and see you)\b/i;

const UI_CHROME_RE = /^(?:File\s+Edit\s+(?:Selection|View|Go|Run)\b.*|EXPLORER|OUTLINE|TIMELINE|PROBLEMS|OUTPUT|DEBUG\s+CONSOLE|TERMINAL|Ln\s+\d+,\s*Col\s+\d+.*)$/i;

const STRONG_CODE_LINE_RE = /^(?:\}?\s*(?:catch\s*\(|else\s*(?:if\s*\(|\{)|finally\s*\{)|(?:export\s+(?:default\s+)?(?:async\s+)?)?(?:function|class|interface|type|enum)\s+[A-Za-z_$]|(?:export\s+)?(?:const|let|var)\s+(?:[A-Za-z_$][\w$]*|\{[^}]+\}|\[[^\]]+\])\s*=|import\s+(?:\{[^}]+\}|[*\w$]+)\s+from\b|from\s+[\w.]+\s+import\b|def\s+[A-Za-z_]\w*\s*\([^)]*\)\s*(?:->\s*[^:]+)?\s*:|for\s+[A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*\s+in\s+.+:|while\s+.+:|elif\s+.+:|except(?:\s+[^:]+)?\s*:|with\s+.+\s+as\s+[A-Za-z_]\w*\s*:|try\s*[:{]|(?:if|else\s+if|for|while|switch)\s*\(.+\)\s*(?:\{|await\b|return\b|throw\b|[A-Za-z_$][\w$.]*\s*(?:=|;|\())|return(?:\s+[^;]+;|\s*\{|\s*\[|\s+(?:null|true|false|undefined)\b|\s*$)|SELECT\s+.+\s+FROM\s+\w+)/;

const CLI_CMD_RE = /^(?:\$\s+)?(?:node|npm|npx|pnpm|yarn|git|ffmpeg|python3?|pytest|curl|docker)\s+(?:run|install|ci|test|build|exec|add|commit|push|pull|checkout|status|[\w./-]+\.(?:mjs|js|ts|py|sh)|--?[a-z])/i;

const BRACE_DELIM_RE = /^[{}()[\];]+$/;

const ASSIGN_OR_CALL_RE = /^(?:await\s+)?[A-Za-z_$][\w$.]*\(.*\)\s*;?$|^[A-Za-z_$][\w$.]*\s*(?:[+\-*/]?=)\s*[^=].*;\s*$/;

export function cleanDisplayText(raw) {
  return String(raw ?? '')
    .normalize('NFC')
    .replace(/^[¢«»•·▪◦●○]+\s*/gm, '')
    .replace(/(^|\s)[*+]\s+(?=[A-Z0-9"'(])/g, '$1')
    .replace(/[«¢•»]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isCodeLine(line) {
  const s = String(line ?? '').trim();
  if (!s) return false;
  if (STRONG_CODE_LINE_RE.test(s) || CLI_CMD_RE.test(s)) {
    return true;
  }
  if (ASSIGN_OR_CALL_RE.test(s) && s.length <= 140) {
    return true;
  }
  if (/\w+\.\w+\([^)]*\)\s*[{;]/.test(s)) {
    return true;
  }
  return false;
}

export function looksLikeCodeBlock(text) {
  const raw = String(text ?? '').trim();
  if (!raw || BRACE_DELIM_RE.test(raw) || !/[A-Za-z0-9]/.test(raw)) return false;
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return false;
  if (lines.length === 1) {
    const line = lines[0];
    if (isCodeLine(line)) return true;
    const stripped = line
      .replace(/\(\d+\)/g, '')
      .replace(/\b(?:e\.g\.|i\.e\.)\b/gi, '')
      .replace(/[<>]=?\s*\d+(?:\.\d+)?%/g, '');
    return (stripped.match(/[{}();=>[\]]/g) ?? []).length >= 5 && !/\b(?:note that|step|target|ensure|when|while)\b/i.test(stripped);
  }
  const codeLines = lines.filter((l) => isCodeLine(l)).length;
  return codeLines >= Math.max(2, Math.ceil(lines.length * 0.55));
}

export function splitOcrFrameIntoTypedSegments(rawText) {
  const lines = String(rawText ?? '')
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((l) => l.trim() && !UI_CHROME_RE.test(l.trim()));

  const out = [];
  let codeBuf = [];
  let proseBuf = '';

  const flushCode = () => {
    if (codeBuf.length === 0) return;
    // Preserve original multi-line code indentation cleanly while computing trimmed cleanText
    out.push({ text: codeBuf.join('\n'), cleanText: codeBuf.map((l) => l.trim()).join(' '), isCode: true });
    codeBuf = [];
  };

  const flushProse = () => {
    if (!proseBuf) return;
    out.push({ text: proseBuf, cleanText: proseBuf, isCode: false });
    proseBuf = '';
  };

  for (const origLine of lines) {
    const rawLine = origLine.trim();
    if (isCodeLine(rawLine) || (codeBuf.length > 0 && BRACE_DELIM_RE.test(rawLine))) {
      flushProse();
      codeBuf.push(origLine.replace(/\s+$/, ''));
      continue;
    }
    if (BRACE_DELIM_RE.test(rawLine)) {
      continue;
    }

    flushCode();
    const cleanedLine = cleanDisplayText(rawLine);
    if (!cleanedLine) continue;

    // Join wrapped OCR prose lines if previous line did not end cleanly and had no bullet prefix
    const startsWithBullet = /^[¢«»•·▪◦●○*+-]/.test(rawLine);
    const prevEndedCleanly = /[.!?:]$/.test(proseBuf);
    const looksLikeHeading = tokens(cleanedLine).length <= 8 && !/[.!?]$/.test(cleanedLine) && /^[A-Z]/.test(cleanedLine);

    if (proseBuf && !startsWithBullet && !prevEndedCleanly && !looksLikeHeading && /^[a-z0-9(]/.test(cleanedLine)) {
      proseBuf = `${proseBuf} ${cleanedLine}`.trim();
    } else {
      flushProse();
      proseBuf = cleanedLine;
    }
  }

  flushCode();
  flushProse();
  return out;
}

function splitIntoStatements(unit) {
  if (unit.source === 'ocr') {
    const segs = splitOcrFrameIntoTypedSegments(unit.rawText ?? unit.text);
    return segs.map((s) => ({ text: s.cleanText, rawCode: s.isCode ? s.text : null, isCode: s.isCode }));
  }

  const cleaned = cleanDisplayText(unit.text);
  if (!cleaned) return [];

  // Split at sentence boundaries while keeping decimals (1.08), acronyms, and abbreviations intact
  const parts = cleaned
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/g)
    .map((s) => s.trim())
    .filter((s) => s.length >= 16);

  if (parts.length === 0) {
    return [{ text: cleaned, rawCode: null, isCode: false }];
  }

  // Merge overly tiny trailing fragment into previous statement
  const merged = [];
  for (const p of parts) {
    if (merged.length > 0 && tokens(p).length < 4) {
      merged[merged.length - 1] = `${merged[merged.length - 1]} ${p}`;
    } else {
      merged.push(p);
    }
  }
  return merged.map((text) => ({ text, rawCode: null, isCode: looksLikeCodeBlock(text) }));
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
  const rawCandidates = [];
  for (const unit of units) {
    const stmts = splitIntoStatements(unit);
    for (const stmtObj of stmts) {
      const stmt = stmtObj.text;
      if (GREETING_FILLER_RE.test(stmt) && extractVerifiableEntities(stmt).length === 0) continue;
      const cToks = contentTokens(stmt);
      if (cToks.length < 3) continue;
      const entities = extractVerifiableEntities(stmt);
      rawCandidates.push({
        text: stmt,
        isCode: Boolean(stmtObj.isCode),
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

  // Prefer natural prose statements over raw code blocks when prose exists (fall back to code on pure-code clips)
  const proseCandidates = rawCandidates.filter((c) => !c.isCode);
  const candidates = proseCandidates.length > 0 ? proseCandidates : rawCandidates;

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

  // 3. Score each candidate: salience + cross-modal support + moderated OCR novelty + domain cues + length fit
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

    // Moderate OCR visual entity boost so OCR bullets complement speech without drowning it out
    let ocrNovelBoost = 0;
    if (c.source === 'ocr') {
      const unseenEnts = [...c.entitySet].filter((e) => !transcriptEntitiesAll.has(e));
      const unseenToks = [...c.tokSet].filter((t) => !transcriptTokensAll.has(t));
      if (unseenEnts.length > 0) ocrNovelBoost += Math.min(0.26, 0.10 * unseenEnts.length);
      else if (unseenToks.length >= 2) ocrNovelBoost += 0.10;
    }

    // Domain cues & numerical richness
    let cueHits = 0;
    for (const rx of domainPatterns) {
      if (rx.test(c.text)) cueHits += 1;
    }
    const domainBoost = Math.min(0.45, cueHits * 0.2);
    const entityBoost = Math.min(0.35, c.entitySet.size * 0.08);

    // Favor complete informative prose sentences over short titles, diagram arrows, or symbol noise
    const tokLen = c.toks.length;
    const isShortTitleOnly = c.source === 'ocr' && tokLen <= 5 && !/[.!?]$/.test(c.text);
    const isDiagramOrNoisy = /-->|\b[A-Z]\s+[A-Z]\[[^\]]+\]|<\/>\s*(?:Python|JavaScript|Bash)\b|\|\s*,\s*\w+|\([0-9](?!\))|\b[a-z][A-Z]{2,}\b|©\s*\(|\s\.[a-z]\b|~~/.test(c.text);
    const lengthPenalty = (isShortTitleOnly ? -0.35 : (tokLen < 5 ? -0.25 : (tokLen > 55 ? -0.15 : 0)))
      + (isDiagramOrNoisy ? -0.9 : 0);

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

  // 4. Select top target count with Maximal Marginal Relevance (MMR) + modality balance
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
      if (maxSim >= 0.62) continue;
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

  // Ensure both spoken transcript and visual OCR have grounded representation when present
  for (const modSource of ['transcript', 'ocr']) {
    const hasMod = candidates.some((c) => c.source === modSource);
    const modCount = selected.filter((s) => s.source === modSource).length;
    if (hasMod && modCount === 0 && selected.length < targetCount) {
      let bestModIdx = -1;
      let bestModScore = -Infinity;
      for (let i = 0; i < candidates.length; i += 1) {
        if (selectedIdx.has(i) || candidates[i].source !== modSource) continue;
        if (candidates[i].baseScore > bestModScore) {
          bestModScore = candidates[i].baseScore;
          bestModIdx = i;
        }
      }
      if (bestModIdx >= 0) {
        selectedIdx.add(bestModIdx);
        selected.push(candidates[bestModIdx]);
      }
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
      if (maxSim >= 0.62) continue;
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

  // 5. Build clean readable extractive overview from top grounded prose statements (never table dumps or code fragments)
    const isOverviewProse = (text) => {
    const t = String(text ?? '');
    if ((t.match(/\b\d{2}:\d{2}\b/g) ?? []).length >= 2) return false;
    if (/^(?:Time\s+Information|Feature\s+Human\s+ability|Timestamp\s+Transcript)\b/i.test(t)) return false;
    if (/-->|\b[A-Z]\s+[A-Z]\[[^\]]+\]|<\/>|\|[,\s]|\([0-9](?!\))|\b[a-z][A-Z]{2,}\b|©\s*\(|\s\.[a-z]\b/.test(t)) return false;
    return true;
  };
  const rankedAnchors = [...selected].sort((a, b) => b.baseScore - a.baseScore);
  const proseAnchors = rankedAnchors.filter((a) => !a.isCode && isOverviewProse(a.text));
  const fallbackProse = rankedAnchors.filter((a) => !a.isCode);
  const leadAnchors = (proseAnchors.length > 0 ? proseAnchors : (fallbackProse.length > 0 ? fallbackProse : rankedAnchors)).slice(0, 2);
  const overviewParts = leadAnchors.map((a) => {
    const clean = a.text.replace(/\s+/g, ' ').trim();
    return /[.!?]$/.test(clean) ? clean : `${clean}.`;
  });
  const overview = overviewParts.join(' ');

  // 6. Build coarse chapter buckets trimmed cleanly at word boundaries
  const chapters = bullets.map((b, idx) => {
    let label = b.text;
    if (label.length > 72) {
      const cut = label.slice(0, 72);
      const lastSpace = cut.lastIndexOf(' ');
      label = `${lastSpace > 36 ? cut.slice(0, lastSpace) : cut}...`;
    }
    return {
      index: idx + 1,
      start: b.start,
      end: b.end,
      timestamp: b.timestamp,
      label,
      source: b.source,
    };
  });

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
