import { describe, it, expect } from 'vitest';

import { DEFAULT_SETTINGS } from '../../app/settings';
import type { Settings } from '../../app/settings';
import { MAX_OUTPUT_GAIN } from '../../audio/volumeMapping';
import { VideoCoordinateMapper } from '../../camera/videoCoordinates';
import { ThereminController } from '../../interaction/ThereminController';
import type { ControlOutput } from '../../interaction/ThereminController';
import type { SyntheticHandOptions } from '../../tracking/syntheticHands';
import type { Point2 } from '../../tracking/types';
import {
  cents,
  handAtScreenPalm,
  maxStep,
  runControlSequence,
  stdDev,
  withJitter,
} from '../helpers/handSequences';
import type { FrameSpec, HandShape } from '../helpers/handSequences';

function makeMapper(): VideoCoordinateMapper {
  const mapper = new VideoCoordinateMapper();
  mapper.update({
    frameWidth: 640,
    frameHeight: 480,
    displayWidth: 640,
    displayHeight: 480,
    objectFit: 'cover',
    mirrored: false,
    rotation: 0,
  });
  return mapper;
}

const anchors = new ThereminController().anchors;
const PITCH_ANCHOR: Point2 = { ...anchors.pitch };
const VOLUME_ANCHOR: Point2 = { ...anchors.volume };

const SETTINGS: Settings = { ...DEFAULT_SETTINGS };
/** Gain with both controls wide open: 1^2 * masterVolume * ceiling. */
const FULL_GAIN = DEFAULT_SETTINGS.masterVolume * MAX_OUTPUT_GAIN;

const mapper = makeMapper();

/** A hand whose palm sits `(dx, dy)` screen units from an anchor. */
function near(anchor: Point2, dx: number, dy: number, shape: HandShape = {}): SyntheticHandOptions {
  return handAtScreenPalm(mapper, anchor.x + dx, anchor.y + dy, shape);
}

/** `frames` identical frames at `hz`, starting at `startT`. */
function hold(hands: SyntheticHandOptions[], frames: number, startT = 0, hz = 60): FrameSpec[] {
  const out: FrameSpec[] = [];
  for (let i = 0; i < frames; i += 1) {
    out.push({ t: startT + (i * 1000) / hz, hands: hands.map((hand) => ({ ...hand })) });
  }
  return out;
}

function run(frames: FrameSpec[], settings: Settings = SETTINGS): ControlOutput[] {
  return runControlSequence(frames, settings, makeMapper());
}

function last(frames: ControlOutput[]): ControlOutput {
  return frames[frames.length - 1]!;
}

/** Both hands parked in comfortable, unambiguous positions. */
const LOUD_PAIR = [near(PITCH_ANCHOR, 0, -0.1), near(VOLUME_ANCHOR, 0, 0.5)];

describe('anchor layout', () => {
  it('separates the pitch and volume anchors horizontally', () => {
    expect(PITCH_ANCHOR.x).toBeGreaterThan(VOLUME_ANCHOR.x);
    expect(
      Math.hypot(PITCH_ANCHOR.x - VOLUME_ANCHOR.x, PITCH_ANCHOR.y - VOLUME_ANCHOR.y),
    ).toBeGreaterThan(DEFAULT_SETTINGS.pitchRange.near);
  });
});

