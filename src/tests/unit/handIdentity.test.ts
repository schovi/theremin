import { describe, it, expect } from 'vitest';

import { VideoCoordinateMapper } from '../../camera/videoCoordinates';
import { HandIdentityTracker } from '../../tracking/HandIdentityTracker';
import { synthesizeHands } from '../../tracking/syntheticHands';
import {
  handAtImagePalm,
  runTrackingSequence,
  stdDev,
  sweep,
  twoHands,
  withDropout,
  withJitter,
} from '../helpers/handSequences';
import type { FrameSpec } from '../helpers/handSequences';

/** 640x480 frame in a 640x480 box: scale 1, no crop, aspect 4/3, no mirroring. */
function makeMapper(mirrored = false): VideoCoordinateMapper {
  const mapper = new VideoCoordinateMapper();
  mapper.update({
    frameWidth: 640,
    frameHeight: 480,
    displayWidth: 640,
    displayHeight: 480,
    objectFit: 'cover',
    mirrored,
    rotation: 0,
  });
  return mapper;
}

const HZ = 30;
/** The app always configures the tracker from the smoothing slider; mirror that here. */
const SMOOTHING = 0.35;

function idsOf(frame: { id: string }[]): string[] {
  return frame.map((hand) => hand.id);
}

describe('two hands in view', () => {
  it('gives each hand one stable id across a jittery hold', () => {
    const frames = withJitter(
      twoHands({ x: 0.3, y: 0.5 }, { x: 0.7, y: 0.45 }, 0, 30, HZ),
      0.003,
      3,
    );
    const run = runTrackingSequence(frames, makeMapper(), { smoothing: SMOOTHING });

    expect(run).toHaveLength(30);
    for (const frame of run) expect(frame).toHaveLength(2);

    const unique = new Set(run.flat().map((hand) => hand.id));
    expect(unique.size).toBe(2);

    const first = idsOf(run[0]!);
    for (const frame of run) expect(idsOf(frame)).toEqual(first);

    // The id that started on the left must still be on the left at the end.
    const leftFirst = [...run[0]!].sort((a, b) => a.palm.x - b.palm.x)[0]!;
    const leftLast = [...run[29]!].sort((a, b) => a.palm.x - b.palm.x)[0]!;
    expect(leftLast.id).toBe(leftFirst.id);
    for (const hand of run[29]!) expect(hand.visible).toBe(true);
  });

  it('carries each id through a crossing rather than swapping them', () => {
    const frames: FrameSpec[] = [];
    for (let i = 0; i < 15; i += 1) {
      const u = i / 14;
      frames.push({
        t: (i * 1000) / HZ,
        hands: [handAtImagePalm(0.25 + 0.5 * u, 0.5), handAtImagePalm(0.75 - 0.5 * u, 0.5)],
      });
    }
    const run = runTrackingSequence(withJitter(frames, 0.004, 11), makeMapper(), {
      smoothing: SMOOTHING,
    });

    const startedLeft = [...run[0]!].sort((a, b) => a.palm.x - b.palm.x)[0]!;
    const startedRight = [...run[0]!].sort((a, b) => b.palm.x - a.palm.x)[0]!;
    const endedRight = [...run[14]!].sort((a, b) => b.palm.x - a.palm.x)[0]!;
    const endedLeft = [...run[14]!].sort((a, b) => a.palm.x - b.palm.x)[0]!;

    expect(startedLeft.id).not.toBe(startedRight.id);
    expect(endedRight.id).toBe(startedLeft.id);
    expect(endedLeft.id).toBe(startedRight.id);
    // No third track was ever spawned during the crossing.
    expect(new Set(run.flat().map((hand) => hand.id)).size).toBe(2);
  });

  it('is not fooled when the handedness label flips frame to frame', () => {
    const frames: FrameSpec[] = [];
    for (let i = 0; i < 20; i += 1) {
      const flipped = i % 2 === 0;
      frames.push({
        t: (i * 1000) / HZ,
        hands: [
          handAtImagePalm(0.3, 0.5, { handedness: flipped ? 'Left' : 'Right' }),
          handAtImagePalm(0.7, 0.5, { handedness: flipped ? 'Right' : 'Left' }),
        ],
      });
    }
    const run = runTrackingSequence(frames, makeMapper(), { smoothing: SMOOTHING });

    const first = idsOf(run[0]!);
    for (const frame of run) expect(idsOf(frame)).toEqual(first);
    // The label itself does follow the detection, it is just not allowed to drive identity.
    expect(run[0]![0]!.handedness).not.toBe(run[1]![0]!.handedness);
  });

  it('never tracks more than two hands, however many are detected', () => {
    const tracker = new HandIdentityTracker();
    const three = synthesizeHands([
      handAtImagePalm(0.2, 0.5),
      handAtImagePalm(0.5, 0.5),
      handAtImagePalm(0.8, 0.5),
    ]);

    expect(tracker.update(three, makeMapper(), 0)).toHaveLength(2);
    expect(tracker.update(three, makeMapper(), 33)).toHaveLength(2);
  });
});

