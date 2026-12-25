const NON_SPEECH_MARKER_RE = /\[(?:BLANK_AUDIO|SILENCE|MUSIC|APPLAUSE|LAUGHTER|NOISE|INAUDIBLE)\]|\((?:music|silence|applause|laughter|no audio)\)/giu;

export function analyzeAudioActivity(pcm, sampleRate = 16000, { frameMs = 100, rmsThreshold = 0.0015, peakThreshold = 0.008 } = {}) {
  if (!pcm || pcm.length === 0) {
    return { isSilent: true, durationSeconds: 0, rms: 0, peak: 0, activeFrames: 0, totalFrames: 0, frameActivity: [] };
  }
  const frameSamples = Math.max(1, Math.floor((sampleRate * frameMs) / 1000));
  const frameActivity = [];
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
    const active = frameRms >= rmsThreshold || framePeak >= peakThreshold;
    if (active) activeFrames++;
    frameActivity.push({ start: i / sampleRate, end: end / sampleRate, active, rms: frameRms, peak: framePeak });
  }

  const rms = Math.sqrt(sumSqAll / pcm.length);
  return {
    isSilent: activeFrames === 0 || (rms < rmsThreshold && globalPeak < peakThreshold),
    durationSeconds: pcm.length / sampleRate,
    rms,
    peak: globalPeak,
    activeFrames,
    totalFrames: frameActivity.length,
    frameActivity,
  };
}

export function windowHasSpeech(activity, startSec, endSec) {
  if (!activity?.frameActivity?.length) return true;
  const s = Math.max(0, startSec - 0.15);
  const e = Math.min(activity.durationSeconds, endSec + 0.15);
  for (const f of activity.frameActivity) {
    if (f.end > s && f.start < e && f.active) return true;
  }
  return false;
}

export function collapseRepetitionHallucination(text, minRepeats = 5) {
  const words = (text || '').trim().split(/\s+/).filter(Boolean);
  if (words.length < minRepeats) return { text: (text || '').trim(), collapsed: false };

  for (let n = 1; n <= 4; n++) {
    for (let i = 0; i <= words.length - n * minRepeats; i++) {
      const phrase = words.slice(i, i + n).join(' ').toLowerCase();
      let count = 1;
      while (i + (count + 1) * n <= words.length) {
        const next = words.slice(i + count * n, i + (count + 1) * n).join(' ').toLowerCase();
        if (next !== phrase) break;
        count++;
      }
      if (count >= minRepeats) {
        const kept = [...words.slice(0, i + n), ...words.slice(i + count * n)];
        return { text: kept.join(' ').trim(), collapsed: true, repeatedPhrase: phrase, repeatCount: count };
      }
    }
  }
  return { text: words.join(' ').trim(), collapsed: false };
}

export function sanitizeTranscriptionResult(rawResult, durationSeconds, activity = null) {
  const rawChunks = Array.isArray(rawResult?.chunks) ? rawResult.chunks : [];
  const cleanChunks = [];
  let filteredNonSpeech = 0;
  let filteredSilentWindow = 0;
  let collapsedLoops = 0;
  let repairedTimestamps = 0;
  let prevEnd = 0;

  for (const chunk of rawChunks) {
    let text = String(chunk?.text ?? '').replace(NON_SPEECH_MARKER_RE, ' ').replace(/\s+/g, ' ').trim();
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

    cleanChunks.push({ timestamp: [+clampedStart.toFixed(3), +clampedEnd.toFixed(3)], text });
    prevEnd = clampedEnd;
  }

  let fullText = cleanChunks.length
    ? cleanChunks.map((c) => c.text).join(' ').replace(/\s+/g, ' ').trim()
    : String(rawResult?.text ?? '').replace(NON_SPEECH_MARKER_RE, ' ').replace(/\s+/g, ' ').trim();

  if (!cleanChunks.length && fullText) {
    const rep = collapseRepetitionHallucination(fullText);
    if (rep.collapsed) {
      collapsedLoops++;
      fullText = rep.text;
    }
  }

  return {
    text: fullText,
    chunks: cleanChunks,
    guardStats: {
      filteredNonSpeech,
      filteredSilentWindow,
      collapsedLoops,
      repairedTimestamps,
    },
  };
}

export async function decodeAudioSafely(arrayBuffer, resampleFn, AudioContextCtor = globalThis.AudioContext) {
  if (!arrayBuffer || arrayBuffer.byteLength === 0) {
    return { ok: false, outcome: 'no-audio', reason: 'Empty media buffer' };
  }
  const ctx = new AudioContextCtor();
  try {
    const audio = await ctx.decodeAudioData(arrayBuffer);
    if (!audio || audio.numberOfChannels === 0 || audio.length === 0) {
      return { ok: false, outcome: 'no-audio', reason: 'Media contains no audio channels' };
    }
    const mono = new Float32Array(audio.length);
    for (let c = 0; c < audio.numberOfChannels; c++) {
      const ch = audio.getChannelData(c);
      for (let i = 0; i < mono.length; i++) mono[i] += ch[i] / audio.numberOfChannels;
    }
    const pcm = resampleFn ? resampleFn(mono, audio.sampleRate) : mono;
    if (!pcm.length) {
      return { ok: false, outcome: 'no-audio', reason: 'Decoded audio is empty' };
    }
    return { ok: true, pcm, sampleRate: resampleFn ? 16000 : audio.sampleRate, durationSeconds: pcm.length / (resampleFn ? 16000 : audio.sampleRate) };
  } catch (err) {
    return { ok: false, outcome: 'no-audio', reason: err?.message || 'Unable to decode audio data' };
  } finally {
    await ctx.close();
  }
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
  for (const c of active) {
    if (origTime >= c.startTime && origTime <= c.endTime) {
      return edited + (origTime - c.startTime);
    }
    if (origTime > c.endTime) {
      edited += c.endTime - c.startTime;
    } else {
      return edited;
    }
  }
  return edited;
}

export function editedTimeToOriginalTime(editedTime, clips) {
  const active = normalizeActiveSegments(clips);
  if (active.length === 0) return editedTime;
  let currentEdited = 0;
  for (const c of active) {
    const dur = c.endTime - c.startTime;
    if (editedTime >= currentEdited && editedTime <= currentEdited + dur) {
      return c.startTime + (editedTime - currentEdited);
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
        status: 'trimmed',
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
      status: fullyContained ? 'active' : 'partial',
      seekOrigTime: +clampedStart.toFixed(3),
      seekEditedTime: +seekEditedTime.toFixed(3),
      editedStart: +seekEditedTime.toFixed(3),
      editedEnd: +editedEnd.toFixed(3),
    };
  });
}