describe('distance to pitch', () => {
  it('plays the top of the range at the calibrated near distance', () => {
    const state = last(run(hold(LOUD_PAIR, 20)));

    expect(state.pitchDistance).toBeCloseTo(DEFAULT_SETTINGS.pitchRange.near, 9);
    expect(state.pitchNormalized).toBeCloseTo(1, 9);
    expect(state.frequency).toBeCloseTo(DEFAULT_SETTINGS.maxFrequency, 6);
    expect(state.note.name).toBe('A6');
  });

  it('plays the bottom of the range at the calibrated far distance', () => {
    const state = last(run(hold([near(PITCH_ANCHOR, 0, -0.55), near(VOLUME_ANCHOR, 0, 0.5)], 20)));

    expect(state.pitchDistance).toBeCloseTo(DEFAULT_SETTINGS.pitchRange.far, 9);
    expect(state.pitchNormalized).toBeCloseTo(0, 9);
    expect(state.frequency).toBeCloseTo(DEFAULT_SETTINGS.minFrequency, 6);
  });

  it('reverses when invertPitch is set', () => {
    const plain = last(run(hold([near(PITCH_ANCHOR, 0, -0.25), near(VOLUME_ANCHOR, 0, 0.3)], 15)));
    const inverted = last(
      run(hold([near(PITCH_ANCHOR, 0, -0.25), near(VOLUME_ANCHOR, 0, 0.3)], 15), {
        ...SETTINGS,
        invertPitch: true,
      }),
    );

    expect(plain.pitchNormalized).toBeCloseTo(2 / 3, 9);
    expect(inverted.pitchNormalized).toBeCloseTo(1 - plain.pitchNormalized, 9);
    expect(inverted.frequency).toBeLessThan(plain.frequency);
  });
});

describe('distance to volume', () => {
  it('is loud with the hand far from the loop and silent right at it', () => {
    const loud = last(run(hold(LOUD_PAIR, 20)));
    expect(loud.volumeDistance).toBeCloseTo(DEFAULT_SETTINGS.volumeRange.far, 9);
    expect(loud.volumeNormalized).toBeCloseTo(1, 9);
    expect(loud.gain).toBeCloseTo(FULL_GAIN, 9);

    const quiet = last(run(hold([near(PITCH_ANCHOR, 0, -0.1), near(VOLUME_ANCHOR, 0, 0.08)], 20)));
    expect(quiet.volumeDistance).toBeCloseTo(DEFAULT_SETTINGS.volumeRange.near, 9);
    expect(quiet.volumeNormalized).toBe(0);
    expect(quiet.gain).toBe(0);
    // The pitch is still live even though nothing is audible.
    expect(quiet.frequency).toBeCloseTo(DEFAULT_SETTINGS.maxFrequency, 6);
  });

  it('reverses when invertVolume is set', () => {
    const frames = hold([near(PITCH_ANCHOR, 0, -0.25), near(VOLUME_ANCHOR, 0, 0.3)], 15);
    const plain = last(run(frames));
    const inverted = last(run(frames, { ...SETTINGS, invertVolume: true }));

    expect(plain.volumeNormalized).toBeCloseTo(22 / 42, 9);
    expect(inverted.volumeNormalized).toBeCloseTo(1 - plain.volumeNormalized, 9);
    expect(inverted.gain).toBeLessThan(plain.gain);
  });

  it('mutes the output but keeps the pitch readout live', () => {
    const state = last(run(hold(LOUD_PAIR, 15), { ...SETTINGS, muted: true }));

    expect(state.gain).toBe(0);
    expect(state.volumeNormalized).toBeCloseTo(1, 9);
    expect(state.frequency).toBeCloseTo(DEFAULT_SETTINGS.maxFrequency, 6);
    expect(state.note.name).toBe('A6');
  });
});