describe('detection dropouts', () => {
  it('coasts a hand through a short gap and keeps its id', () => {
    const frames = withDropout(
      twoHands({ x: 0.3, y: 0.5 }, { x: 0.7, y: 0.45 }, 0, 20, HZ),
      1,
      8,
      3,
    );
    const run = runTrackingSequence(frames, makeMapper(), { smoothing: SMOOTHING });

    const lostId = run[7]![1]!.id;
    for (const index of [8, 9, 10]) {
      const frame = run[index]!;
      // The entry is still reported, just marked invisible, so consumers keep their state.
      expect(frame).toHaveLength(2);
      const coasted = frame.find((hand) => hand.id === lostId);
      expect(coasted).toBeDefined();
      expect(coasted!.visible).toBe(false);
      expect(frame[0]!.visible).toBe(true);
    }
    expect(run[11]!.find((hand) => hand.id === lostId)?.visible).toBe(true);
    expect(idsOf(run[19]!)).toEqual(idsOf(run[0]!));
  });

  it('retires a hand that is missing for longer than the track timeout', () => {
    // 30 frames at 30 Hz is 1 s of absence, well past the 700 ms timeout.
    const frames = withDropout(
      twoHands({ x: 0.3, y: 0.5 }, { x: 0.7, y: 0.45 }, 0, 45, HZ),
      1,
      5,
      30,
    );
    const run = runTrackingSequence(frames, makeMapper(), { smoothing: SMOOTHING });

    const originalId = run[0]![1]!.id;
    // Still coasting just before the timeout expires (t = 833 ms after the last sighting).
    expect(run[25]!.some((hand) => hand.id === originalId)).toBe(true);
    expect(run[26]!.some((hand) => hand.id === originalId)).toBe(false);
    expect(run[26]!).toHaveLength(1);

    const returned = run[44]!;
    expect(returned).toHaveLength(2);
    const fresh = returned.find((hand) => hand.id !== run[0]![0]!.id)!;
    expect(fresh.id).not.toBe(originalId);
    expect(fresh.visible).toBe(true);
  });

  it('starts fresh after a reset', () => {
    const tracker = new HandIdentityTracker();
    const sample = synthesizeHands([handAtImagePalm(0.4, 0.5)]);
    const before = tracker.update(sample, makeMapper(), 0)[0]!.id;

    tracker.reset();
    expect(tracker.update([], makeMapper(), 33)).toHaveLength(0);
    const after = tracker.update(sample, makeMapper(), 66)[0]!.id;
    expect(after).not.toBe(before);
  });
});

