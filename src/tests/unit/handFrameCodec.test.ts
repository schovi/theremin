import { describe, it, expect } from 'vitest';

import {
  FRAME_BUFFER_LENGTH,
  HAND_STRIDE,
  LANDMARK_COUNT,
  MAX_HANDS,
  codeToHandedness,
  createSamplePool,
  decodeHands,
  encodeHand,
  handednessToCode,
} from '../../tracking/handFrameCodec';
import type { HandLandmarkSample } from '../../tracking/types';
import { synthesizeHand } from '../../tracking/syntheticHands';

function toFloat32(value: number): number {
  return Math.fround(value);
}

describe('encoding a hand frame', () => {
  it('round-trips positions, handedness and score within Float32 precision', () => {
    const data = new Float32Array(FRAME_BUFFER_LENGTH);
    const left = synthesizeHand({ x: 0.31, y: 0.64, z: -0.07, handedness: 'Left', score: 0.87 });
    const right = synthesizeHand({ x: 0.72, y: 0.29, z: 0.02, handedness: 'Right', score: 0.61 });

    encodeHand(data, 0, left.landmarks, left.handedness, left.score);
    encodeHand(data, 1, right.landmarks, right.handedness, right.score);

    const pool = createSamplePool();
    const out: HandLandmarkSample[] = [];
    const decoded = decodeHands(data, 2, pool, out);

    expect(decoded).toHaveLength(2);
    expect(decoded[0]!.handedness).toBe('Left');
    expect(decoded[1]!.handedness).toBe('Right');
    expect(decoded[0]!.score).toBeCloseTo(0.87, 6);
    expect(decoded[1]!.score).toBeCloseTo(0.61, 6);
    expect(decoded[0]!.landmarks).toHaveLength(LANDMARK_COUNT);

    for (let i = 0; i < LANDMARK_COUNT; i += 1) {
      const source = left.landmarks[i]!;
      const target = decoded[0]!.landmarks[i]!;
      expect(target.x).toBe(toFloat32(source.x));
      expect(target.y).toBe(toFloat32(source.y));
      expect(target.z).toBe(toFloat32(source.z));
    }
    // Negative z (towards the camera) survives too.
    expect(decoded[0]!.landmarks[0]!.z).toBeCloseTo(-0.07, 6);
  });

  it('lays each hand out at its own stride', () => {
    const data = new Float32Array(FRAME_BUFFER_LENGTH);
    expect(FRAME_BUFFER_LENGTH).toBe(HAND_STRIDE * MAX_HANDS);

    encodeHand(data, 1, [{ x: 0.5, y: 0.25, z: 0.125 }], 'Right', 0.5);
    // Slot 0 must be untouched.
    expect(Array.from(data.subarray(0, HAND_STRIDE)).every((value) => value === 0)).toBe(true);
    expect(data[HAND_STRIDE]).toBe(handednessToCode('Right'));
    expect(data[HAND_STRIDE + 2]).toBe(0.5);
  });

  it('ignores a slot that would run off the end of the buffer', () => {
    const data = new Float32Array(HAND_STRIDE);
    expect(() => encodeHand(data, 5, [{ x: 1, y: 1, z: 1 }], 'Left', 1)).not.toThrow();
    expect(Array.from(data).every((value) => value === 0)).toBe(true);
  });
});

describe('decoding into a pool', () => {
  it('returns exactly the requested number of hands', () => {
    const data = new Float32Array(FRAME_BUFFER_LENGTH);
    encodeHand(data, 0, synthesizeHand({ x: 0.4, y: 0.4 }).landmarks, 'Left', 0.9);
    const pool = createSamplePool(2);
    const out: HandLandmarkSample[] = [];

    expect(decodeHands(data, 0, pool, out)).toHaveLength(0);
    expect(decodeHands(data, 1, pool, out)).toHaveLength(1);
    expect(decodeHands(data, 2, pool, out)).toHaveLength(2);
    // A count larger than the pool is clamped rather than overflowing.
    expect(decodeHands(data, 9, pool, out)).toHaveLength(2);
  });

  it('reuses the same objects across decodes so steady-state decoding allocates nothing', () => {
    const data = new Float32Array(FRAME_BUFFER_LENGTH);
    encodeHand(data, 0, synthesizeHand({ x: 0.4, y: 0.4 }).landmarks, 'Left', 0.9);
    const pool = createSamplePool();
    const out: HandLandmarkSample[] = [];

    const first = decodeHands(data, 1, pool, out);
    const firstSample = first[0]!;
    const firstLandmark = firstSample.landmarks[0]!;

    encodeHand(data, 0, synthesizeHand({ x: 0.6, y: 0.2 }).landmarks, 'Right', 0.5);
    const second = decodeHands(data, 1, pool, out);

    expect(second).toBe(first);
    expect(second[0]!).toBe(firstSample);
    expect(second[0]!.landmarks[0]!).toBe(firstLandmark);
    // ...and the reused objects genuinely carry the new frame's values.
    expect(second[0]!.handedness).toBe('Right');
    expect(second[0]!.score).toBeCloseTo(0.5, 6);
    expect(second[0]!.landmarks[0]!.x).not.toBe(0);
  });

  it('zero-fills a short landmark array and truncates an oversized one', () => {
    const data = new Float32Array(FRAME_BUFFER_LENGTH);
    const short = [
      { x: 0.1, y: 0.2, z: 0.3 },
      { x: 0.4, y: 0.5, z: 0.6 },
    ];
    expect(() => encodeHand(data, 0, short, 'Left', 1)).not.toThrow();

    const long = Array.from({ length: 40 }, (_, i) => ({ x: i / 40, y: 0.5, z: 0 }));
    expect(() => encodeHand(data, 1, long, 'Right', 1)).not.toThrow();

    const decoded = decodeHands(data, 2, createSamplePool(), []);
    expect(decoded[0]!.landmarks[1]!.x).toBeCloseTo(0.4, 6);
    expect(decoded[0]!.landmarks[2]!).toEqual({ x: 0, y: 0, z: 0 });
    expect(decoded[0]!.landmarks[20]!).toEqual({ x: 0, y: 0, z: 0 });
    // Only the first LANDMARK_COUNT landmarks of the oversized hand were written.
    expect(decoded[1]!.landmarks).toHaveLength(LANDMARK_COUNT);
    expect(decoded[1]!.landmarks[20]!.x).toBeCloseTo(20 / 40, 6);
  });

  it('maps unknown handedness codes back to Unknown', () => {
    expect(codeToHandedness(0)).toBe('Unknown');
    expect(codeToHandedness(1)).toBe('Left');
    expect(codeToHandedness(2)).toBe('Right');
    for (const code of [3, 7, -1, Number.NaN, 1.5]) {
      expect(codeToHandedness(code)).toBe('Unknown');
    }
    expect(handednessToCode('Unknown')).toBe(0);

    const data = new Float32Array(FRAME_BUFFER_LENGTH);
    data[0] = 42;
    expect(decodeHands(data, 1, createSamplePool(), [])[0]!.handedness).toBe('Unknown');
  });
});
