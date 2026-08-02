import { describe, it, expect } from 'vitest';

import { SETTINGS_LIMITS } from '../../app/settings';
import type { ControlRange } from '../../app/settings';
import {
  CALIBRATION_STEPS,
  CalibrationController,
  robustRange,
} from '../../interaction/CalibrationController';
import type { CalibrationResult } from '../../interaction/CalibrationController';
import { mulberry32 } from '../helpers/handSequences';

const FALLBACK: CalibrationResult = {
  pitchRange: { near: 0.1, far: 0.55 },
  volumeRange: { near: 0.08, far: 0.5 },
};

/** A clean 0.1 -> 0.6 ramp, 21 samples. */
function ramp(count = 21, from = 0.1, to = 0.6): number[] {
  const out: number[] = [];
  for (let i = 0; i < count; i += 1) out.push(from + ((to - from) * i) / (count - 1));
  return out;
}

function controller(): CalibrationController {
  return new CalibrationController({ fallback: FALLBACK });
}

/** Feed enough frames of a given channel to satisfy the current step. */
function feedPitch(target: CalibrationController, values: readonly number[]): void {
  for (const value of values) target.sample(value, null);
}

describe('robust range extraction', () => {
  it('trims to the 5th/95th percentiles instead of taking the raw extremes', () => {
    const range = robustRange(ramp(), FALLBACK.pitchRange);

    expect(range.near).toBeGreaterThan(0.1);
    expect(range.far).toBeLessThan(0.6);
    expect(range.near).toBeCloseTo(0.125, 9);
    expect(range.far).toBeCloseTo(0.575, 9);
  });

  it('excludes injected outliers from the resulting range', () => {
    const withOutliers = robustRange([...ramp(), 0, 5], FALLBACK.pitchRange);

    // Neither the 0 nor the 5 may leak into the range.
    expect(withOutliers.near).toBeGreaterThan(0);
    expect(withOutliers.far).toBeLessThan(1);
    expect(withOutliers.near).toBeCloseTo(0.1, 9);
    expect(withOutliers.far).toBeCloseTo(0.6, 9);
  });

  it('keeps the fallback when there are too few samples to trust', () => {
    for (const count of [0, 1, 4]) {
      const range = robustRange(ramp(Math.max(2, count)).slice(0, count), FALLBACK.pitchRange);
      expect(range).toEqual(FALLBACK.pitchRange);
    }
    // ...and returns a copy, not the caller's object.
    expect(robustRange([], FALLBACK.pitchRange)).not.toBe(FALLBACK.pitchRange);
    // Five samples is enough to compute a real range.
    expect(robustRange([0.2, 0.25, 0.3, 0.35, 0.4], FALLBACK.pitchRange).far).toBeCloseTo(0.4, 9);
  });

  it('widens a collapsed range to the minimum usable span', () => {
    const range = robustRange([0.3, 0.3, 0.3, 0.3, 0.3, 0.3], FALLBACK.pitchRange);

    expect(range.far - range.near).toBeCloseTo(SETTINGS_LIMITS.minRangeSpan, 12);
    expect((range.near + range.far) / 2).toBeCloseTo(0.3, 9);
    expect(range.near).toBeGreaterThanOrEqual(0);
  });

  it('never produces a negative near point when widening around zero', () => {
    const range = robustRange([0, 0, 0, 0, 0, 0], FALLBACK.pitchRange);
    expect(range.near).toBe(0);
    expect(range.far).toBeCloseTo(SETTINGS_LIMITS.minRangeSpan, 12);
  });

  it('does not care about sample order or percentile order', () => {
    const random = mulberry32(7);
    const shuffled = [...ramp()].sort(() => random() - 0.5);

    expect(robustRange(shuffled, FALLBACK.pitchRange)).toEqual(
      robustRange(ramp(), FALLBACK.pitchRange),
    );
    // Swapped percentiles are re-ordered rather than producing an inverted range.
    const reversed = robustRange(ramp(), FALLBACK.pitchRange, 0.95, 0.05);
    expect(reversed.near).toBeLessThan(reversed.far);
    expect(reversed).toEqual(robustRange(ramp(), FALLBACK.pitchRange));
  });

  it('drops non-finite and negative readings before computing percentiles', () => {
    const dirty = [...ramp(), Number.NaN, Number.POSITIVE_INFINITY, -3];
    const range = robustRange(dirty, FALLBACK.pitchRange);
    expect(Number.isFinite(range.near)).toBe(true);
    expect(Number.isFinite(range.far)).toBe(true);
    expect(range.near).toBeGreaterThanOrEqual(0);
  });
});

