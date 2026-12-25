import { tokens, wer } from '../transcription/metrics.mjs';

export { tokens, wer };

export function normalizeOcrText(value) {
  return String(value ?? '')
    .normalize('NFC')
    .replace(/[\u200B-\u200D\uFEFF]/gu, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function levenshteinDistance(seqA, seqB) {
  const m = seqA.length;
  const n = seqB.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Uint32Array(n + 1);
  let curr = new Uint32Array(n + 1);
  for (let j = 0; j <= n; j += 1) {
    prev[j] = j;
  }

  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    const aVal = seqA[i - 1];
    for (let j = 1; j <= n; j += 1) {
      const cost = aVal === seqB[j - 1] ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[n];
}

export function cer(reference, hypothesis, options = {}) {
  const { caseInsensitive = false } = options;
  let refNorm = normalizeOcrText(reference);
  let hypNorm = normalizeOcrText(hypothesis);
  if (caseInsensitive) {
    refNorm = refNorm.toLocaleLowerCase();
    hypNorm = hypNorm.toLocaleLowerCase();
  }
  const refChars = Array.from(refNorm);
  const hypChars = Array.from(hypNorm);
  const editDistance = levenshteinDistance(refChars, hypChars);
  return {
    referenceChars: refChars.length,
    hypothesisChars: hypChars.length,
    editDistance,
    charErrorRate: refChars.length > 0 ? editDistance / refChars.length : null,
  };
}

export function codeTokens(value) {
  const norm = normalizeOcrText(value);
  if (!norm) return [];
  return norm.match(/[\p{L}\p{N}_$]+|[^\s\p{L}\p{N}_$]/gu) ?? [];
}

export function codeWer(reference, hypothesis) {
  const refToks = codeTokens(reference);
  const hypToks = codeTokens(hypothesis);
  const editDistance = levenshteinDistance(refToks, hypToks);
  return {
    referenceWords: refToks.length,
    hypothesisWords: hypToks.length,
    editDistance,
    wordErrorRate: refToks.length > 0 ? editDistance / refToks.length : null,
  };
}

export function evaluateOcrAccuracy(reference, hypothesis) {
  return {
    cer: cer(reference, hypothesis),
    wer: wer(reference, hypothesis),
    codeWer: codeWer(reference, hypothesis),
  };
}
