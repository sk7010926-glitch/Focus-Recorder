import { collapseRepetitionHallucination, sanitizeTranscriptionResult } from '../transcription/pipeline-guards.mjs';

export function mergeTranscriptSegments(existingText, newSegmentText, maxOverlapWords = 8) {
  const prevWords = (existingText || '').trim().split(/\s+/).filter(Boolean);
  const nextWords = (newSegmentText || '').trim().split(/\s+/).filter(Boolean);
  if (!nextWords.length) return { mergedText: prevWords.join(' '), appendedText: '', overlapWords: 0 };
  if (!prevWords.length) return { mergedText: nextWords.join(' '), appendedText: nextWords.join(' '), overlapWords: 0 };

  const norm = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const limit = Math.min(maxOverlapWords, prevWords.length, nextWords.length);
  let overlap = 0;
  for (let k = limit; k >= 1; k--) {
    let match = true;
    for (let i = 0; i < k; i++) {
      if (norm(prevWords[prevWords.length - k + i]) !== norm(nextWords[i])) {
        match = false;
        break;
      }
    }
    if (match) {
      overlap = k;
      break;
    }
  }
  const appended = nextWords.slice(overlap);
  const merged = [...prevWords, ...appended];
  return {
    mergedText: merged.join(' '),
    appendedText: appended.join(' '),
    overlapWords: overlap,
  };
}

export function concatFrames(frames) {
  let total = 0;
  for (let i = 0; i < frames.length; i++) total += frames[i].pcm.length;
  const out = new Float32Array(total);
  let off = 0;
  for (let i = 0; i < frames.length; i++) {
    out.set(frames[i].pcm, off);
    off += frames[i].pcm.length;
  }
  return out;
}

export class StreamingWindowController {
  constructor(opts = {}) {
    this.sampleRate = opts.sampleRate || 16000;
    this.frameDurationSec = opts.frameDurationSec || 0.1;
    this.rmsThreshold = opts.rmsThreshold ?? 0.0015;
    this.peakThreshold = opts.peakThreshold ?? 0.008;

    // Adaptive partial scheduling: avoid redundant encoder passes on short audio
    this.minPartialSpeechSec = opts.minPartialSpeechSec ?? 3.0;
    this.partialIntervalSec = opts.partialIntervalSec ?? 6.5;
    this.maxPartialWindowSec = opts.maxPartialWindowSec ?? 10.0;

    // VAD-guided segmentation: split on pauses or lowest-energy valley rather than mid-word cap
    this.commitSilenceSec = opts.commitSilenceSec ?? 0.55;
    this.softMaxWindowSec = opts.softMaxWindowSec ?? 8.5;
    this.softPauseSec = opts.softPauseSec ?? 0.15;
    this.maxWindowSec = opts.maxWindowSec ?? 14.0;
    this.valleySearchSec = opts.valleySearchSec ?? 3.5;
    this.overlapFrames = opts.overlapFrames ?? 3; // 0.3 s safety overlap only on forced valley split

    this.maxBufferedFrames = opts.maxBufferedFrames ?? 350; // 35 s hard bound
    this.maxPendingJobs = opts.maxPendingJobs ?? 2; // 1 active + 1 queued final

    this.frames = [];
    this.paused = false;
    this.speechSeenInWindow = false;
    this.consecutiveSilenceSec = 0;
    this.lastPartialAtSec = 0;
    this.lastInferMs = 0;
    this.inFlight = false;
    this.pendingJobs = [];

    this.committedChunks = [];
    this.committedText = '';
    this.partialText = '';
    this.lastCommittedEndSec = 0;

    this.stats = {
      framesReceived: 0,
      silentFramesSkipped: 0,
      framesDroppedBackpressure: 0,
      partialDispatches: 0,
      partialCoalesced: 0,
      partialSkippedBackoff: 0,
      finalDispatches: 0,
      valleySplits: 0,
      dedupedChunks: 0,
      overlapWordsTrimmed: 0,
      pausedFramesIgnored: 0,
    };
  }

  setPaused(paused) {
    this.paused = !!paused;
  }

  resetWindowOnly() {
    this._resetWindow();
  }

  getWindowDurationSec() {
    return this.frames.length * this.frameDurationSec;
  }

  getWindowStartSec() {
    return this.frames.length ? this.frames[0].startSec : this.lastCommittedEndSec;
  }

  getWindowEndSec() {
    return this.frames.length ? this.frames[this.frames.length - 1].endSec : this.lastCommittedEndSec;
  }