describe('role assignment', () => {
  it('gives pitch to whichever hand is nearer the pitch antenna', () => {
    const straight = last(
      run(hold([near(PITCH_ANCHOR, 0, -0.1), near(VOLUME_ANCHOR, 0, 0.3)], 10)),
    );
    expect(straight.pitchHandId).toBe('hand-1');
    expect(straight.volumeHandId).toBe('hand-2');

    // Same detection order, positions exchanged: the roles must follow the positions.
    const swapped = last(run(hold([near(VOLUME_ANCHOR, 0, 0.3), near(PITCH_ANCHOR, 0, -0.1)], 10)));
    expect(swapped.pitchHandId).toBe('hand-2');
    expect(swapped.volumeHandId).toBe('hand-1');
  });

  it('exchanges the roles when swapHands is set', () => {
    const frames = hold([near(PITCH_ANCHOR, 0, -0.1), near(VOLUME_ANCHOR, 0, 0.3)], 10);
    const plain = last(run(frames));
    const swapped = last(run(frames, { ...SETTINGS, swapHands: true }));

    expect(swapped.pitchHandId).toBe(plain.volumeHandId);
    expect(swapped.volumeHandId).toBe(plain.pitchHandId);
    // The hand by the volume loop is now driving pitch, so the note changes.
    expect(swapped.frequency).not.toBeCloseTo(plain.frequency, 3);
  });

  it('keeps its assignment when the hands cross over', () => {
    const frames: FrameSpec[] = [
      ...hold([near(PITCH_ANCHOR, 0, -0.1), near(VOLUME_ANCHOR, 0, 0.3)], 10, 0, 30),
    ];
    const startA = { x: PITCH_ANCHOR.x, y: PITCH_ANCHOR.y - 0.1 };
    const startB = { x: VOLUME_ANCHOR.x, y: VOLUME_ANCHOR.y + 0.3 };
    for (let i = 0; i < 20; i += 1) {
      const u = i / 19;
      frames.push({
        t: ((10 + i) * 1000) / 30,
        hands: [
          handAtScreenPalm(
            mapper,
            startA.x + (startB.x - startA.x) * u,
            startA.y + (startB.y - startA.y) * u,
          ),
          handAtScreenPalm(
            mapper,
            startB.x + (startA.x - startB.x) * u,
            startB.y + (startA.y - startB.y) * u,
          ),
        ],
      });
    }
    const states = run(frames);

    expect(new Set(states.map((state) => state.pitchHandId))).toEqual(new Set(['hand-1']));
    expect(new Set(states.map((state) => state.volumeHandId))).toEqual(new Set(['hand-2']));
    // The instrument keeps sounding throughout — the crossing must not silence it.
    for (const state of states.slice(5)) expect(state.gain).toBeGreaterThan(0);
  });
});

describe('recovering from a wrong assignment', () => {
  /** Two hands that drift from their starting points to each other's, then stay there. */
  function crossAndHold(holdFrames: number): FrameSpec[] {
    const startA = { x: PITCH_ANCHOR.x, y: PITCH_ANCHOR.y - 0.1 };
    const startB = { x: VOLUME_ANCHOR.x, y: VOLUME_ANCHOR.y + 0.3 };
    const frames: FrameSpec[] = [
      ...hold([near(PITCH_ANCHOR, 0, -0.1), near(VOLUME_ANCHOR, 0, 0.3)], 10, 0, 30),
    ];
    for (let i = 0; i < 20; i += 1) {
      const u = i / 19;
      frames.push({
        t: ((10 + i) * 1000) / 30,
        hands: [
          handAtScreenPalm(
            mapper,
            startA.x + (startB.x - startA.x) * u,
            startA.y + (startB.y - startA.y) * u,
          ),
          handAtScreenPalm(
            mapper,
            startB.x + (startA.x - startB.x) * u,
            startB.y + (startA.y - startB.y) * u,
          ),
        ],
      });
    }
    const crossed = [
      handAtScreenPalm(mapper, startB.x, startB.y),
      handAtScreenPalm(mapper, startA.x, startA.y),
    ];
    frames.push(...hold(crossed, holdFrames, (30 * 1000) / 30, 30));
    return frames;
  }

  it('exchanges the roles once the hands stay on the wrong sides', () => {
    // 45 frames at 30 Hz is 1.5 s held crossed, past the 900 ms the safety net waits for.
    const states = run(crossAndHold(45));

    // Nothing has moved yet while the hands are still passing each other.
    expect(states[29]!.pitchHandId).toBe('hand-1');
    expect(last(states).pitchHandId).toBe('hand-2');
    expect(last(states).volumeHandId).toBe('hand-1');
    // It happens exactly once, and it is announced.
    expect(states.filter((state) => state.rolesReanchored)).toHaveLength(1);
    // The instrument keeps sounding throughout: this is a re-label, not a restart.
    for (const state of states.slice(5)) expect(state.gain).toBeGreaterThan(0);
  });

  it('leaves the roles alone for a crossing the player passes straight through', () => {
    // 12 frames at 30 Hz is 400 ms on the wrong sides — a gesture, not a mistake.
    const states = run(crossAndHold(12));

    expect(last(states).pitchHandId).toBe('hand-1');
    expect(states.some((state) => state.rolesReanchored)).toBe(false);
  });

  it('gives a hand that leaves and comes back the role belonging to its side', () => {
    const gapStart = (20 * 1000) / 60;
    // 60 frames at 60 Hz with only one hand: well past the 700 ms identity timeout, so the
    // pitch hand comes back as a brand new track with no history to inherit.
    const returnStart = gapStart + (60 * 1000) / 60;
    const states = run([
      ...hold(LOUD_PAIR, 20),
      ...hold([near(VOLUME_ANCHOR, 0, 0.5)], 60, gapStart),
      ...hold(LOUD_PAIR, 20, returnStart),
    ]);

    const before = states[19]!;
    const after = last(states);
    expect(after.pitchHandId).not.toBe(before.pitchHandId);
    expect(after.volumeHandId).toBe(before.volumeHandId);
    // Different identity, same job, same note.
    expect(after.frequency).toBeCloseTo(before.frequency, 6);
    expect(after.gain).toBeCloseTo(before.gain, 9);
  });
});

