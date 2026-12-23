import { tokens } from '../transcription/metrics.mjs';
import { codeTokens } from '../ocr/ocr-metrics.mjs';
import {
  contentTokens,
  extractVerifiableEntities,
  evaluateKeyFactCoverage,
} from '../summarization/summary-metrics.mjs';

function jaccardSet(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let hits = 0;
  for (const x of a) if (b.has(x)) hits += 1;
  return hits / (a.size + b.size - hits);
}

/**
 * Evaluate Automatic Notes quality across factual accuracy, grounding, golden fact coverage,
 * distinct structural value beyond AI Summary, topic boundaries, code fidelity, redundancy, and timestamps.
 */
export function evaluateNotesQuality(notesResult, summaryBaseline, sourceUnits, durationSec, spec = {}) {
  const topics = Array.isArray(notesResult?.topics) ? notesResult.topics : [];
  const allItems = [];
  for (const topic of topics) {
    for (const kind of ['definitions', 'keyPoints', 'examples', 'codeSnippets']) {
      for (const item of topic[kind] ?? []) {
        allItems.push({ kind, topicIndex: topic.index, ...item });
      }
    }
  }

  const fullSourceText = sourceUnits.map((u) => u.text).join(' ');
  const sourceEntitySet = new Set(extractVerifiableEntities(fullSourceText));
  const sourceTokenSet = new Set(contentTokens(fullSourceText));
  const maxAllowedTime = (Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0) + 0.5;

  let hallucinatedItems = 0;
  let totalOutTokens = 0;
  let supportedOutTokens = 0;
  let validTimestamps = 0;
  let withEvidence = 0;
  let supportedCitations = 0;

  const stripBracketMeta = (txt) => String(txt ?? '')
    .replace(/\[[^\]]*\d+(?:\.\d+)?s[^\]]*\]/g, ' ')
    .replace(/\b\d+(?:\.\d+)?s\b/g, ' ');

  // Verify topic headings as well so fabricated titles cannot slip past auditing
  for (const topic of topics) {
    const hClean = stripBracketMeta(topic.heading).replace(/^Code:\s*/i, '');
    const hEnts = extractVerifiableEntities(hClean);
    const ungroundedHeadEnts = hEnts.filter((e) => !sourceEntitySet.has(e));
    if (ungroundedHeadEnts.length > 0) {
      hallucinatedItems += 1;
    }
  }

  for (const item of allItems) {
    const text = stripBracketMeta(item.text ?? item.code ?? '');
    const ents = extractVerifiableEntities(text);
    const ungroundedEnts = ents.filter((e) => !sourceEntitySet.has(e));
    if (ungroundedEnts.length > 0) {
      hallucinatedItems += 1;
    }

    const cToks = contentTokens(text);
    const supported = cToks.filter((t) => sourceTokenSet.has(t)).length;
    totalOutTokens += cToks.length;
    supportedOutTokens += supported;

    const ts = item.timestamp ?? [item.start, item.end];
    const [s, e] = ts;
    if (Number.isFinite(s) && Number.isFinite(e) && s >= 0 && e >= s && (maxAllowedTime <= 0.5 || e <= maxAllowedTime)) {
      validTimestamps += 1;
    }

    const refs = Array.isArray(item.evidenceRefs) ? item.evidenceRefs : [];
    const okRef = refs.length > 0 && refs.every((r) => typeof r.quote === 'string' && r.quote.length > 0 && Number.isFinite(r.start) && Number.isFinite(r.end));
    if (okRef) {
      withEvidence += 1;
      const citedText = refs.map((r) => r.quote).join(' ');
      const citedToks = new Set(contentTokens(citedText));
      const citedEnts = new Set(extractVerifiableEntities(citedText));
      const tokCov = cToks.length > 0 ? cToks.filter((t) => citedToks.has(t)).length / cToks.length : 1;
      const missingEnts = ents.filter((en) => !citedEnts.has(en));
      if (tokCov >= 0.7 && missingEnts.length === 0) {
        supportedCitations += 1;
      }
    }
  }

  // Pairwise redundancy check across textual items
  const nonCodeSets = allItems
    .filter((x) => x.kind !== 'codeSnippets')
    .map((x) => new Set(contentTokens(x.text)));
  let redundantPairs = 0;
  let maxPairSim = 0;
  for (let i = 0; i < nonCodeSets.length; i += 1) {
    for (let j = i + 1; j < nonCodeSets.length; j += 1) {
      const sim = jaccardSet(nonCodeSets[i], nonCodeSets[j]);
      if (sim > maxPairSim) maxPairSim = sim;
      if (sim >= 0.70) redundantPairs += 1;
    }
  }

  // Code fidelity check against expected code tokens
  const expectedCodeRefs = Array.isArray(spec.expectedCodeSnippets) ? spec.expectedCodeSnippets : [];
  const emittedCodeText = allItems
    .filter((x) => x.kind === 'codeSnippets')
    .map((x) => x.code ?? x.text)
    .join('\n');
  const emittedCodeToks = codeTokens(emittedCodeText);
  let codeTokenPreservation = null;
  if (expectedCodeRefs.length > 0) {
    const expToks = expectedCodeRefs.flatMap((c) => codeTokens(c));
    const bag = new Map();
    for (const t of emittedCodeToks) bag.set(t, (bag.get(t) ?? 0) + 1);
    let matched = 0;
    for (const t of expToks) {
      const cur = bag.get(t) ?? 0;
      if (cur > 0) {
        matched += 1;
        bag.set(t, cur - 1);
      }
    }
    codeTokenPreservation = expToks.length > 0 ? matched / expToks.length : 1;
  }

  // Topic boundary recall against expected topic transitions
  const expectedStarts = Array.isArray(spec.expectedTopicStarts) ? spec.expectedTopicStarts : [];
  let topicBoundaryRecall = null;
  if (expectedStarts.length > 0) {
    const hits = expectedStarts.filter((exp) =>
      topics.some((t) => Math.abs((t.start ?? 0) - exp) <= 25),
    ).length;
    topicBoundaryRecall = hits / expectedStarts.length;
  }

  // Fact coverage & distinct structural value beyond flat extractive summary
  const combinedNotesText = [
    ...topics.map((t) => t.heading),
    ...allItems.map((i) => i.code ?? i.text),
  ].join(' ');
  const goldenFacts = Array.isArray(spec.goldenFacts) ? spec.goldenFacts : [];
  const notesFacts = evaluateKeyFactCoverage(combinedNotesText, goldenFacts);

  let summaryFacts = null;
  if (summaryBaseline) {
    const summaryText = [
      summaryBaseline.overview ?? '',
      ...(summaryBaseline.bullets ?? []).map((b) => b.text ?? ''),
    ].join(' ');
    summaryFacts = evaluateKeyFactCoverage(summaryText, goldenFacts);
  }

  const defCount = allItems.filter((x) => x.kind === 'definitions').length;
  const kpCount = allItems.filter((x) => x.kind === 'keyPoints').length;
  const exCount = allItems.filter((x) => x.kind === 'examples').length;
  const codeCount = allItems.filter((x) => x.kind === 'codeSnippets').length;
  const populatedCategories = [defCount > 0, kpCount > 0, exCount > 0, codeCount > 0].filter(Boolean).length;
  const totalCheckUnits = allItems.length + topics.length;

  return {
    topicCount: topics.length,
    totalItems: allItems.length,
    categoryCounts: { definitions: defCount, keyPoints: kpCount, examples: exCount, codeSnippets: codeCount },
    populatedCategories,
    wordCount: tokens(combinedNotesText).length,
    entityHallucinationRate: totalCheckUnits > 0 ? hallucinatedItems / totalCheckUnits : 0,
    lexicalGroundingRate: totalOutTokens > 0 ? supportedOutTokens / totalOutTokens : (allItems.length === 0 ? 1 : null),
    timestampValidRate: allItems.length > 0 ? validTimestamps / allItems.length : 1,
    evidenceLinkRate: allItems.length > 0 ? withEvidence / allItems.length : 1,
    citationSupportRate: withEvidence > 0 ? supportedCitations / withEvidence : 1,
    redundancyRate: allItems.length > 0 ? redundantPairs / allItems.length : 0,
    maxPairwiseSimilarity: Number(maxPairSim.toFixed(4)),
    codeTokenPreservation,
    topicBoundaryRecall,
    factCoverage: notesFacts.keyFactCoverage,
    ocrOnlyFactCoverage: notesFacts.ocrOnlyFactCoverage,
    summaryFactCoverage: summaryFacts?.keyFactCoverage ?? null,
    factCoverageGainOverSummary:
      notesFacts.keyFactCoverage !== null && summaryFacts?.keyFactCoverage !== null
        ? Number((notesFacts.keyFactCoverage - summaryFacts.keyFactCoverage).toFixed(4))
        : null,
    distinctStructuredGain: {
      topicsDelta: topics.length - 1,
      typedCategories: populatedCategories,
      definitionsPlusExamplesPlusCode: defCount + exCount + codeCount,
      factsAddedBeyondSummary: summaryFacts
        ? notesFacts.details.filter((f, idx) => f.matched && !summaryFacts.details[idx]?.matched).map((f) => f.id)
        : [],
    },
  };
}
