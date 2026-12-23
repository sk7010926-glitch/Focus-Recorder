import assert from 'node:assert/strict';
import {
  coalesceAdjacentClips,
  getEditedDuration,
  originalTimeToEditedTime,
  editedTimeToOriginalTime,
  mapMultimodalItemsToEditedTimeline,
} from './timeline-mapper.mjs';

// 1. Cut-seam inverse mapping on gapped clips: [3..12] (9s) + [19..33] (14s) -> seam at edited=9s
const gappedClips = [
  { id: 'c1', startTime: 3, endTime: 12 },
  { id: 'c2', startTime: 19, endTime: 33 },
];
assert.equal(getEditedDuration(gappedClips), 23);
assert.equal(originalTimeToEditedTime(12, gappedClips, { seamBias: 'next' }), 9);
assert.equal(originalTimeToEditedTime(19, gappedClips, { seamBias: 'next' }), 9);

// Critical cut-seam fix: edited=9s must enter second clip (19s), NOT remain stuck on deleted boundary 12s
assert.equal(editedTimeToOriginalTime(9, gappedClips, { seamBias: 'next' }), 19);
assert.equal(editedTimeToOriginalTime(9, gappedClips, { seamBias: 'prev' }), 12);
assert.equal(editedTimeToOriginalTime(0, gappedClips), 3);
assert.equal(editedTimeToOriginalTime(23, gappedClips), 33);

// 2. Contiguous split clip without deletion: [0..12] + [12..30]
const splitContiguous = [
  { id: 's1', startTime: 0, endTime: 12 },
  { id: 's2', startTime: 12, endTime: 30 },
];
assert.deepEqual(coalesceAdjacentClips(splitContiguous), [{ startTime: 0, endTime: 30 }]);

const mappedItems = mapMultimodalItemsToEditedTimeline(
  [
    { id: 'cut_head', timestamp: [0, 2.5] },
    { id: 'seam_start_after_gap', timestamp: [12, 22] },
    { id: 'split_middle_gap', timestamp: [10, 22] },
    { id: 'deleted_middle', timestamp: [13, 18] },
    { id: 'kept_tail', timestamp: [25, 35] },
  ],
  gappedClips,
);

assert.equal(mappedItems[0].status, 'trimmed');
assert.equal(mappedItems[1].status, 'partial');
assert.equal(mappedItems[1].seekOrigTime, 19);
assert.equal(mappedItems[1].seekEditedTime, 9);
assert.equal(mappedItems[1].seekRoundTripErrorSec, 0);

assert.equal(mappedItems[2].status, 'split_gap');
assert.equal(mappedItems[2].editedSlices.length, 2);
assert.deepEqual(mappedItems[2].editedSlices[0], { clipIndex: 0, origStart: 10, origEnd: 12, editedStart: 7, editedEnd: 9 });
assert.deepEqual(mappedItems[2].editedSlices[1], { clipIndex: 1, origStart: 19, origEnd: 22, editedStart: 9, editedEnd: 12 });
assert.equal(mappedItems[2].seekRoundTripErrorSec, 0);

assert.equal(mappedItems[3].status, 'trimmed');
assert.equal(mappedItems[4].status, 'partial');
assert.equal(mappedItems[4].seekOrigTime, 25);
assert.equal(mappedItems[4].seekEditedTime, 15);
assert.equal(mappedItems[4].editedEnd, 23);
assert.equal(mappedItems[4].seekRoundTripErrorSec, 0);

// Contiguous split must stay status='active', not false 'partial'
const mappedSplit = mapMultimodalItemsToEditedTimeline([{ id: 'across_split', timestamp: [10, 15] }], splitContiguous);
assert.equal(mappedSplit[0].status, 'active');
assert.equal(mappedSplit[0].editedSlices.length, 2);
assert.equal(mappedSplit[0].seekRoundTripErrorSec, 0);

console.log('timeline-mapper.test.mjs: all assertions passed');