describe('guided calibration flow', () => {
  it('starts on the both-hands step and waits until both hands are seen', () => {
    const calibration = controller();
    expect(calibration.active).toBe(false);

    calibration.start();
    expect(calibration.active).toBe(true);
    expect(calibration.currentStep.id).toBe('bothHands');
    expect(calibration.canAdvance()).toBe(false);

    // One hand alone is not enough.
    calibration.sample(0.3, null);
    calibration.sample(null, 0.3);
    expect(calibration.canAdvance()).toBe(false);
    expect(calibration.snapshot.progress).toBe(0);

    calibration.sample(0.3, 0.25);
    expect(calibration.canAdvance()).toBe(true);
    expect(calibration.snapshot.progress).toBe(1);
  });

  it('walks bothHands -> assignRoles -> pitchSweep and gates on the sweep sample count', () => {
    const calibration = controller();
    calibration.start();
    calibration.sample(0.3, 0.25);

    expect(calibration.advance()).toBeNull();
    expect(calibration.currentStep.id).toBe('assignRoles');
    // A confirmation step has nothing to measure, so it can always be passed.
    expect(calibration.canAdvance()).toBe(true);

    expect(calibration.advance()).toBeNull();
    const step = calibration.currentStep;
    expect(step.id).toBe('pitchSweep');
    expect(step.collects).toBe('pitch');
    expect(calibration.canAdvance()).toBe(false);

    feedPitch(calibration, ramp(step.requiredSamples - 1, 0.12, 0.6));
    expect(calibration.canAdvance()).toBe(false);
    expect(calibration.snapshot.progress).toBeLessThan(1);

    calibration.sample(0.6, null);
    expect(calibration.canAdvance()).toBe(true);
    expect(calibration.snapshot.samples).toBe(step.requiredSamples);
    expect(calibration.snapshot.progress).toBe(1);
  });

  it('only accumulates samples for the current step channel', () => {
    const calibration = controller();
    calibration.start();
    calibration.sample(0.3, 0.25);
    calibration.advance();
    calibration.advance();
    expect(calibration.currentStep.id).toBe('pitchSweep');

    // Volume readings arrive on every frame, but must be ignored during the pitch sweep.
    for (const value of ramp(45, 0.12, 0.6)) calibration.sample(value, 0.9);
    expect(calibration.snapshot.samples).toBe(45);

    calibration.advance();
    expect(calibration.currentStep.id).toBe('volumeSweep');
    expect(calibration.snapshot.samples).toBe(0);
    expect(calibration.canAdvance()).toBe(false);
  });

  it('produces both ranges from the measured sweeps on the final advance', () => {
    const calibration = controller();
    calibration.start();
    calibration.sample(0.3, 0.25);
    calibration.advance();
    calibration.advance();
    for (const value of ramp(45, 0.12, 0.62)) calibration.sample(value, null);
    calibration.advance();
    for (const value of ramp(45, 0.05, 0.44)) calibration.sample(null, value);

    const result = calibration.advance();
    expect(result).not.toBeNull();
    expect(calibration.currentStep.id).toBe('done');
    expect(calibration.active).toBe(false);

    const { pitchRange, volumeRange } = result as CalibrationResult;
    expect(pitchRange.near).toBeGreaterThan(0.12);
    expect(pitchRange.far).toBeLessThan(0.62);
    expect(volumeRange.near).toBeGreaterThan(0.05);
    expect(volumeRange.far).toBeLessThan(0.44);
    // Both are real measurements, not the fallback.
    expect(pitchRange).not.toEqual(FALLBACK.pitchRange);
    expect(volumeRange).not.toEqual(FALLBACK.volumeRange);
  });

  it('falls back for a channel the user skipped', () => {
    const calibration = controller();
    calibration.start();
    calibration.sample(0.3, 0.25);
    calibration.advance();
    calibration.advance();
    for (const value of ramp(45, 0.12, 0.62)) calibration.sample(value, null);
    calibration.advance();

    // Skip the volume sweep entirely.
    const result = calibration.advance() as CalibrationResult;
    expect(result.volumeRange).toEqual(FALLBACK.volumeRange);
    expect(result.pitchRange).not.toEqual(FALLBACK.pitchRange);
  });

  it('reports progress in 0..1 and a step index inside the flow', () => {
    const calibration = controller();
    calibration.start();
    const snapshot = calibration.snapshot;
    expect(snapshot.index).toBe(0);
    expect(snapshot.total).toBe(CALIBRATION_STEPS.length - 1);
    expect(snapshot.progress).toBe(0);

    calibration.sample(0.3, 0.25);
    calibration.advance();
    calibration.advance();
    for (let i = 0; i < 200; i += 1) calibration.sample(0.3, null);
    // Progress saturates rather than running past 1.
    expect(calibration.snapshot.progress).toBe(1);
    expect(calibration.snapshot.canAdvance).toBe(true);
  });

  it('ignores samples while it is not running and resets on cancel', () => {
    const calibration = controller();
    calibration.sample(0.3, 0.25);
    expect(calibration.canAdvance()).toBe(false);
    expect(calibration.advance()).toBeNull();

    calibration.start();
    calibration.sample(0.3, 0.25);
    calibration.advance();
    calibration.advance();
    for (const value of ramp(45, 0.12, 0.62)) calibration.sample(value, null);
    expect(calibration.snapshot.samples).toBe(45);

    calibration.cancel();
    expect(calibration.active).toBe(false);
    expect(calibration.currentStep.id).toBe('bothHands');
    expect(calibration.snapshot.samples).toBe(0);
    expect(calibration.finish()).toEqual(FALLBACK);
  });

  it('adopts a new fallback for channels it never measured', () => {
    const calibration = controller();
    const replacement: ControlRange = { near: 0.2, far: 0.9 };
    calibration.setFallback({ pitchRange: replacement, volumeRange: replacement });

    expect(calibration.finish()).toEqual({ pitchRange: replacement, volumeRange: replacement });
    // The controller must keep its own copy rather than aliasing the caller's object.
    replacement.near = 99;
    expect(calibration.finish().pitchRange.near).toBe(0.2);
  });

  it('caps retained samples so a very long sweep cannot grow without bound', () => {
    const calibration = new CalibrationController({ fallback: FALLBACK, maxSamples: 10 });
    calibration.start();
    calibration.sample(0.3, 0.25);
    calibration.advance();
    calibration.advance();
    for (let i = 0; i < 100; i += 1) calibration.sample(0.1 + i / 100, null);

    expect(calibration.snapshot.samples).toBe(10);
    // The retained window is the most recent one, so the range reflects the end of the sweep.
    expect(calibration.finish().pitchRange.near).toBeGreaterThan(0.85);
  });
});
