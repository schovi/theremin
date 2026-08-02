import { describe, it, expect } from 'vitest';

import { PerformanceMonitor, RateCounter } from '../../diagnostics/PerformanceMonitor';

const FRAME_60 = 1000 / 60;

describe('RateCounter', () => {
  it('reports nothing until it has seen two ticks', () => {
    const counter = new RateCounter();
    expect(counter.tick(1000)).toBe(0);
    expect(counter.rate).toBe(0);
    expect(counter.tick(1000 + FRAME_60)).toBeCloseTo(60, 9);
  });

  it('treats a tick at exactly zero as the first tick, not as an interval', () => {
    // `lastTick === 0` doubles as the "never ticked" sentinel, so a frame stamped 0 only
    // primes the counter. `performance.now()` never actually returns 0 for a rendered frame.
    const counter = new RateCounter();
    expect(counter.tick(0)).toBe(0);
    expect(counter.tick(16)).toBe(0);
    expect(counter.tick(32)).toBeCloseTo(1000 / 16, 6);
  });

  it('converges on 60 Hz for a steady 16.67 ms frame time', () => {
    const counter = new RateCounter();
    let t = 1000;
    // Start with one badly wrong interval so convergence is actually exercised.
    counter.tick(t);
    t += 250;
    counter.tick(t);
    expect(counter.rate).toBeCloseTo(4, 6);

    for (let i = 0; i < 200; i += 1) {
      t += FRAME_60;
      counter.tick(t);
    }
    expect(counter.rate).toBeCloseTo(60, 3);
  });

  it('ignores absurd gaps and non-advancing timestamps', () => {
    const counter = new RateCounter();
    let t = 0;
    for (let i = 0; i < 40; i += 1) {
      t += FRAME_60;
      counter.tick(t);
    }
    const settled = counter.rate;
    expect(settled).toBeCloseTo(60, 6);

    // A five-second stall (tab in the background) must not drag the average down.
    expect(counter.tick(t + 5000)).toBe(settled);
    expect(counter.rate).toBe(settled);
    // Neither must a repeated or backwards timestamp.
    expect(counter.tick(t + 5000)).toBe(settled);
    expect(counter.tick(t + 4000)).toBe(settled);
    expect(counter.rate).toBe(settled);
  });

  it('decays to zero once it has been idle', () => {
    const counter = new RateCounter();
    let t = 0;
    for (let i = 0; i < 20; i += 1) {
      t += FRAME_60;
      counter.tick(t);
    }
    expect(counter.rate).toBeGreaterThan(0);

    // An explicit idle window, so the test does not depend on the tuned default.
    counter.decay(t + 900, 1000);
    expect(counter.rate).toBeGreaterThan(0);
    counter.decay(t + 1001, 1000);
    expect(counter.rate).toBe(0);

    // And it starts cleanly afterwards.
    expect(counter.tick(t + 2000)).toBe(0);
    expect(counter.tick(t + 2000 + FRAME_60)).toBeCloseTo(60, 9);
  });

  it('leaves a live counter alone but zeroes one that has clearly stalled', () => {
    const counter = new RateCounter();
    let t = 1000;
    for (let i = 0; i < 20; i += 1) {
      t += FRAME_60;
      counter.tick(t);
    }

    // A single missed frame must never blank the readout...
    counter.decay(t + FRAME_60);
    expect(counter.rate).toBeCloseTo(60, 6);
    // ...but several seconds of silence must.
    counter.decay(t + 10_000);
    expect(counter.rate).toBe(0);
  });

  it('resets to a pristine state', () => {
    const counter = new RateCounter();
    counter.tick(0);
    counter.tick(FRAME_60);
    counter.reset();

    expect(counter.rate).toBe(0);
    expect(counter.tick(1000)).toBe(0);
  });
});

describe('PerformanceMonitor', () => {
  it('tracks render and inference rates separately', () => {
    const monitor = new PerformanceMonitor();
    let t = 0;
    for (let i = 0; i < 120; i += 1) {
      t += FRAME_60;
      monitor.onRender(t);
      // Inference at half the render rate, with a stable 12 ms cost.
      if (i % 2 === 0) monitor.onInference(t, 12);
    }

    expect(monitor.renderFps).toBeCloseTo(60, 1);
    expect(monitor.inferenceFps).toBeCloseTo(30, 1);
    expect(monitor.inferenceMs).toBeCloseTo(12, 6);
    expect(monitor.droppedFrames).toBe(0);
  });

  it('counts dropped frames for long render gaps and caps the penalty', () => {
    const monitor = new PerformanceMonitor();
    monitor.onRender(1000);
    monitor.onRender(1016.7);
    expect(monitor.droppedFrames).toBe(0);

    // 100 ms is roughly six display intervals, so five were missed.
    monitor.onRender(1116.7);
    expect(monitor.droppedFrames).toBe(5);

    // A one-second stall is capped rather than reported as sixty lost frames.
    monitor.onRender(2116.7);
    expect(monitor.droppedFrames).toBe(15);
  });

  it('lets a stale inference rate decay while the render loop keeps running', () => {
    const monitor = new PerformanceMonitor();
    let t = 0;
    for (let i = 0; i < 40; i += 1) {
      t += FRAME_60;
      monitor.onRender(t);
      monitor.onInference(t, 9);
    }
    expect(monitor.inferenceFps).toBeGreaterThan(0);

    monitor.decay(t + 10_000);
    expect(monitor.inferenceFps).toBe(0);
    // Render accounting is untouched by inference decay.
    expect(monitor.renderFps).toBeGreaterThan(0);
  });

  it('clears every counter on reset', () => {
    const monitor = new PerformanceMonitor();
    monitor.onRender(1000);
    monitor.onRender(1200);
    monitor.onInference(1000, 20);
    monitor.onInference(1050, 20);
    expect(monitor.droppedFrames).toBeGreaterThan(0);

    monitor.reset();
    expect(monitor.droppedFrames).toBe(0);
    expect(monitor.renderFps).toBe(0);
    expect(monitor.inferenceFps).toBe(0);
    expect(monitor.inferenceMs).toBe(0);

    // The next render must not be counted as a drop relative to the pre-reset timestamp.
    monitor.onRender(10_000);
    expect(monitor.droppedFrames).toBe(0);
  });
});
