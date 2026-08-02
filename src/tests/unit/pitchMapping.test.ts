import { describe, it, expect } from 'vitest';

import {
  distanceToPitchNormalized,
  frequencyToNormalized,
  frequencyToNote,
  midiToFrequency,
  normalizedToFrequency,
  quantizeToSemitone,
} from '../../audio/pitchMapping';
import type { DistanceMappingOptions, PitchRangeConfig } from '../../audio/pitchMapping';

const RANGE: PitchRangeConfig = { minFrequency: 110, maxFrequency: 1760 };

function mapping(overrides: Partial<DistanceMappingOptions> = {}): DistanceMappingOptions {
  return { near: 0.1, far: 0.55, sensitivity: 1, invert: false, ...overrides };
}

describe('normalized control to frequency', () => {
  it('anchors the ends of the range and puts the geometric mean in the middle', () => {
    expect(normalizedToFrequency(0, RANGE)).toBe(110);
    expect(normalizedToFrequency(1, RANGE)).toBeCloseTo(1760, 9);
    expect(normalizedToFrequency(0.5, RANGE)).toBeCloseTo(Math.sqrt(110 * 1760), 9);
    expect(normalizedToFrequency(0.5, RANGE)).toBeCloseTo(440, 9);
  });

  it('is exponential, so equal control steps give equal musical intervals', () => {
    const a = normalizedToFrequency(0.25, RANGE);
    const b = normalizedToFrequency(0.5, RANGE);
    const c = normalizedToFrequency(0.75, RANGE);

    expect(b / a).toBeCloseTo(c / b, 9);
    // Four octaves across the default range means one octave per quarter turn of the control.
    expect(b / a).toBeCloseTo(2, 9);
    // A linear mapping would have put the midpoint at (110 + 1760) / 2 = 935.
    expect(b).toBeLessThan(935);
  });

  it('clamps control values outside the unit interval', () => {
    expect(normalizedToFrequency(-3, RANGE)).toBe(normalizedToFrequency(0, RANGE));
    expect(normalizedToFrequency(4.5, RANGE)).toBe(normalizedToFrequency(1, RANGE));
  });

  it('inverts exactly across the whole sweep', () => {
    let worst = 0;
    for (let i = 0; i <= 40; i += 1) {
      const n = i / 40;
      worst = Math.max(
        worst,
        Math.abs(frequencyToNormalized(normalizedToFrequency(n, RANGE), RANGE) - n),
      );
    }
    expect(worst).toBeLessThan(1e-12);
    expect(frequencyToNormalized(50, RANGE)).toBe(0);
    expect(frequencyToNormalized(20000, RANGE)).toBe(1);
  });

  it('stays finite when the configured range is inverted or degenerate', () => {
    const backwards: PitchRangeConfig = { minFrequency: 500, maxFrequency: 100 };
    const zeroed: PitchRangeConfig = { minFrequency: 0, maxFrequency: 0 };

    for (const config of [backwards, zeroed]) {
      for (const n of [0, 0.5, 1]) {
        const f = normalizedToFrequency(n, config);
        expect(Number.isFinite(f)).toBe(true);
        expect(f).toBeGreaterThan(0);
      }
      expect(Number.isFinite(frequencyToNormalized(440, config))).toBe(true);
    }
    expect(normalizedToFrequency(0, zeroed)).toBe(1);
  });
});

