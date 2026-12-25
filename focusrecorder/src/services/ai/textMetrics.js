const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "because", "been", "before", "between",
  "both", "but", "by", "can", "could", "did", "do", "does", "during", "each", "for",
  "from", "had", "has", "have", "he", "her", "here", "his", "how", "i", "if", "in",
  "into", "is", "it", "its", "just", "may", "more", "most", "no", "not", "now", "of",
  "on", "only", "or", "other", "our", "out", "over", "said", "she", "should", "so",
  "some", "such", "than", "that", "the", "their", "them", "then", "there", "these",
  "they", "this", "those", "through", "to", "too", "under", "up", "use", "used",
  "using", "very", "was", "we", "were", "what", "when", "where", "which", "while",
  "who", "will", "with", "would", "you", "your",
]);

export function tokens(value) {
  return String(value ?? "")
    .toLocaleLowerCase()
    .normalize("NFC")
    .replace(/[\u200B-\u200D\uFEFF]/gu, "")
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
    .trim()
    .split(/\s+/u)
    .filter(Boolean);
}

export function normalizeOcrText(value) {
  return String(value ?? "")
    .normalize("NFC")
    .replace(/[\u200B-\u200D\uFEFF]/gu, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\s+/gu, " ")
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

export function contentTokens(value) {
  return tokens(value).filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

export function extractVerifiableEntities(text) {
  const src = String(text ?? "").normalize("NFC");
  if (!src.trim()) return [];

  const found = new Set();
  for (const m of src.matchAll(/\b\d+(?:\.\d+)?%?\b/g)) {
    found.add(m[0]);
  }
  for (const m of src.matchAll(/\b[A-Z]{2,}-\d+\b/g)) {
    found.add(m[0].toLowerCase());
  }
  for (const m of src.matchAll(/\b(?:[a-z]+[A-Z][A-Za-z0-9]*|[A-Za-z]+_[A-Za-z0-9_]+)\b/g)) {
    found.add(m[0].toLowerCase());
  }
  for (const m of src.matchAll(/\b[A-Z]{2,}\b/g)) {
    found.add(m[0].toLowerCase());
  }
  return [...found];
}
