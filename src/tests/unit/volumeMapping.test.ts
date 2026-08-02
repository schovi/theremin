import { describe, it, expect } from 'vitest';

import type { DistanceMappingOptions } from '../../audio/pitchMapping';
import {
  MAX_OUTPUT_GAIN,
  distanceToVolumeNormalized,
  gainToDecibels,
  gainToNormalized,
  normalizedToGain,
} from '../../audio/volumeMapping';

function mapping(overrides: Partial<DistanceMappingOptions> = {}): DistanceMappingOptions {
  return { near: 0.08, far: 0.5, sensitivity: 1, invert: false, ...overrides };
}

describe('hand distance to volume control', () => {
  it('is silent next to the loop and loud at the far end of the range', () => {
    expect(distanceToVolumeNormalized(0.08, mapping())).toBe(0);
    expect(distanceToVolumeNormalized(0, mapping())).toBe(0);
    expect(distanceToVolumeNormalized(0.5, mapping())).toBeCloseTo(1, 12);
    expect(distanceToVolumeNormalized(3, mapping())).toBe(1);
  });

  it('rises monotonically as the hand pulls away from the loop', () => {
    let previous = -1;
    for (let i = 0; i <= 30; i += 1) {
      const value = distanceToVolumeNormalized(0.08 + (0.5 * i) / 30, mapping());
      expect(value).toBeGreaterThanOrEqual(previous);
      previous = value;
    }
    expect(previous).toBe(1);
  });

  it('is the mirror image of itself when inverted', () => {
    for (const distance of [0.08, 0.2, 0.35, 0.5]) {
      expect(distanceToVolumeNormalized(distance, mapping({ invert: true }))).toBeCloseTo(
        1 - distanceToVolumeNormalized(distance, mapping()),
        12,
      );
    }
  });

  it('reaches full volume in half the distance at sensitivity 2', () => {
    const sharp = mapping({ sensitivity: 2 });
    expect(distanceToVolumeNormalized(0.08 + 0.42 / 2, sharp)).toBeCloseTo(1, 12);
    expect(distanceToVolumeNormalized(0.08 + 0.42 / 4, sharp)).toBeCloseTo(0.5, 12);
    // Sensitivity is clamped to [0.25, 4], so an absurd value still yields a usable control.
    const clamped = distanceToVolumeNormalized(0.3, mapping({ sensitivity: 500 }));
    expect(clamped).toBeGreaterThanOrEqual(0);
    expect(clamped).toBeLessThanOrEqual(1);
  });
});

describe('normalized volume to linear gain', () => {
  it('applies a squared curve, so half the control is a quarter of the gain', () => {
    expect(normalizedToGain(0.5, 1)).toBeCloseTo(normalizedToGain(1, 1) / 4, 12);
    expect(normalizedToGain(0.25, 0.6)).toBeCloseTo(normalizedToGain(0.5, 0.6) / 4, 12);
    // Explicit shape check: gain = n^2 * master * ceiling.
    expect(normalizedToGain(0.7, 0.5)).toBeCloseTo(0.49 * 0.5 * MAX_OUTPUT_GAIN, 12);
  });

  it('never exceeds the output ceiling, whatever it is handed', () => {
    expect(normalizedToGain(1, 1)).toBe(MAX_OUTPUT_GAIN);
    for (const [n, master] of [
      [1, 1],
      [5, 5],
      [1e6, 1e6],
      [0.9, 2],
    ] as const) {
      const gain = normalizedToGain(n, master);
      expect(gain).toBeLessThanOrEqual(MAX_OUTPUT_GAIN);
      expect(gain).toBeGreaterThanOrEqual(0);
    }
  });

  it('clamps control values outside the unit interval and mutes at master zero', () => {
    expect(normalizedToGain(-2, 1)).toBe(0);
    expect(normalizedToGain(3, 1)).toBe(MAX_OUTPUT_GAIN);
    expect(normalizedToGain(1, 0)).toBe(0);
    expect(normalizedToGain(1, -1)).toBe(0);
    expect(normalizedToGain(0, 1)).toBe(0);
  });

  it('inverts the curve across a full sweep', () => {
    let worst = 0;
    for (const master of [0.25, 0.7, 1]) {
      for (let i = 0; i <= 20; i += 1) {
        const n = i / 20;
        worst = Math.max(
          worst,
          Math.abs(gainToNormalized(normalizedToGain(n, master), master) - n),
        );
      }
    }
    expect(worst).toBeLessThan(1e-9);
    // With the master at zero there is no gain to invert, so the readout reads silent.
    expect(gainToNormalized(0.5, 0)).toBe(0);
  });
});

describe('gain in decibels', () => {
  it('uses the standard 20*log10 curve with a floor instead of -Infinity', () => {
    expect(gainToDecibels(1)).toBeCloseTo(0, 12);
    expect(gainToDecibels(0.5)).toBeCloseTo(-6.0206, 4);
    expect(gainToDecibels(0.1)).toBeCloseTo(-20, 9);
    expect(gainToDecibels(0)).toBe(-90);
    expect(gainToDecibels(0, -60)).toBe(-60);
    expect(Number.isFinite(gainToDecibels(1e-30))).toBe(true);
    expect(gainToDecibels(1e-30)).toBe(-90);
  });
});