describe('detection quality gate', () => {
  it('ignores detections below the confidence threshold entirely', () => {
    const tracker = new HandIdentityTracker();
    const mapper = makeMapper();

    expect(
      tracker.update(synthesizeHands([{ x: 0.4, y: 0.5, score: 0.2 }]), mapper, 0),
    ).toHaveLength(0);
    expect(
      tracker.update(synthesizeHands([{ x: 0.4, y: 0.5, score: 0.39 }]), mapper, 33),
    ).toHaveLength(0);

    const accepted = tracker.update(synthesizeHands([{ x: 0.4, y: 0.5, score: 0.5 }]), mapper, 66);
    expect(accepted).toHaveLength(1);
    expect(accepted[0]!.confidence).toBeCloseTo(0.5, 9);
  });

  it('honours a custom confidence gate', () => {
    const tracker = new HandIdentityTracker({ minConfidence: 0.9 });
    expect(
      tracker.update(synthesizeHands([{ x: 0.4, y: 0.5, score: 0.8 }]), makeMapper(), 0),
    ).toHaveLength(0);
    expect(
      tracker.update(synthesizeHands([{ x: 0.4, y: 0.5, score: 0.95 }]), makeMapper(), 33),
    ).toHaveLength(1);
  });
});

describe('landmark conversion', () => {
  it('reports the palm as the mean of the five palm landmarks in screen space', () => {
    const tracker = new HandIdentityTracker();
    const hand = tracker.update(synthesizeHands([{ x: 0.4, y: 0.6 }]), makeMapper(), 0)[0]!;

    // Template palm rows (wrist, index/middle/ring/pinky MCP) average to (0.036, 0.134);
    // at the default scale of 0.22 that is an image-space offset of (0.00792, 0.02948).
    const imagePalmX = 0.4 + 0.00792;
    const imagePalmY = 0.6 + 0.02948;
    expect(hand.palm.x).toBeCloseTo((imagePalmX - 0.5) * (640 / 480), 9);
    expect(hand.palm.y).toBeCloseTo(0.5 - imagePalmY, 9);

    // It is genuinely an average, not just the wrist landmark.
    expect(hand.palm.y).not.toBeCloseTo(hand.wrist.y, 3);
    expect(hand.indexTip.x).toBeCloseTo((0.4 - 0.3 * 0.22 - 0.5) * (640 / 480), 9);
  });

  it('follows the mirrored preview when the camera is flipped', () => {
    const tracker = new HandIdentityTracker();
    const sample = synthesizeHands([handAtImagePalm(0.25, 0.5)]);

    const plain = tracker.update(sample, makeMapper(false), 0)[0]!.palm.x;
    const flipped = new HandIdentityTracker().update(sample, makeMapper(true), 0)[0]!.palm.x;

    expect(plain).toBeCloseTo(-0.25 * (640 / 480), 9);
    expect(flipped).toBeCloseTo(-plain, 9);
  });
});

describe('skeleton landmarks', () => {
  it('exposes all 21 landmarks in screen space, matching the control points', () => {
    const tracker = new HandIdentityTracker();
    const hand = tracker.update(synthesizeHands([handAtImagePalm(0.4, 0.5)]), makeMapper(), 0)[0]!;

    expect(hand.landmarks).toHaveLength(21);
    // The first frame snaps, so the smoothed skeleton and the control points agree exactly.
    expect(hand.landmarks[8]!.x).toBeCloseTo(hand.indexTip.x, 9);
    expect(hand.landmarks[8]!.y).toBeCloseTo(hand.indexTip.y, 9);
    expect(hand.landmarks[0]!.x).toBeCloseTo(hand.wrist.x, 9);
    expect(hand.span).toBeGreaterThan(0);
  });

  it('filters the drawn skeleton harder than the control point', () => {
    // The control point drives the note and must stay responsive; the skeleton only has to
    // look steady, so it is allowed to lag.
    const frames = withJitter(
      twoHands({ x: 0.3, y: 0.5 }, { x: 0.7, y: 0.45 }, 0, 60, HZ),
      0.006,
      31,
    );
    const run = runTrackingSequence(frames, makeMapper(), { smoothing: SMOOTHING });
    const settled = run.slice(10);

    const controlSpread = stdDev(settled.map((frame) => frame[0]!.indexTip.x));
    const drawnSpread = stdDev(settled.map((frame) => frame[0]!.landmarks[8]!.x));

    expect(controlSpread).toBeGreaterThan(0);
    expect(drawnSpread).toBeLessThan(controlSpread);
  });
});

