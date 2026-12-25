export function tokens(value) {
  return value.toLocaleLowerCase().normalize('NFC')
    .replace(/[\u200B-\u200D\uFEFF]/gu, '')
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
    .trim().split(/\s+/u).filter(Boolean);
}

export function wer(reference, hypothesis) {
  const a = tokens(reference), b = tokens(hypothesis);
  const d = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) d[i][0] = i;
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] !== b[j - 1]));
  return { referenceWords: a.length, wordErrorRate: a.length ? d[a.length][b.length] / a.length : null };
}