describe('vibrato', () => {
  const openPair = [near(PITCH_ANCHOR, 0, -0.1, { curl: 0 }), near(VOLUME_ANCHOR, 0, 0.5)];
  const fistPair = [near(PITCH_ANCHOR, 0, -0.1, { curl: 1 }), near(VOLUME_ANCHOR, 0, 0.5)];

  it('follows the pitch hand when the mode is gestural', () => {
    expect(last(run(hold(openPair, 20))).vibratoAmount).toBeGreaterThan(0.95);
    expect(last(run(hold(fistPair, 20))).vibratoAmount).toBe(0);
  });

  it('ignores the hand for the fixed presets', () => {
    for (const [mode, expected] of [
      ['off', 0],
      ['gentle', 0.42],
      ['rich', 1],
    ] as const) {
      const settings: Settings = { ...SETTINGS, vibratoMode: mode };
      expect(last(run(hold(openPair, 20), settings)).vibratoAmount).toBe(expected);
      expect(last(run(hold(fistPair, 20), settings)).vibratoAmount).toBe(expected);
    }
  });

  it('holds the last depth while the pitch hand is missing, rather than snapping flat', () => {
    const gapStart = (20 * 1000) / 60;
    const states = run([
      ...hold(openPair, 20),
      ...hold([near(VOLUME_ANCHOR, 0, 0.5)], 10, gapStart),
    ]);

    expect(states[19]!.vibratoAmount).toBeGreaterThan(0.95);
    expect(last(states).vibratoAmount).toBe(states[19]!.vibratoAmount);
  });
});

describe('control point selection', () => {
  it('measures from the index tip instead of the palm when asked', () => {
    const frames = hold([near(PITCH_ANCHOR, 0, -0.2), near(VOLUME_ANCHOR, 0, 0.3)], 10);
    const palm = last(run(frames));
    const tip = last(run(frames, { ...SETTINGS, controlPoint: 'indexTip' }));

    expect(palm.pitchDistance).toBeCloseTo(0.2, 9);
    expect(tip.pitchDistance).not.toBeCloseTo(palm.pitchDistance!, 3);
    expect(Math.abs(tip.pitchDistance! - palm.pitchDistance!)).toBeGreaterThan(0.05);
    expect(tip.frequency).not.toBeCloseTo(palm.frequency, 2);
  });
});