describe('hand openness', () => {
  const opennessOf = (curl: number, scale = 0.22): number => {
    const tracker = new HandIdentityTracker();
    const sample = synthesizeHands([handAtImagePalm(0.5, 0.5, { curl, scale })]);
    return tracker.update(sample, makeMapper(), 0)[0]!.openness;
  };

  it('reads a spread hand as open and a fist as closed', () => {
    expect(opennessOf(0)).toBeGreaterThan(0.95);
    expect(opennessOf(1)).toBe(0);
    const half = opennessOf(0.5);
    expect(half).toBeGreaterThan(0.2);
    expect(half).toBeLessThan(0.8);
  });

  it('is unchanged when the same gesture is made closer to the camera', () => {
    // Openness drives timbre. If it tracked apparent size, leaning towards the camera would
    // change the sound, which is not something the player asked for.
    expect(opennessOf(0.5, 0.34)).toBeCloseTo(opennessOf(0.5, 0.16), 6);
  });

  it('follows a hand that opens over time', () => {
    const frames: FrameSpec[] = [];
    for (let i = 0; i < 40; i += 1) {
      frames.push({
        t: (i * 1000) / HZ,
        hands: [handAtImagePalm(0.5, 0.5, { curl: i < 5 ? 1 : 0 })],
      });
    }
    const run = runTrackingSequence(frames, makeMapper(), { smoothing: SMOOTHING });
    const values = run.map((frame) => frame[0]!.openness);

    expect(values[4]).toBe(0);
    // Smoothed, so it climbs rather than jumping, and it gets all the way there.
    expect(values[5]!).toBeLessThan(0.9);
    for (let i = 6; i < values.length; i += 1)
      expect(values[i]!).toBeGreaterThanOrEqual(values[i - 1]!);
    expect(values[39]!).toBeGreaterThan(0.95);
  });
});

describe('smoothing behaviour', () => {
  it('lags a step input, approaches it monotonically and settles within one percent', () => {
    const frames: FrameSpec[] = [];
    for (let i = 0; i < 40; i += 1) {
      frames.push({ t: (i * 1000) / 60, hands: [handAtImagePalm(i < 5 ? 0.4 : 0.55, 0.5)] });
    }
    const run = runTrackingSequence(frames, makeMapper(), { smoothing: SMOOTHING });
    const xs = run.map((frame) => frame[0]!.palm.x);
    const start = (0.4 - 0.5) * (640 / 480);
    const target = (0.55 - 0.5) * (640 / 480);

    expect(xs[4]).toBeCloseTo(start, 9);
    // The first frame after the step must not have jumped all the way there.
    expect(xs[5]!).toBeGreaterThan(start);
    expect(xs[5]!).toBeLessThan(start + (target - start) * 0.5);

    for (let i = 6; i < xs.length; i += 1) {
      expect(xs[i]!).toBeGreaterThanOrEqual(xs[i - 1]!);
      expect(xs[i]!).toBeLessThanOrEqual(target + 1e-12);
    }
    // 20 frames (a third of a second) after the step it is within 1% of the target.
    expect(Math.abs(xs[25]! - target) / Math.abs(target)).toBeLessThan(0.01);
    expect(xs[39]!).toBeCloseTo(target, 4);
  });

  it('tracks a moving hand more closely with less smoothing', () => {
    const frames = sweep({ x0: 0.4, y0: 0.5, x1: 0.4 + 0.004 * 19, y1: 0.5, frames: 20, hz: 60 });
    const raw = runTrackingSequence(frames, makeMapper(), { smoothing: 0 });
    const smooth = runTrackingSequence(frames, makeMapper(), { smoothing: 1 });
    const truth = (0.4 + 0.004 * 19 - 0.5) * (640 / 480);

    const rawLag = Math.abs(raw[19]![0]!.palm.x - truth);
    const smoothLag = Math.abs(smooth[19]![0]!.palm.x - truth);
    expect(rawLag).toBeLessThan(smoothLag);
  });
});
