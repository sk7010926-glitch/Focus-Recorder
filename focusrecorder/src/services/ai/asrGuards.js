const NON_SPEECH_MARKER_RE =
  /\[(?:BLANK_AUDIO|SILENCE|MUSIC|APPLAUSE|LAUGHTER|NOISE|INAUDIBLE)\]|\((?:music|silence|applause|laughter|no audio)\)/giu;

const PHANTOM_HALLUCINATION_RE =
  /^(?:thank you(?: very much| so much)?|thank(?:s| you) for (?:watching|listening|joining)|please subscribe|subscribe(?: to .*)?|like and subscribe|see you (?:next time|soon)|bye(?:\s+bye)?|you|hmm+|uh+|um+|mbc|amara\.?org|subtitles by.*|captions by.*)[.!?,…\s]*$/i;

function normalizeMatchWords(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

export function analyzeAudioActivity(
  pcm,
  sampleRate = 16000,
  { frameMs = 100, rmsThreshold = 0.0015, peakThreshold = 0.008 } = {}
) {
  if (!pcm || pcm.length === 0) {
    return {
      isSilent: true,
      durationSeconds: 0,
      rms: 0,
      peak: 0,
      noiseFloorRms: 0,
      activeFrames: 0,
      totalFrames: 0,
      frameActivity: [],
    };
  }
  const frameSamples = Math.max(1, Math.floor((sampleRate * frameMs) / 1000));
  const frameActivity = [];
  const frameRmsValues = [];
  let sumSqAll = 0;
  let globalPeak = 0;
  let activeFrames = 0;

  for (let i = 0; i < pcm.length; i += frameSamples) {
    const end = Math.min(pcm.length, i + frameSamples);
    let sumSq = 0;
    let framePeak = 0;
    for (let j = i; j < end; j++) {
      const v = pcm[j];
      const av = v < 0 ? -v : v;
      sumSq += v * v;
      if (av > framePeak) framePeak = av;
    }
    sumSqAll += sumSq;
    if (framePeak > globalPeak) globalPeak = framePeak;
    const frameRms = Math.sqrt(sumSq / (end - i));
    frameRmsValues.push(frameRms);
    const active = frameRms >= rmsThreshold || framePeak >= peakThreshold;
    if (active) activeFrames++;
    frameActivity.push({
      start: i / sampleRate,
      end: end / sampleRate,
      active,
      rms: frameRms,
      peak: framePeak,
    });
  }

  const sortedRms = [...frameRmsValues].sort((a, b) => a - b);
  const p15 = sortedRms.length > 0 ? sortedRms[Math.floor(sortedRms.length * 0.15)] : 0;
  const rms = Math.sqrt(sumSqAll / pcm.length);
  return {
    isSilent: activeFrames === 0 || (rms < rmsThreshold && globalPeak < peakThreshold),
    durationSeconds: pcm.length / sampleRate,
    rms,
    peak: globalPeak,
    noiseFloorRms: p15,
    activeFrames,
    totalFrames: frameActivity.length,
    frameActivity,
  };
}

export function computeIntervalAudioStats(pcm, sampleRate, startSec, endSec) {
  if (!pcm || pcm.length === 0) return { rms: 0, peak: 0 };
  const sIdx = Math.max(0, Math.floor(startSec * sampleRate));
  const eIdx = Math.min(pcm.length, Math.ceil(endSec * sampleRate));
  if (eIdx <= sIdx) return { rms: 0, peak: 0 };
  let sumSq = 0;
  let peak = 0;
  for (let i = sIdx; i < eIdx; i++) {
    const v = pcm[i];
    const av = v < 0 ? -v : v;
    sumSq += v * v;
    if (av > peak) peak = av;
  }
  return { rms: Math.sqrt(sumSq / (eIdx - sIdx)), peak };
}

/**
 * Partition PCM audio into natural speech islands split at silence pauses so Whisper
 * avoids arbitrary 30s mid-word cuts, overlap stutters, and dead-silence hallucinations.
 */
export function splitPcmIntoSpeechSegments(
  pcm,
  sampleRate = 16000,
  activity = null,
  { minSilenceMs = 2400, padMs = 300, maxSegmentSec = 26 } = {}
) {
  if (!pcm || pcm.length === 0) return [];
  const act = activity ?? analyzeAudioActivity(pcm, sampleRate);
  if (act.isSilent || !act.frameActivity.length) return [];

  const frameSec = act.frameActivity[0].end - act.frameActivity[0].start || 0.1;
  const silenceFramesGap = Math.max(1, Math.round(minSilenceMs / 1000 / frameSec));
  const padSec = padMs / 1000;
  const dynamicGate = Math.max(0.0022, Math.min(0.006, (act.noiseFloorRms || 0) * 2.2));
  const peakGate = Math.max(0.012, dynamicGate * 4);

  const isFrameSpeech = act.frameActivity.map(
    (f) => f.rms >= dynamicGate || f.peak >= peakGate
  );

  // Only split on sustained pauses >= minSilenceMs so natural phrase boundaries stay together in Whisper context
  const islands = [];
  let curStartIdx = -1;
  let lastSpeechIdx = -1;
  for (let i = 0; i < isFrameSpeech.length; i++) {
    if (isFrameSpeech[i]) {
      if (curStartIdx < 0) curStartIdx = i;
      lastSpeechIdx = i;
    } else if (curStartIdx >= 0 && i - lastSpeechIdx >= silenceFramesGap) {
      islands.push({
        startSec: act.frameActivity[curStartIdx].start,
        endSec: act.frameActivity[lastSpeechIdx].end,
      });
      curStartIdx = -1;
      lastSpeechIdx = -1;
    }
  }
  if (curStartIdx >= 0) {
    islands.push({
      startSec: act.frameActivity[curStartIdx].start,
      endSec: act.frameActivity[lastSpeechIdx].end,
    });
  }

  if (islands.length === 0) {
    return [{
      startSec: 0,
      endSec: act.durationSeconds,
      pcm: pcm.slice(),
    }];
  }

  // Pad safely without overlapping adjacent islands; for > maxSegmentSec, split at cleanest sentence pause valley
  const splitSlices = [];
  for (let i = 0; i < islands.length; i++) {
    const prevEnd = i > 0 ? Math.min(act.durationSeconds, islands[i - 1].endSec + padSec) : 0;
    const nextStart = i + 1 < islands.length ? Math.max(0, islands[i + 1].startSec - padSec) : act.durationSeconds;
    const s = Math.max(prevEnd, islands[i].startSec - padSec);
    const e = Math.min(nextStart, islands[i].endSec + padSec);

    let cursor = s;
    while (e - cursor > maxSegmentSec) {
      // Search [14s .. 27s] from cursor for a sustained quiet valley so we never cut mid-word
      const searchStart = cursor + Math.max(12, maxSegmentSec * 0.45);
      const searchEnd = Math.min(e - 2.0, cursor + maxSegmentSec - 1.5);
      let bestSplit = cursor + (maxSegmentSec - 2);
      let bestValleyEnergy = Infinity;
      for (let idx = 1; idx < act.frameActivity.length - 1; idx++) {
        const f = act.frameActivity[idx];
        const mid = (f.start + f.end) * 0.5;
        if (mid >= searchStart && mid <= searchEnd) {
          // 3-frame smoothed energy prefers true sentence pauses (>= 200ms) over single quiet consonant frames
          const smoothed =
            (act.frameActivity[idx - 1].rms + f.rms + act.frameActivity[idx + 1].rms) / 3;
          if (smoothed < bestValleyEnergy) {
            bestValleyEnergy = smoothed;
            bestSplit = mid;
          }
        }
      }
      if (bestSplit - cursor >= 2.0) {
        splitSlices.push({ startSec: cursor, endSec: bestSplit });
        cursor = bestSplit;
      } else {
        break;
      }
    }
    if (e - cursor >= 0.25) {
      splitSlices.push({ startSec: cursor, endSec: e });
    }
  }

  return splitSlices
    .map((sl) => {
      const sSample = Math.max(0, Math.floor(sl.startSec * sampleRate));
      const eSample = Math.min(pcm.length, Math.ceil(sl.endSec * sampleRate));
      if (eSample - sSample < sampleRate * 0.2) return null;
      return {
        startSec: Number((sSample / sampleRate).toFixed(3)),
        endSec: Number((eSample / sampleRate).toFixed(3)),
        pcm: pcm.slice(sSample, eSample),
      };
    })
    .filter(Boolean);
}

export function windowHasSpeech(activity, startSec, endSec) {
  if (!activity?.frameActivity?.length) return true;
  const s = Math.max(0, startSec - 0.15);
  const e = Math.min(activity.durationSeconds, endSec + 0.15);
  const dynamicGate = Math.max(0.0022, Math.min(0.006, (activity.noiseFloorRms || 0) * 2.0));
  for (const f of activity.frameActivity) {
    if (f.end > s && f.start < e && (f.rms >= dynamicGate || f.peak >= 0.012)) return true;
  }
  return false;
}

export function collapseRepetitionHallucination(text, minRepeats = null) {
  let words = (text || "").trim().split(/\s+/).filter(Boolean);
  if (words.length < 3) return { text: (text || "").trim(), collapsed: false };

  let collapsed = false;
  let repeatedPhrase = null;
  let repeatCount = 0;

  for (let pass = 0; pass < 4; pass++) {
    let changedThisPass = false;
    for (let n = 1; n <= 10 && !changedThisPass; n++) {
      const reqRepeats = minRepeats ?? (n === 1 ? 4 : n <= 3 ? 3 : 2);
      if (words.length < n * 2) continue;
      for (let i = 0; i <= words.length - n * 2; i++) {
        const firstSlice = words.slice(i, i + n);
        const endsSentence = /[.!?]$/.test(firstSlice[n - 1]);
        const effectiveReq = minRepeats ?? ((n >= 2 && endsSentence) || n >= 4 ? 2 : reqRepeats);
        if (i + n * effectiveReq > words.length) continue;
        const phrase = firstSlice
          .map((w) => w.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, ""))
          .join(" ");
        if (!phrase) continue;
        let count = 1;
        while (i + (count + 1) * n <= words.length) {
          const next = words
            .slice(i + count * n, i + (count + 1) * n)
            .map((w) => w.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, ""))
            .join(" ");
          if (next !== phrase) break;
          count++;
        }
        if (count >= effectiveReq) {
          words = [...words.slice(0, i + n), ...words.slice(i + count * n)];
          collapsed = true;
          changedThisPass = true;
          repeatedPhrase = repeatedPhrase ?? phrase;
          repeatCount = Math.max(repeatCount, count);
          break;
        }
      }
    }
    if (!changedThisPass) break;
  }

  return collapsed
    ? { text: words.join(" ").trim(), collapsed: true, repeatedPhrase, repeatCount }
    : { text: words.join(" ").trim(), collapsed: false };
}