describe('losing a hand', () => {
  const lastLiveT = (20 - 1) * (1000 / 60);

  it('holds the gain for the grace period, then fades to exactly zero at hold + fade', () => {
    // Explicit offsets from the last sighting so the hold/fade boundaries are hit exactly.
    const offsets = [16, 80, 159, 160, 161, 200, 260, 340, 419, 420, 460, 600];
    const frames: FrameSpec[] = [
      ...hold(LOUD_PAIR, 20),
      ...offsets.map((offset) => ({
        t: lastLiveT + offset,
        hands: [near(PITCH_ANCHOR, 0, -0.1)],
      })),
    ];
    const states = run(frames);
    const tail = states.slice(20);
    const byOffset = new Map(offsets.map((offset, index) => [offset, tail[index]!]));

    expect(states[19]!.gain).toBeCloseTo(FULL_GAIN, 9);
    for (const offset of [16, 80, 159, 160]) {
      expect(byOffset.get(offset)!.gain).toBeCloseTo(FULL_GAIN, 9);
    }
    expect(byOffset.get(161)!.gain).toBeLessThan(FULL_GAIN);
    expect(byOffset.get(419)!.gain).toBeGreaterThan(0);
    expect(byOffset.get(420)!.gain).toBe(0);
    expect(byOffset.get(460)!.gain).toBe(0);
    expect(byOffset.get(600)!.gain).toBe(0);
    expect(byOffset.get(600)!.volumePresent).toBe(false);
  });

  it('fades smoothly enough that no single frame can click', () => {
    const frames: FrameSpec[] = [
      ...hold(LOUD_PAIR, 20),
      ...hold([near(PITCH_ANCHOR, 0, -0.1)], 40, lastLiveT + 1000 / 60),
    ];
    const gains = run(frames).map((state) => state.gain);
    // From the last frame the hand was seen on, through the whole hold + fade.
    const fade = gains.slice(19);

    // Monotone: the envelope only ever falls once the hand is gone.
    for (let i = 1; i < fade.length; i += 1)
      expect(fade[i]!).toBeLessThanOrEqual(fade[i - 1]! + 1e-12);
    expect(fade[0]).toBeCloseTo(FULL_GAIN, 9);
    expect(fade[fade.length - 1]).toBe(0);

    // The fade spans 260 ms, so at 60 Hz the largest possible step is roughly
    // 2 * FULL_GAIN * (16.7 / 260) = 0.076. A click (snapping straight to silence) would be
    // a single step of FULL_GAIN = 0.595, nearly eight times larger.
    expect(maxStep(fade)).toBeLessThan(0.09);
    expect(maxStep(fade)).toBeLessThan(FULL_GAIN / 5);
    // ...and it really did take many frames to get there.
    expect(fade.filter((gain) => gain > 0 && gain < FULL_GAIN).length).toBeGreaterThan(10);
  });

  it('fades to silence when the pitch hand goes, without letting the note jump', () => {
    const sweepFrames: FrameSpec[] = [];
    for (let i = 0; i < 40; i += 1) {
      const u = i / 39;
      sweepFrames.push({
        t: (i * 1000) / 60,
        hands: [near(PITCH_ANCHOR, 0, -0.1 - 0.35 * u), near(VOLUME_ANCHOR, 0, 0.5)],
      });
    }
    const tailStart = sweepFrames[39]!.t + 1000 / 60;
    const states = run([...sweepFrames, ...hold([near(VOLUME_ANCHOR, 0, 0.5)], 40, tailStart)]);
    const frequencies = states.map((state) => state.frequency);

    let worstLive = 0;
    for (let i = 1; i < 40; i += 1)
      worstLive = Math.max(worstLive, Math.abs(cents(frequencies[i]!, frequencies[i - 1]!)));
    let worstAfter = 0;
    for (let i = 40; i < frequencies.length; i += 1) {
      worstAfter = Math.max(worstAfter, Math.abs(cents(frequencies[i]!, frequencies[i - 1]!)));
    }

    expect(worstLive).toBeGreaterThan(0);
    // The held frequency must not lurch when the hand vanishes; it simply stops moving.
    expect(worstAfter).toBeLessThan(worstLive);
    expect(worstAfter).toBeLessThan(1);
    expect(states[39]!.gain).toBeCloseTo(FULL_GAIN, 9);
    expect(last(states).gain).toBe(0);
    expect(last(states).pitchPresent).toBe(false);
  });

  it('ramps back up over roughly the attack time when the hand returns', () => {
    const gapStart = (20 - 1) * (1000 / 60) + 1000 / 60;
    const returnStart = gapStart + (30 * 1000) / 60;
    const states = run([
      ...hold(LOUD_PAIR, 20),
      ...hold([near(PITCH_ANCHOR, 0, -0.1)], 30, gapStart),
      ...hold(LOUD_PAIR, 20, returnStart),
    ]);

    expect(states[49]!.gain).toBe(0);
    const ramp = states.slice(50, 58).map((state) => state.gain);
    expect(ramp[0]!).toBeGreaterThan(0);
    // Not a snap: the return is spread over several frames, monotonically.
    for (let i = 1; i < ramp.length; i += 1) expect(ramp[i]!).toBeGreaterThanOrEqual(ramp[i - 1]!);
    expect(ramp[4]!).toBeLessThan(FULL_GAIN);
    // attackMs is 130, so ~8 frames at 60 Hz.
    expect(ramp[7]!).toBeCloseTo(FULL_GAIN, 9);

    // No single frame moves the amplitude by more than a fifth of full scale. That bound is
    // what makes the ramp click-free in practice: ThereminAudioEngine feeds every gain change
    // through setTargetAtTime with a 20 ms time constant, which turns a step of this size into
    // an inaudible ~60 ms glide. A tighter controller-side bound would only cost attack
    // latency without changing what is heard.
    let worstStep = ramp[0]!;
    for (let i = 1; i < ramp.length; i += 1)
      worstStep = Math.max(worstStep, ramp[i]! - ramp[i - 1]!);
    expect(worstStep).toBeLessThan(FULL_GAIN * 0.2);
  });

  it('is silent and safe when no hand has ever been seen', () => {
    const states = run([
      { t: 0, hands: [] },
      { t: 16, hands: [] },
      { t: 33, hands: [] },
    ]);

    for (const state of states) {
      expect(state.gain).toBe(0);
      expect(state.handCount).toBe(0);
      expect(state.pitchHandId).toBeNull();
      expect(state.volumeHandId).toBeNull();
      expect(state.pitchPresent).toBe(false);
      expect(Number.isFinite(state.frequency)).toBe(true);
    }
  });
});

