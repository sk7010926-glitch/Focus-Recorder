import { tokens } from '../transcription/metrics.mjs';

export { tokens };

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'because', 'been', 'before', 'between',
  'both', 'but', 'by', 'can', 'could', 'did', 'do', 'does', 'during', 'each', 'for',
  'from', 'had', 'has', 'have', 'he', 'her', 'here', 'his', 'how', 'i', 'if', 'in',
  'into', 'is', 'it', 'its', 'just', 'may', 'more', 'most', 'no', 'not', 'now', 'of',
  'on', 'only', 'or', 'other', 'our', 'out', 'over', 'said', 'she', 'should', 'so',
  'some', 'such', 'than', 'that', 'the', 'their', 'them', 'then', 'there', 'these',
  'they', 'this', 'those', 'through', 'to', 'too', 'under', 'up', 'use', 'used',
  'using', 'very', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'while',
  'who', 'will', 'with', 'would', 'you', 'your',
]);

export function contentTokens(value) {
  return tokens(value).filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

/**
 * Extract specific verifiable entities from text: numbers/percentages/units,
 * ticket IDs, camelCase/snake_case code identifiers, uppercase acronyms, and mid-sentence proper nouns.
 */
export function extractVerifiableEntities(text) {
  const src = String(text ?? '').normalize('NFC');
  if (!src.trim()) return [];

  const found = new Set();

  // Numbers, decimals, percentages, ranges
  for (const m of src.matchAll(/\b\d+(?:\.\d+)?%?\b/g)) {
    found.add(m[0]);
  }
  // Hyphenated IDs or compound codes (e.g., FR-214, COOP/COEP, q4, p99)
  for (const m of src.matchAll(/\b[A-Z]{2,}-\d+\b/g)) {
    found.add(m[0].toLowerCase());
  }
  // camelCase or PascalCase or snake_case identifiers
  for (const m of src.matchAll(/\b(?:[a-z]+[A-Z][A-Za-z0-9]*|[A-Za-z]+_[A-Za-z0-9_]+)\b/g)) {
    found.add(m[0].toLowerCase());
  }
  // Uppercase acronyms >= 2 chars (WASM, OCR, WER, CER, RTF, UTC, GPU)
  for (const m of src.matchAll(/\b[A-Z]{2,}\b/g)) {
    found.add(m[0].toLowerCase());
  }

  return [...found];
}

function normalizeForPattern(text) {
  return String(text ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function evaluateKeyFactCoverage(summaryText, goldenFacts = []) {
  const norm = normalizeForPattern(summaryText);
  const tokSet = new Set(tokens(summaryText));

  const results = goldenFacts.map((fact) => {
    const patterns = Array.isArray(fact.patterns) ? fact.patterns : [];
    const matched = patterns.every((group) => {
      // Each entry in patterns can be string/RegExp or array of acceptable alternatives
      const alts = Array.isArray(group) ? group : [group];
      return alts.some((alt) => {
        if (alt instanceof RegExp) return alt.test(norm);
        const needle = normalizeForPattern(alt);
        return norm.includes(needle) || tokSet.has(needle);
      });
    });
    return {
      id: fact.id,
      label: fact.label,
      modality: fact.modality ?? 'both',
      matched,
    };
  });

  const total = results.length;
  const matchedCount = results.filter((r) => r.matched).length;
  const ocrFacts = results.filter((r) => r.modality === 'ocr');
  const ocrMatched = ocrFacts.filter((r) => r.matched).length;
  const transcriptFacts = results.filter((r) => r.modality === 'transcript');
  const transcriptMatched = transcriptFacts.filter((r) => r.matched).length;

  return {
    totalFacts: total,
    matchedFacts: matchedCount,
    keyFactCoverage: total > 0 ? matchedCount / total : null,
    ocrOnlyFacts: ocrFacts.length,
    ocrOnlyFactCoverage: ocrFacts.length > 0 ? ocrMatched / ocrFacts.length : null,
    transcriptFacts: transcriptFacts.length,
    transcriptFactCoverage: transcriptFacts.length > 0 ? transcriptMatched / transcriptFacts.length : null,
    details: results,
  };
}

/**
 * Audit factual grounding, entity preservation, citation validity, timestamp soundness,
 * and key-fact coverage for any summarizer output against normalized multimodal sources.
 */
export function evaluateSummaryGrounding(summaryResult, sourceUnits, durationSec, goldenFacts = []) {
  const bullets = Array.isArray(summaryResult?.bullets) ? summaryResult.bullets : [];
  const fullSourceText = sourceUnits.map((u) => u.text).join(' ');
  const sourceEntitySet = new Set(extractVerifiableEntities(fullSourceText));
  const sourceTokenSet = new Set(contentTokens(fullSourceText));

  // Ignore pure timestamps like 12s when auditing entity hallucinations
  const stripCitationTimePrefix = (text) => String(text ?? '')
    .replace(/\[[^\]]*\d+(?:\.\d+)?s[^\]]*\]/g, ' ')
    .replace(/\b\d+(?:\.\d+)?s\b/g, ' ');

  const bulletAudits = [];
  let entityHallucinatedBullets = 0;
  let validTimestampCount = 0;
  let withEvidenceCount = 0;
  let supportedCitationCount = 0;
  let totalOutputTokens = 0;
  let supportedOutputTokens = 0;

  const maxBound = (Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0) + 0.5;
  let prevStart = -1;
  let monotonicTimestamps = true;

  for (let i = 0; i < bullets.length; i += 1) {
    const b = bullets[i];
    const cleanBulletText = stripCitationTimePrefix(b.text);
    const entities = extractVerifiableEntities(cleanBulletText);
    const ungroundedEntities = entities.filter((e) => !sourceEntitySet.has(e));
    if (ungroundedEntities.length > 0) {
      entityHallucinatedBullets += 1;
    }

    const cTokens = contentTokens(cleanBulletText);
    const bulletUnsupported = cTokens.filter((t) => !sourceTokenSet.has(t));
    totalOutputTokens += cTokens.length;
    supportedOutputTokens += cTokens.length - bulletUnsupported.length;

    const ts = b.timestamp ?? [b.start, b.end];
    const [s, e] = ts;
    const isFiniteSpan = Number.isFinite(s) && Number.isFinite(e) && s >= 0 && e >= s && (maxBound <= 0.5 || e <= maxBound);
    if (isFiniteSpan) {
      validTimestampCount += 1;
      if (s < prevStart - 1e-6) monotonicTimestamps = false;
      prevStart = s;
    } else {
      monotonicTimestamps = false;
    }

    const refs = Array.isArray(b.evidenceRefs) ? b.evidenceRefs : [];
    const hasEvidence = refs.length > 0 && refs.every((r) => typeof r.quote === 'string' && r.quote.length > 0 && Number.isFinite(r.start) && Number.isFinite(r.end));
    if (hasEvidence) {
      withEvidenceCount += 1;
      const citedText = refs.map((r) => r.quote).join(' ');
      const citedTokens = new Set(contentTokens(citedText));
      const citedEntities = new Set(extractVerifiableEntities(citedText));
      const tokSupport = cTokens.length > 0
        ? cTokens.filter((t) => citedTokens.has(t)).length / cTokens.length
        : 1;
      const entMissing = entities.filter((en) => !citedEntities.has(en));
      if (tokSupport >= 0.7 && entMissing.length === 0) {
        supportedCitationCount += 1;
      }
    }

    bulletAudits.push({
      index: i,
      ungroundedEntities,
      unsupportedTokens: bulletUnsupported,
      isFiniteSpan,
      hasEvidence,
    });
  }

  const combinedSummaryText = [
    summaryResult?.overview ?? '',
    ...bullets.map((b) => b.text ?? ''),
  ].filter(Boolean).join(' ');

  // Also check overview text for fabricated entities if present
  const overviewEntities = extractVerifiableEntities(stripCitationTimePrefix(summaryResult?.overview ?? ''));
  const overviewUngroundedEntities = overviewEntities.filter((e) => !sourceEntitySet.has(e));
  const overviewTokens = contentTokens(stripCitationTimePrefix(summaryResult?.overview ?? ''));
  const overviewSupportedTokens = overviewTokens.filter((t) => sourceTokenSet.has(t));

  const sourceWordCount = tokens(fullSourceText).length;
  const summaryWordCount = tokens(combinedSummaryText).length;
  const factCoverage = evaluateKeyFactCoverage(combinedSummaryText, goldenFacts);

  const count = bullets.length;
  return {
    bulletCount: count,
    summaryWordCount,
    sourceWordCount,
    compressionRatio: sourceWordCount > 0 ? summaryWordCount / sourceWordCount : null,
    entityHallucinationRate: count > 0 ? entityHallucinatedBullets / count : null,
    overviewUngroundedEntities,
    lexicalGroundingRate: (totalOutputTokens + overviewTokens.length) > 0
      ? (supportedOutputTokens + overviewSupportedTokens.length) / (totalOutputTokens + overviewTokens.length)
      : null,
    timestampCoverageRate: count > 0 ? validTimestampCount / count : 0,
    monotonicTimestamps: count > 0 && monotonicTimestamps && validTimestampCount === count,
    evidenceLinkRate: count > 0 ? withEvidenceCount / count : 0,
    citationSupportRate: withEvidenceCount > 0 ? supportedCitationCount / withEvidenceCount : 0,
    ...factCoverage,
    bulletAudits,
  };
}
