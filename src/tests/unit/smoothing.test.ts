import { describe, it, expect } from 'vitest';

import {
  DEFAULT_ONE_EURO,
  OneEuroFilter,
  Vector3Smoother,
  configFromSmoothingAmount,
} from '../../tracking/LandmarkSmoother';
import type { OneEuroConfig } from '../../tracking/LandmarkSmoother';

const DT = 1 / 60;

/** Feed a constant value for `frames` frames starting at `t0`, returning every output. */
function feed(filter: OneEuroFilter, value: number, frames: number, t0 = 0): number[] {
  const out: number[] = [];
  for (let i = 0; i < frames; i += 1) out.push(filter.filter(value, t0 + i * DT));
  return out;
}

/** Frames needed for a step response to come within `tolerance` of the target. */
function settlingFrames(config: Partial<OneEuroConfig>, target = 1, tolerance = 0.05): number {
  const filter = new OneEuroFilter(config);
  filter.filter(0, 0);
  for (let i = 1; i < 400; i += 1) {
    if (Math.abs(filter.filter(target, i * DT) - target) <= tolerance) return i;
  }
  return Number.POSITIVE_INFINITY;
}

describe('One Euro filter', () => {
  it('passes the very first sample straight through', () => {
    const filter = new OneEuroFilter();
    expect(filter.isInitialized).toBe(false);
    expect(filter.filter(0.42, 0)).toBe(0.42);
    expect(filter.isInitialized).toBe(true);
    expect(filter.current).toBe(0.42);
    expect(filter.velocity).toBe(0);
  });

  it('holds a constant input at exactly that constant', () => {
    const filter = new OneEuroFilter();
    const outputs = feed(filter, -0.3, 30);

    for (const value of outputs) expect(value).toBeCloseTo(-0.3, 12);
    expect(filter.velocity).toBeCloseTo(0, 12);
  });

  it('approaches a step monotonically and never overshoots it', () => {
    const filter = new OneEuroFilter();
    filter.filter(0, 0);
    let previous = 0;
    for (let i = 1; i <= 120; i += 1) {
      const value = filter.filter(1, i * DT);
      expect(value).toBeGreaterThanOrEqual(previous);
      expect(value).toBeLessThanOrEqual(1);
      previous = value;
    }
    expect(previous).toBeCloseTo(1, 3);
  });

  it('tracks faster with a higher minimum cutoff', () => {
    const fast = settlingFrames({ minCutoff: 8, beta: 0 });
    const slow = settlingFrames({ minCutoff: 0.5, beta: 0 });

    expect(fast).toBeLessThan(slow);
    expect(fast).toBeGreaterThan(0);
    expect(Number.isFinite(slow)).toBe(true);
  });

  it('relaxes as the input speeds up, thanks to the beta term', () => {
    const withBeta = new OneEuroFilter({ minCutoff: 1, beta: 5 });
    const withoutBeta = new OneEuroFilter({ minCutoff: 1, beta: 0 });
    withBeta.filter(0, 0);
    withoutBeta.filter(0, 0);

    let a = 0;
    let b = 0;
    for (let i = 1; i <= 12; i += 1) {
      a = withBeta.filter(i * 0.1, i * DT);
      b = withoutBeta.filter(i * 0.1, i * DT);
    }
    // A fast ramp should be tracked more closely once beta opens the cutoff up.
    expect(a).toBeGreaterThan(b);
  });

  it('ignores non-finite input and keeps its previous value', () => {
    const filter = new OneEuroFilter();
    filter.filter(0.5, 0);
    const settled = filter.filter(0.5, DT);

    expect(filter.filter(Number.NaN, 2 * DT)).toBe(settled);
    expect(filter.filter(Number.POSITIVE_INFINITY, 3 * DT)).toBe(settled);
    expect(filter.current).toBe(settled);
    // Recovers cleanly once real data returns.
    expect(Number.isFinite(filter.filter(0.6, 4 * DT))).toBe(true);
  });

  it('survives zero, negative and absurd time deltas', () => {
    const filter = new OneEuroFilter();
    filter.filter(0, 0);

    for (const t of [0, -5, 0, 1e9, 1e9, 1e9 + DT]) {
      const value = filter.filter(1, t);
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
    expect(Number.isFinite(filter.velocity)).toBe(true);
  });

  it('snaps to a value without ramping and can be reset', () => {
    const filter = new OneEuroFilter();
    feed(filter, 0.2, 5);

    filter.snapTo(0.9, 10);
    expect(filter.current).toBe(0.9);
    expect(filter.velocity).toBe(0);
    // The next sample continues from the snapped value, not from the old one.
    expect(filter.filter(0.9, 10 + DT)).toBeCloseTo(0.9, 12);

    filter.reset();
    expect(filter.isInitialized).toBe(false);
    expect(filter.current).toBe(0);
    expect(filter.filter(-2, 20)).toBe(-2);
  });

  it('applies a configuration change to subsequent samples', () => {
    const filter = new OneEuroFilter({ minCutoff: 0.2, beta: 0 });
    filter.filter(0, 0);
    const slowStep = filter.filter(1, DT);

    const other = new OneEuroFilter({ minCutoff: 0.2, beta: 0 });
    other.filter(0, 0);
    other.setConfig({ minCutoff: 20 });
    expect(other.filter(1, DT)).toBeGreaterThan(slowStep);
  });
});

describe('smoothing slider', () => {
  it('spans raw to heavily smoothed, with the default in between', () => {
    const raw = configFromSmoothingAmount(0);
    const smooth = configFromSmoothingAmount(1);

    expect(raw.minCutoff).toBeGreaterThan(smooth.minCutoff);
    expect(raw.beta).toBeGreaterThan(smooth.beta);
    // Some velocity adaptation survives at both extremes.
    expect(smooth.beta).toBeGreaterThan(0);
    expect(configFromSmoothingAmount(0.5).minCutoff).toBeGreaterThan(smooth.minCutoff);
    expect(configFromSmoothingAmount(0.5).minCutoff).toBeLessThan(raw.minCutoff);
  });

  it('clamps the slider to 0..1', () => {
    expect(configFromSmoothingAmount(-4)).toEqual(configFromSmoothingAmount(0));
    expect(configFromSmoothingAmount(9)).toEqual(configFromSmoothingAmount(1));
  });

  it('measurably lags more at 1 than at 0 on the same step', () => {
    const rawFrames = settlingFrames(configFromSmoothingAmount(0));
    const smoothFrames = settlingFrames(configFromSmoothingAmount(1));

    expect(rawFrames).toBeLessThan(smoothFrames);
    // The default sits between the two extremes.
    const defaultFrames = settlingFrames(configFromSmoothingAmount(0.35));
    expect(defaultFrames).toBeGreaterThanOrEqual(rawFrames);
    expect(defaultFrames).toBeLessThanOrEqual(smoothFrames);
    expect(DEFAULT_ONE_EURO.minCutoff).toBeGreaterThan(0);
  });
});

describe('Vector3Smoother', () => {
  it('filters all three axes independently and reports velocity', () => {
    const smoother = new Vector3Smoother({ minCutoff: 2, beta: 0 });
    smoother.update(0, 0, 0, 0);
    for (let i = 1; i <= 60; i += 1) smoother.update(1, -2, 0.5, i * DT);

    expect(smoother.value.x).toBeCloseTo(1, 4);
    expect(smoother.value.y).toBeCloseTo(-2, 4);
    expect(smoother.value.z).toBeCloseTo(0.5, 4);
    expect(smoother.isInitialized).toBe(true);

    // Velocity has the sign of the motion on each axis.
    const moving = new Vector3Smoother({ minCutoff: 2, beta: 0 });
    moving.update(0, 0, 0, 0);
    for (let i = 1; i <= 10; i += 1) moving.update(i * 0.05, -i * 0.05, 0, i * DT);
    expect(moving.velocity.x).toBeGreaterThan(0);
    expect(moving.velocity.y).toBeLessThan(0);
    expect(moving.velocity.z).toBeCloseTo(0, 9);
  });

  it('snaps without ramping and clears velocity', () => {
    const smoother = new Vector3Smoother();
    smoother.update(0, 0, 0, 0);
    for (let i = 1; i <= 10; i += 1) smoother.update(1, 1, 1, i * DT);
    expect(smoother.velocity.x).not.toBe(0);

    smoother.snapTo(-0.25, 0.75, 3, 1);
    expect(smoother.value).toEqual({ x: -0.25, y: 0.75, z: 3 });
    expect(smoother.velocity).toEqual({ x: 0, y: 0, z: 0 });
    // The very next update starts from the snapped position rather than ramping in.
    smoother.update(-0.25, 0.75, 3, 1 + DT);
    expect(smoother.value.x).toBeCloseTo(-0.25, 12);
  });

  it('reset returns it to the uninitialised state', () => {
    const smoother = new Vector3Smoother();
    smoother.update(5, 5, 5, 0);
    smoother.reset();

    expect(smoother.isInitialized).toBe(false);
    expect(smoother.value).toEqual({ x: 0, y: 0, z: 0 });
    expect(smoother.update(2, 3, 4, 1)).toEqual({ x: 2, y: 3, z: 4 });
  });
});