  _findEnergyValleySplitIndex() {
    const searchFrames = Math.max(4, Math.floor(this.valleySearchSec / this.frameDurationSec));
    const startIdx = Math.max(10, this.frames.length - searchFrames);
    let bestIdx = this.frames.length - 1;
    let minEnergy = Infinity;
    for (let i = startIdx; i < this.frames.length - 1; i++) {
      // 2-frame smoothed RMS so transient vowel dips aren't chosen over true inter-word pauses
      const e = (this.frames[i].rms + this.frames[i + 1].rms) * 0.5;
      if (e <= minEnergy) {
        minEnergy = e;
        bestIdx = i + 1;
      }
    }
    return bestIdx;
  }

  pushFrame(frame) {
    if (this.paused) {
      this.stats.pausedFramesIgnored++;
      return [];
    }
    this.stats.framesReceived++;
    const active = frame.rms >= this.rmsThreshold || frame.peak >= this.peakThreshold;

    // Trim leading pure silence before speech onset (keep 0.2 s pre-roll)
    if (!this.speechSeenInWindow && !active) {
      this.frames.push({ ...frame, active: false });
      while (this.frames.length > 2) {
        this.frames.shift();
        this.stats.silentFramesSkipped++;
      }
      return [];
    }

    this.frames.push({ ...frame, active });
    if (active) {
      this.speechSeenInWindow = true;
      this.consecutiveSilenceSec = 0;
    } else {
      this.consecutiveSilenceSec += this.frameDurationSec;
    }

    while (this.frames.length > this.maxBufferedFrames) {
      this.frames.shift();
      this.stats.framesDroppedBackpressure++;
    }

    const jobs = [];
    const winDur = this.getWindowDurationSec();
    const winStart = this.getWindowStartSec();
    const winEnd = this.getWindowEndSec();

    const pauseCommit = this.consecutiveSilenceSec >= this.commitSilenceSec;
    const softPauseCommit = winDur >= this.softMaxWindowSec && this.consecutiveSilenceSec >= this.softPauseSec;
    const hardCapCommit = winDur >= this.maxWindowSec;

    if (this.speechSeenInWindow && (pauseCommit || softPauseCommit || hardCapCommit)) {
      if (hardCapCommit && !pauseCommit && !softPauseCommit) {
        const splitIdx = this._findEnergyValleySplitIndex();
        const commitSlice = this.frames.slice(0, splitIdx);
        const tailStartIdx = Math.max(0, splitIdx - this.overlapFrames);
        const carry = this.frames.slice(tailStartIdx);
        const cStart = commitSlice[0].startSec;
        const cEnd = commitSlice[commitSlice.length - 1].endSec;
        this.stats.valleySplits++;
        jobs.push(this._buildJob('final', cStart, cEnd, commitSlice));
        this.frames = carry;
        this.speechSeenInWindow = carry.some((f) => f.active);
        this.consecutiveSilenceSec = 0;
        this.lastPartialAtSec = carry[carry.length - 1]?.endSec ?? cEnd;
      } else {
        jobs.push(this._buildJob('final', winStart, winEnd, this.frames));
        this._resetWindow();
      }
      return jobs;
    }

    // Adaptive partial scheduling + backoff when inference is busy or slow
    const backoffFactor = this.lastInferMs > 2500 ? Math.min(2.0, this.lastInferMs / 2000) : 1.0;
    const effectiveInterval = this.partialIntervalSec * backoffFactor;
    const sinceLastPartial = this.lastPartialAtSec > 0 ? winEnd - this.lastPartialAtSec : winDur;

    if (
      this.speechSeenInWindow &&
      winDur >= this.minPartialSpeechSec &&
      sinceLastPartial >= (this.lastPartialAtSec > 0 ? effectiveInterval : this.minPartialSpeechSec)
    ) {
      if (this.inFlight) {
        this.stats.partialSkippedBackoff++;
        return jobs;
      }
      this.lastPartialAtSec = winEnd;
      // Bound partial input length so max partial latency stays <= 3.5s
      const maxPartialFrames = Math.floor(this.maxPartialWindowSec / this.frameDurationSec);
      const slice = this.frames.length > maxPartialFrames ? this.frames.slice(-maxPartialFrames) : this.frames;
      jobs.push(this._buildJob('partial', slice[0].startSec, slice[slice.length - 1].endSec, slice));
    }

    return jobs;
  }

  flush() {
    if (!this.speechSeenInWindow || !this.frames.length) {
      this._resetWindow();
      return null;
    }
    const job = this._buildJob('final', this.getWindowStartSec(), this.getWindowEndSec(), this.frames);
    this._resetWindow();
    return job;
  }