function trimCrossChunkWordOverlap(prevText, curText) {
  const curRaw = curText.trim().split(/\s+/).filter(Boolean);
  const prevNorm = normalizeMatchWords(prevText);
  const curNorm = normalizeMatchWords(curText);
  if (prevNorm.length < 2 || curNorm.length < 2) return { text: curText, trimmed: false };

  const maxK = Math.min(10, prevNorm.length, curNorm.length);
  for (let k = maxK; k >= 2; k--) {
    let matches = true;
    for (let j = 0; j < k; j++) {
      if (prevNorm[prevNorm.length - k + j] !== curNorm[j]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      if (k >= curRaw.length) {
        return { text: "", trimmed: true };
      }
      return { text: curRaw.slice(k).join(" ").trim(), trimmed: true };
    }
  }
  return { text: curText, trimmed: false };
}

export function sanitizeTranscriptionResult(rawResult, durationSeconds, activity = null, options = {}) {
  const { pcm = null, sampleRate = 16000, retriedLoopSegments = 0 } = options;
  const rawChunks = Array.isArray(rawResult?.chunks) ? rawResult.chunks : [];
  const cleanChunks = [];
  let filteredNonSpeech = 0;
  let filteredSilentWindow = 0;
  let filteredHallucinations = 0;
  let filteredRepeatedChunks = 0;
  let dedupedOverlaps = 0;
  let collapsedLoops = 0;
  let repairedTimestamps = 0;
  let prevEnd = 0;

  for (const chunk of rawChunks) {
    let text = String(chunk?.text ?? "").replace(NON_SPEECH_MARKER_RE, " ").replace(/\s+/g, " ").trim();
    if (!text) {
      filteredNonSpeech++;
      continue;
    }

    const rep = collapseRepetitionHallucination(text);
    if (rep.collapsed) {
      collapsedLoops++;
      text = rep.text;
      if (!text) continue;
    }

    let [start, end] = Array.isArray(chunk?.timestamp) ? chunk.timestamp : [null, null];
    if (!Number.isFinite(start)) {
      start = prevEnd;
      repairedTimestamps++;
    }
    if (!Number.isFinite(end)) {
      end = durationSeconds;
      repairedTimestamps++;
    }
    const clampedStart = Math.max(prevEnd, Math.min(durationSeconds, start));
    const clampedEnd = Math.max(clampedStart, Math.min(durationSeconds, end));
    if (clampedStart !== start || clampedEnd !== end) {
      repairedTimestamps++;
    }

    if (clampedEnd <= clampedStart && durationSeconds > 0) {
      continue;
    }

    if (activity && !windowHasSpeech(activity, clampedStart, clampedEnd)) {
      filteredSilentWindow++;
      continue;
    }

    const wordCount = normalizeMatchWords(text).length;
    if (PHANTOM_HALLUCINATION_RE.test(text) && wordCount <= 6) {
      const stats = pcm ? computeIntervalAudioStats(pcm, sampleRate, clampedStart, clampedEnd) : null;
      if ((stats && stats.rms < 0.012 && stats.peak < 0.08) || clampedStart >= Math.max(0, durationSeconds - 2.5)) {
        filteredHallucinations++;
        continue;
      }
    }

    // Deduplicate chunk-seam overlaps and decoder loop chunks (even with 2-6s spaced hallucinations)
    const prevChunk = cleanChunks[cleanChunks.length - 1];
    const prevChunkEnd = prevChunk?.timestamp?.[1];
    if (prevChunk && Number.isFinite(prevChunkEnd)) {
      const gap = clampedStart - prevChunkEnd;
      const prevNorm = normalizeMatchWords(prevChunk.text);
      const curNorm = normalizeMatchWords(text);
      if (
        gap <= 8.0 &&
        curNorm.length > 0 &&
        curNorm.length <= 16 &&
        prevNorm.join(" ") === curNorm.join(" ")
      ) {
        filteredRepeatedChunks++;
        continue;
      }
      if (gap <= 1.5) {
        const overlap = trimCrossChunkWordOverlap(prevChunk.text, text);
        if (overlap.trimmed) {
          dedupedOverlaps++;
          text = overlap.text;
          if (!text) {
            filteredRepeatedChunks++;
            continue;
          }
        }
      }
    }

    cleanChunks.push({ timestamp: [+clampedStart.toFixed(3), +clampedEnd.toFixed(3)], text });
    prevEnd = clampedEnd;
  }

  let fullText = cleanChunks.length
    ? cleanChunks.map((c) => c.text).join(" ").replace(/\s+/g, " ").trim()
    : String(rawResult?.text ?? "").replace(NON_SPEECH_MARKER_RE, " ").replace(/\s+/g, " ").trim();

  if (!cleanChunks.length && fullText) {
    const rep = collapseRepetitionHallucination(fullText);
    if (rep.collapsed) {
      collapsedLoops++;
      fullText = rep.text;
    }
  }

  const uncertainLanguageNotice =
    retriedLoopSegments > 0 || collapsedLoops >= 2 || filteredRepeatedChunks >= 2
      ? "Audio appears to include non-English, code-switched, or unclear speech. English-only transcription preserved clear English words and filtered repeated decoder loops without inventing missing text."
      : null;

  return {
    text: fullText,
    chunks: cleanChunks,
    uncertainLanguageNotice,
    guardStats: {
      filteredNonSpeech,
      filteredSilentWindow,
      filteredHallucinations,
      filteredRepeatedChunks,
      dedupedOverlaps,
      collapsedLoops,
      retriedLoopSegments,
      repairedTimestamps,
    },
  };
}

export function normalizeActiveSegments(clips) {
  return [...(clips || [])]
    .filter((c) => Number.isFinite(c?.startTime) && Number.isFinite(c?.endTime) && c.endTime > c.startTime)
    .sort((a, b) => a.startTime - b.startTime);
}

export function originalTimeToEditedTime(origTime, clips) {
  const active = normalizeActiveSegments(clips);
  if (active.length === 0) return origTime;
  let edited = 0;
  for (let i = 0; i < active.length; i += 1) {
    const c = active[i];
    const isLast = i === active.length - 1;
    const inClip = !isLast
      ? origTime >= c.startTime && origTime < c.endTime
      : origTime >= c.startTime && origTime <= c.endTime;
    if (inClip) {
      return Number((edited + (origTime - c.startTime)).toFixed(6));
    }
    if (origTime >= c.endTime) {
      edited += c.endTime - c.startTime;
    } else {
      return Number(edited.toFixed(6));
    }
  }
  return Number(edited.toFixed(6));
}

export function editedTimeToOriginalTime(editedTime, clips) {
  const active = normalizeActiveSegments(clips);
  if (active.length === 0) return editedTime;
  if (editedTime <= 0) return active[0].startTime;
  let currentEdited = 0;
  const eps = 1e-6;
  for (let i = 0; i < active.length; i += 1) {
    const c = active[i];
    const dur = c.endTime - c.startTime;
    const isLast = i === active.length - 1;
    const inSlice = isLast
      ? editedTime >= currentEdited - eps && editedTime <= currentEdited + dur + eps
      : editedTime >= currentEdited - eps && editedTime < currentEdited + dur - eps;
    if (inSlice) {
      const clampedOffset = Math.max(0, Math.min(dur, editedTime - currentEdited));
      return Number((c.startTime + clampedOffset).toFixed(6));
    }
    currentEdited += dur;
  }
  return active[active.length - 1].endTime;
}

export function mapTranscriptToEditedTimeline(chunks, clips) {
  const active = normalizeActiveSegments(clips);
  return (chunks || []).map((chunk) => {
    const [origStart, origEnd] = chunk.timestamp || [0, 0];
    const overlapping = active.filter((seg) => Math.max(origStart, seg.startTime) < Math.min(origEnd, seg.endTime));
    if (!overlapping.length) {
      return {
        ...chunk,
        status: "trimmed",
        seekOrigTime: null,
        seekEditedTime: null,
        editedStart: null,
        editedEnd: null,
      };
    }
    const first = overlapping[0];
    const last = overlapping[overlapping.length - 1];
    const clampedStart = Math.max(origStart, first.startTime);
    const clampedEnd = Math.min(origEnd, last.endTime);
    const fullyContained = overlapping.length === 1 && origStart >= first.startTime && origEnd <= first.endTime;
    const seekEditedTime = originalTimeToEditedTime(clampedStart, active);
    const editedEnd = originalTimeToEditedTime(clampedEnd, active);
    return {
      ...chunk,
      status: fullyContained ? "active" : "partial",
      seekOrigTime: +clampedStart.toFixed(3),
      seekEditedTime: +seekEditedTime.toFixed(3),
      editedStart: +seekEditedTime.toFixed(3),
      editedEnd: +editedEnd.toFixed(3),
    };
  });
}
