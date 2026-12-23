import { contentTokens, extractVerifiableEntities } from './summary-metrics.mjs';
import { ingestMultimodalTimeline } from './extractive-summarizer.mjs';

/**
 * Parse raw generative model text (bullet list or prose sentences) and attempt to
 * ground every claim back to exact timestamped source units while stripping/flagging hallucinations.
 */
export function groundGenerativeSummary(rawText, timelineInput, options = {}) {
  const {
    dropUngroundedEntities = true,
    minLexicalOverlap = 0.25,
    domain = 'auto',
  } = options;

  const { units, durationSec } = Array.isArray(timelineInput)
    ? ingestMultimodalTimeline({ transcriptChunks: timelineInput })
    : ingestMultimodalTimeline(timelineInput);

  const sourceTextAll = units.map((u) => u.text).join(' ');
  const sourceEntitySet = new Set(extractVerifiableEntities(sourceTextAll));
  const unitPrepared = units.map((u) => ({
    unit: u,
    tokSet: new Set(contentTokens(u.text)),
    entitySet: new Set(extractVerifiableEntities(u.text)),
  }));

  // Extract individual claim lines / sentences from generative output
  const rawLines = String(rawText ?? '')
    .replace(/\r\n?/g, '\n')
    .split(/\n+|(?<=[.!?])\s+(?=[A-Z0-9\-\*•])/g)
    .map((line) => line.replace(/^[\s\-\*\d\.)•]+/, '').trim())
    .map((line) => line.replace(/^\[?\d+(?:\.\d+)?s(?:\s*[-–]\s*\d+(?:\.\d+)?s)?\]?:?\s*/i, '').trim())
    .filter((line) => contentTokens(line).length >= 3);

  const bullets = [];
  const rejectedClaims = [];

  for (const claim of rawLines) {
    const claimToks = contentTokens(claim);
    const claimEntities = extractVerifiableEntities(claim);

    // Check global entity grounding first
    const ungroundedEntities = claimEntities.filter((e) => !sourceEntitySet.has(e));
    if (dropUngroundedEntities && ungroundedEntities.length > 0) {
      rejectedClaims.push({ claim, reason: 'ungrounded_entities', ungroundedEntities });
      continue;
    }

    // Find best supporting source unit(s)
    let bestMatch = null;
    let bestScore = 0;
    for (const entry of unitPrepared) {
      const hitCount = claimToks.filter((t) => entry.tokSet.has(t)).length;
      const overlap = claimToks.length > 0 ? hitCount / claimToks.length : 0;
      const entHits = claimEntities.filter((e) => entry.entitySet.has(e)).length;
      const score = overlap + entHits * 0.25;
      if (score > bestScore) {
        bestScore = score;
        bestMatch = { entry, overlap, entHits };
      }
    }

    if (!bestMatch || bestMatch.overlap < minLexicalOverlap) {
      rejectedClaims.push({
        claim,
        reason: 'insufficient_source_overlap',
        bestOverlap: bestMatch ? bestMatch.overlap : 0,
      });
      continue;
    }

    const u = bestMatch.entry.unit;
    bullets.push({
      text: claim,
      start: u.start,
      end: u.end,
      timestamp: u.timestamp,
      source: u.source,
      evidenceRefs: [
        {
          id: u.id,
          source: u.source,
          start: u.start,
          end: u.end,
          timestamp: u.timestamp,
          quote: u.text,
        },
      ],
    });
  }

  bullets.sort((a, b) => a.start - b.start);

  return {
    method: 'hybrid-grounded',
    domain,
    durationSec,
    overview: bullets.slice(0, 2).map((b) => b.text).join(' '),
    bullets,
    rejectedClaims,
  };
}