  enqueueJob(job) {
    if (!job) return false;
    if (job.kind === 'partial') {
      this.stats.partialDispatches++;
      const existingPartialIdx = this.pendingJobs.findIndex((j) => j.kind === 'partial');
      if (existingPartialIdx !== -1) {
        this.pendingJobs[existingPartialIdx] = job;
        this.stats.partialCoalesced++;
        return false;
      }
      if (this.pendingJobs.length >= this.maxPendingJobs) {
        this.stats.partialCoalesced++;
        return false;
      }
    } else {
      this.stats.finalDispatches++;
      const before = this.pendingJobs.length;
      this.pendingJobs = this.pendingJobs.filter((j) => j.kind !== 'partial');
      this.stats.partialCoalesced += before - this.pendingJobs.length;
      while (this.pendingJobs.length >= this.maxPendingJobs) {
        this.pendingJobs.shift();
        this.stats.framesDroppedBackpressure++;
      }
    }
    this.pendingJobs.push(job);
    return true;
  }

  nextJob() {
    if (this.inFlight || !this.pendingJobs.length) return null;
    this.inFlight = true;
    return this.pendingJobs.shift();
  }

  completeJob(job, rawResult, deliveredAtMs = null, inferMs = null) {
    this.inFlight = false;
    if (Number.isFinite(inferMs)) this.lastInferMs = inferMs;
    const dur = Math.max(0.05, job.windowEndSec - job.windowStartSec);
    const sanitized = sanitizeTranscriptionResult(rawResult, dur, job.activity);
    const offsetChunks = sanitized.chunks.map((c) => ({
      timestamp: [+(job.windowStartSec + c.timestamp[0]).toFixed(3), +(job.windowStartSec + c.timestamp[1]).toFixed(3)],
      text: c.text,
    }));

    if (job.kind === 'partial') {
      this.partialText = sanitized.text;
      return {
        kind: 'partial',
        text: sanitized.text,
        chunks: offsetChunks,
        windowStartSec: job.windowStartSec,
        windowEndSec: job.windowEndSec,
        deliveredAtMs,
        guardStats: sanitized.guardStats,
      };
    }

    const acceptedChunks = [];
    for (const chunk of offsetChunks) {
      let [cs, ce] = chunk.timestamp;
      if (ce <= this.lastCommittedEndSec + 0.05) {
        this.stats.dedupedChunks++;
        continue;
      }
      if (cs < this.lastCommittedEndSec) {
        cs = +this.lastCommittedEndSec.toFixed(3);
      }
      if (ce <= cs) {
        this.stats.dedupedChunks++;
        continue;
      }
      const merged = mergeTranscriptSegments(this.committedText, chunk.text);
      this.stats.overlapWordsTrimmed += merged.overlapWords;
      if (!merged.appendedText) {
        this.stats.dedupedChunks++;
        continue;
      }
      this.committedText = merged.mergedText;
      const committed = { timestamp: [cs, ce], text: merged.appendedText };
      this.committedChunks.push(committed);
      acceptedChunks.push(committed);
      this.lastCommittedEndSec = ce;
    }

    if (!offsetChunks.length && sanitized.text) {
      const rep = collapseRepetitionHallucination(sanitized.text);
      const merged = mergeTranscriptSegments(this.committedText, rep.text);
      this.stats.overlapWordsTrimmed += merged.overlapWords;
      if (merged.appendedText) {
        const cs = +Math.max(this.lastCommittedEndSec, job.windowStartSec).toFixed(3);
        const ce = +Math.max(cs + 0.1, job.windowEndSec).toFixed(3);
        this.committedText = merged.mergedText;
        const committed = { timestamp: [cs, ce], text: merged.appendedText };
        this.committedChunks.push(committed);
        acceptedChunks.push(committed);
        this.lastCommittedEndSec = ce;
      }
    }

    this.partialText = '';
    return {
      kind: 'final',
      committedText: this.committedText,
      appendedChunks: acceptedChunks,
      windowStartSec: job.windowStartSec,
      windowEndSec: job.windowEndSec,
      deliveredAtMs,
      guardStats: sanitized.guardStats,
    };
  }

  _buildJob(kind, windowStartSec, windowEndSec, frameList) {
    const pcm = concatFrames(frameList);
    const activity = {
      durationSeconds: pcm.length / this.sampleRate,
      frameActivity: frameList.map((f) => ({
        start: +(f.startSec - windowStartSec).toFixed(3),
        end: +(f.endSec - windowStartSec).toFixed(3),
        active: f.active,
        rms: f.rms,
        peak: f.peak,
      })),
    };
    return {
      kind,
      windowStartSec: +windowStartSec.toFixed(3),
      windowEndSec: +windowEndSec.toFixed(3),
      pcm,
      activity,
      createdAtMs: Date.now(),
    };
  }

  _resetWindow() {
    this.frames = [];
    this.speechSeenInWindow = false;
    this.consecutiveSilenceSec = 0;
    this.lastPartialAtSec = 0;
  }
}