describe('frequency to note name', () => {
  it('names the reference pitches with no detuning', () => {
    expect(frequencyToNote(440)).toMatchObject({ name: 'A4', midi: 69, octave: 4, cents: 0 });
    expect(frequencyToNote(261.6256)).toMatchObject({ name: 'C4', midi: 60, cents: 0 });
    expect(frequencyToNote(110)).toMatchObject({ name: 'A2', midi: 45, octave: 2, cents: 0 });
    expect(frequencyToNote(1760)).toMatchObject({ name: 'A6', midi: 93, octave: 6, cents: 0 });
  });

  it('rounds a quarter-tone up to the next semitone and reports it as 50 cents flat', () => {
    // Math.round(69.5) is 70, so the exact quarter-tone is labelled A#4 / -50 cents rather
    // than A4 / +50. Anything below the midpoint stays on A4.
    const quarterSharp = frequencyToNote(440 * Math.pow(2, 0.5 / 12));
    expect(quarterSharp.name).toBe('A#4');
    expect(quarterSharp.midi).toBe(70);
    expect(quarterSharp.cents).toBe(-50);

    const justUnder = frequencyToNote(440 * Math.pow(2, 0.49 / 12));
    expect(justUnder.name).toBe('A4');
    expect(justUnder.cents).toBeGreaterThanOrEqual(49);
    expect(justUnder.cents).toBeLessThanOrEqual(50);
  });

  it('returns the silent placeholder for zero, negative and non-finite input', () => {
    for (const bad of [0, -1, -440, Number.NaN, Number.POSITIVE_INFINITY]) {
      const note = frequencyToNote(bad);
      expect(note.name).toBe('—');
      expect(note.cents).toBe(0);
    }
  });

  it('keeps names and octaves consistent with midiToFrequency', () => {
    for (const midi of [21, 45, 60, 69, 84, 108]) {
      const note = frequencyToNote(midiToFrequency(midi));
      expect(note.midi).toBe(midi);
      expect(note.cents).toBe(0);
      expect(note.name).toBe(`${note.pitchClass}${note.octave}`);
    }
  });
});

describe('semitone quantisation', () => {
  it('snaps to the nearest equal-tempered semitone', () => {
    expect(quantizeToSemitone(450)).toBeCloseTo(440, 9);
    expect(quantizeToSemitone(460)).toBeCloseTo(midiToFrequency(70), 9);
    expect(quantizeToSemitone(440)).toBeCloseTo(440, 9);
    // Already-quantised input is a fixed point.
    expect(quantizeToSemitone(quantizeToSemitone(517))).toBeCloseTo(quantizeToSemitone(517), 9);
  });

  it('passes non-positive input straight through instead of producing NaN', () => {
    expect(quantizeToSemitone(0)).toBe(0);
    expect(quantizeToSemitone(-5)).toBe(-5);
  });
});

describe('hand distance to pitch control', () => {
  it('reads 1 at the antenna and 0 at the far end of the calibrated range', () => {
    expect(distanceToPitchNormalized(0.1, mapping())).toBeCloseTo(1, 12);
    expect(distanceToPitchNormalized(0.55, mapping())).toBeCloseTo(0, 12);
    expect(distanceToPitchNormalized(2, mapping())).toBe(0);
    // Closer than the calibrated near point still reads as maximum pitch.
    expect(distanceToPitchNormalized(0, mapping())).toBeCloseTo(1, 12);
  });

  it('falls monotonically as the hand retreats', () => {
    let previous = Number.POSITIVE_INFINITY;
    for (let i = 0; i <= 30; i += 1) {
      const value = distanceToPitchNormalized(0.1 + (0.5 * i) / 30, mapping());
      expect(value).toBeLessThanOrEqual(previous);
      previous = value;
    }
    expect(previous).toBe(0);
  });

  it('reverses when inverted', () => {
    for (const distance of [0.1, 0.25, 0.4, 0.55]) {
      expect(distanceToPitchNormalized(distance, mapping({ invert: true }))).toBeCloseTo(
        1 - distanceToPitchNormalized(distance, mapping()),
        12,
      );
    }
  });

  it('halves the usable span at sensitivity 2 and doubles it at 0.5', () => {
    const sharp = mapping({ sensitivity: 2 });
    const soft = mapping({ sensitivity: 0.5 });

    // Span = (far - near) / sensitivity, so sensitivity 2 bottoms out halfway.
    expect(distanceToPitchNormalized(0.1 + 0.45 / 2, sharp)).toBeCloseTo(0, 12);
    expect(distanceToPitchNormalized(0.1 + 0.45 / 4, sharp)).toBeCloseTo(0.5, 12);
    expect(distanceToPitchNormalized(0.55, soft)).toBeCloseTo(0.5, 12);
    expect(distanceToPitchNormalized(0.1 + 0.9, soft)).toBeCloseTo(0, 12);
  });

  it('clamps absurd sensitivity and a negative near point instead of exploding', () => {
    const wild = distanceToPitchNormalized(0.3, mapping({ sensitivity: 1000, near: -5 }));
    expect(Number.isFinite(wild)).toBe(true);
    expect(wild).toBeGreaterThanOrEqual(0);
    expect(wild).toBeLessThanOrEqual(1);

    const collapsed = distanceToPitchNormalized(0.3, mapping({ near: 0.3, far: 0.3 }));
    expect(Number.isFinite(collapsed)).toBe(true);
  });
});