describe('robustness to landmark jitter', () => {
  it('keeps the pitch steady when the detection wobbles', () => {
    const steadyFrames = hold([near(PITCH_ANCHOR, 0, -0.3), near(VOLUME_ANCHOR, 0, 0.5)], 120);
    const jittered = withJitter(steadyFrames, 0.004, 99);

    const steady = run(steadyFrames).slice(20);
    const wobbly = run(jittered).slice(20);
    const reference = steady[0]!.frequency;

    // Baseline: a perfectly still hand produces a perfectly still note.
    expect(stdDev(steady.map((state) => cents(state.frequency, reference)))).toBeLessThan(1e-9);

    // With +-0.004 of image-space jitter (roughly what MediaPipe produces on a still hand)
    // the measured spread is about 10 cents. 25 cents - a quarter of a semitone - is the
    // point at which a sustained note starts to sound unstable, so that is the ceiling.
    const spread = stdDev(wobbly.map((state) => cents(state.frequency, reference)));
    expect(spread).toBeGreaterThan(0);
    expect(spread).toBeLessThan(25);

    // The gain must not chatter either.
    expect(maxStep(wobbly.map((state) => state.gain))).toBeLessThan(0.01);
    for (const state of wobbly) expect(state.gain).toBeGreaterThan(0);
  });
});
