import { normalizeActiveSegments, mapTranscriptToEditedTimeline } from "./asrGuards.js";

export { normalizeActiveSegments, mapTranscriptToEditedTimeline };

const EPS = 1e-6;

/**
 * Coalesce adjacent zero-gap clips (e.g. a contiguous split segment with no deleted media)
 * so seamless splits are not misclassified as partial deletions.
 */
export function coalesceAdjacentClips(clips, eps = EPS) {
  const active = normalizeActiveSegments(clips);
  if (active.length === 0) return [];
  const merged = [{ startTime: active[0].startTime, endTime: active[0].endTime }];
  for (let i = 1; i < active.length; i += 1) {
    const prev = merged[merged.length - 1];
    const cur = active[i];
    if (cur.startTime <= prev.endTime + eps) {
      prev.endTime = Math.max(prev.endTime, cur.endTime);
    } else {
      merged.push({ startTime: cur.startTime, endTime: cur.endTime });
    }
  }
  return merged;
}

export function getEditedDuration(clips) {
  return normalizeActiveSegments(clips).reduce((sum, c) => sum + (c.endTime - c.startTime), 0);
}

/**
 * Map original recording time (seconds) to edited timeline time (seconds).
 * With seamBias='next' (default), an exact boundary after a trimmed gap maps cleanly
 * to the next clip's start rather than a deleted frame edge.
 */
export function originalTimeToEditedTime(origTime, clips, options = {}) {
  const { seamBias = "next" } = options;
  const active = normalizeActiveSegments(clips);
  if (active.length === 0) return origTime;

  let edited = 0;
  for (let i = 0; i < active.length; i += 1) {
    const c = active[i];
    const isLast = i === active.length - 1;
    const inClip =
      seamBias === "next" && !isLast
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

/**
 * Map edited timeline time (seconds) back to original recording time (seconds).
 * Intermediate cut seams use half-open intervals [start, end) so editedTime === seam
 * resolves cleanly to nextClip.startTime.
 */
export function editedTimeToOriginalTime(editedTime, clips, options = {}) {
  const { seamBias = "next" } = options;
  const active = normalizeActiveSegments(clips);
  if (active.length === 0) return editedTime;
  if (editedTime <= 0) return active[0].startTime;

  let currentEdited = 0;
  for (let i = 0; i < active.length; i += 1) {
    const c = active[i];
    const dur = c.endTime - c.startTime;
    const isLast = i === active.length - 1;
    const inSlice =
      seamBias === "prev" || isLast
        ? editedTime >= currentEdited - EPS && editedTime <= currentEdited + dur + EPS
        : editedTime >= currentEdited - EPS && editedTime < currentEdited + dur - EPS;

    if (inSlice) {
      const clampedOffset = Math.max(0, Math.min(dur, editedTime - currentEdited));
      return Number((c.startTime + clampedOffset).toFixed(6));
    }
    currentEdited += dur;
  }
  return active[active.length - 1].endTime;
}

/**
 * Return the active clip containing editedTime using the exact same half-open
 * seam bias so Inspector/filter previews switch cleanly at cut boundaries.
 */
export function findActiveSegmentAtEditedTime(editedTime, clips, options = {}) {
  const { seamBias = "next" } = options;
  const active = normalizeActiveSegments(clips);
  if (active.length === 0) return null;

  let currentEdited = 0;
  for (let i = 0; i < active.length; i += 1) {
    const c = active[i];
    const dur = c.endTime - c.startTime;
    const isLast = i === active.length - 1;
    const inSlice =
      seamBias === "prev" || isLast
        ? editedTime >= currentEdited - EPS && editedTime <= currentEdited + dur + EPS
        : editedTime >= currentEdited - EPS && editedTime < currentEdited + dur - EPS;

    if (inSlice) {
      return c;
    }
    currentEdited += dur;
  }
  return active[active.length - 1];
}

/**
 * Map timestamped multimodal notes/segments to an edited clip timeline while preserving
 * split-gap slices, contiguous split parity, and exact round-trip seek verification.
 */
export function mapMultimodalItemsToEditedTimeline(items, clips) {
  const active = normalizeActiveSegments(clips);
  const coalesced = coalesceAdjacentClips(active);

  return (items ?? []).map((item) => {
    const ts = item.timestamp ?? item.primaryTimestamp ?? [item.start ?? 0, item.end ?? 0];
    const origStart = Number(ts[0] ?? 0);
    const origEnd = Number(ts[1] ?? origStart);

    if (active.length === 0) {
      const seekEditedTime = +origStart.toFixed(3);
      return {
        ...item,
        status: "active",
        seekOrigTime: +origStart.toFixed(3),
        seekEditedTime,
        editedStart: seekEditedTime,
        editedEnd: +origEnd.toFixed(3),
        editedSlices: [
          {
            clipIndex: 0,
            origStart,
            origEnd,
            editedStart: seekEditedTime,
            editedEnd: +origEnd.toFixed(3),
          },
        ],
        seekRoundTripErrorSec: 0,
      };
    }

    const editedSlices = [];
    let runningEdited = 0;
    for (let i = 0; i < active.length; i += 1) {
      const seg = active[i];
      const segDur = seg.endTime - seg.startTime;
      const sStart = Math.max(origStart, seg.startTime);
      const sEnd = Math.min(origEnd, seg.endTime);
      const overlaps =
        origEnd > origStart + EPS
          ? sEnd > sStart + EPS
          : origStart >= seg.startTime - EPS && origStart <= seg.endTime + EPS;

      if (overlaps) {
        const eStart = runningEdited + (sStart - seg.startTime);
        const eEnd = runningEdited + (sEnd - seg.startTime);
        editedSlices.push({
          clipIndex: i,
          origStart: +sStart.toFixed(3),
          origEnd: +sEnd.toFixed(3),
          editedStart: +eStart.toFixed(3),
          editedEnd: +eEnd.toFixed(3),
        });
      }
      runningEdited += segDur;
    }

    if (editedSlices.length === 0) {
      return {
        ...item,
        status: "trimmed",
        seekOrigTime: null,
        seekEditedTime: null,
        editedStart: null,
        editedEnd: null,
        editedSlices: [],
        seekRoundTripErrorSec: null,
      };
    }

    const fullyCovered = coalesced.some(
      (c) => origStart >= c.startTime - EPS && origEnd <= c.endTime + EPS
    );
    const hasDeletedMiddleGap = !fullyCovered && editedSlices.length > 1;
    const status = fullyCovered ? "active" : hasDeletedMiddleGap ? "split_gap" : "partial";

    const seekOrigTime = editedSlices[0].origStart;
    const seekEditedTime = editedSlices[0].editedStart;
    const editedEnd = editedSlices[editedSlices.length - 1].editedEnd;
    const roundTripOrig = editedTimeToOriginalTime(seekEditedTime, active, { seamBias: "next" });
    const seekRoundTripErrorSec = +Math.abs(roundTripOrig - seekOrigTime).toFixed(6);

    return {
      ...item,
      status,
      seekOrigTime,
      seekEditedTime,
      editedStart: seekEditedTime,
      editedEnd,
      editedSlices,
      seekRoundTripErrorSec,
    };
  });
}
