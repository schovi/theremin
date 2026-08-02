/**
 * Deterministic landmark-sequence generators for the unit suite.
 *
 * Everything here is a *prerecorded* control input: a list of frames, each with an explicit
 * timestamp and a list of synthetic hands. That lets the whole control chain (coordinates ->
 * identity -> smoothing -> mapping) be replayed exactly, with no camera, no wall clock and
 * no randomness beyond a seeded PRNG.
 */

import type { Settings } from '../../app/settings';
import type { FrameRotation, VideoCoordinateMapper } from '../../camera/videoCoordinates';
import { ThereminController } from '../../interaction/ThereminController';
import type { ControlOutput, ControlTimings } from '../../interaction/ThereminController';
import { HandIdentityTracker } from '../../tracking/HandIdentityTracker';
import type { HandIdentityOptions } from '../../tracking/HandIdentityTracker';
import { configFromSmoothingAmount } from '../../tracking/LandmarkSmoother';
import { synthesizeHand, synthesizeHands } from '../../tracking/syntheticHands';
import type { SyntheticHandOptions } from '../../tracking/syntheticHands';
import { PALM_LANDMARKS } from '../../tracking/types';
import type { HandLandmarkSample, Point2, TrackedHand, Vector3 } from '../../tracking/types';

export interface FrameSpec {
  /** `performance.now()`-style timestamp in ms. */
  t: number;
  hands: SyntheticHandOptions[];
}

/** Extra synthetic-hand knobs, minus the position which the caller always supplies. */
export type HandShape = Omit<SyntheticHandOptions, 'x' | 'y'>;

/* -------------------------------------------------------------------------- */
/* Deterministic PRNG                                                          */
/* -------------------------------------------------------------------------- */

/** mulberry32 — tiny, fast, and reproducible. The suite never calls `Math.random`. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* -------------------------------------------------------------------------- */
/* Geometry helpers                                                            */
/* -------------------------------------------------------------------------- */

/** Mean of the five palm landmarks of a sample, in whatever space the sample is in. */
export function palmCentroid(sample: HandLandmarkSample): Point2 {
  let x = 0;
  let y = 0;
  for (const index of PALM_LANDMARKS) {
    const landmark = sample.landmarks[index]!;
    x += landmark.x;
    y += landmark.y;
  }
  return { x: x / PALM_LANDMARKS.length, y: y / PALM_LANDMARKS.length };
}

/** Invert the rotation applied by `rotateNormalized`. */
function unrotateNormalized(x: number, y: number, rotation: FrameRotation): Point2 {
  switch (rotation) {
    case 90:
      return { x: y, y: 1 - x };
    case 180:
      return { x: 1 - x, y: 1 - y };
    case 270:
      return { x: 1 - y, y: x };
    default:
      return { x, y };
  }
}

/** Exact inverse of `VideoCoordinateMapper.toScreen`. */
export function screenToImage(mapper: VideoCoordinateMapper, sx: number, sy: number): Point2 {
  const t = mapper.transform;
  let dx = sx / t.aspect + 0.5;
  const dy = 0.5 - sy;
  if (t.mirrored) dx = 1 - dx;
  const px = dx * t.displayWidth;
  const py = dy * t.displayHeight;
  const ox = (px - t.offsetX) / (t.orientedWidth * t.scale);
  const oy = (py - t.offsetY) / (t.orientedHeight * t.scale);
  return unrotateNormalized(ox, oy, t.rotation);
}

/** Synthetic-hand options placing the *palm centroid* exactly on an image-space point. */
export function handAtImagePalm(x: number, y: number, shape: HandShape = {}): SyntheticHandOptions {
  const probe = synthesizeHand({ ...shape, x: 0, y: 0 });
  const centre = palmCentroid(probe);
  return { ...shape, x: x - centre.x, y: y - centre.y };
}

/** Synthetic-hand options placing the palm centroid exactly on a screen-space point. */
export function handAtScreenPalm(
  mapper: VideoCoordinateMapper,
  sx: number,
  sy: number,
  shape: HandShape = {},
): SyntheticHandOptions {
  const image = screenToImage(mapper, sx, sy);
  return handAtImagePalm(image.x, image.y, shape);
}

/* -------------------------------------------------------------------------- */
/* Sequence builders                                                           */
/* -------------------------------------------------------------------------- */

export interface SweepOptions {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Number of frames, inclusive of both endpoints. */
  frames: number;
  hz?: number;
  startT?: number;
  shape?: HandShape;
}

/** Linear sweep of one hand's palm from (x0,y0) to (x1,y1), in image-normalized space. */
export function sweep(options: SweepOptions): FrameSpec[] {
  const hz = options.hz ?? 60;
  const startT = options.startT ?? 0;
  const step = 1000 / hz;
  const last = Math.max(1, options.frames - 1);
  const out: FrameSpec[] = [];
  for (let i = 0; i < options.frames; i += 1) {
    const u = i / last;
    out.push({
      t: startT + i * step,
      hands: [
        handAtImagePalm(
          options.x0 + (options.x1 - options.x0) * u,
          options.y0 + (options.y1 - options.y0) * u,
          options.shape ?? {},
        ),
      ],
    });
  }
  return out;
}

/** Two static hands held at fixed image-space palm positions. */
export function twoHands(
  left: Point2,
  right: Point2,
  startT = 0,
  frames = 1,
  hz = 60,
): FrameSpec[] {
  const step = 1000 / hz;
  const out: FrameSpec[] = [];
  for (let i = 0; i < frames; i += 1) {
    out.push({
      t: startT + i * step,
      hands: [handAtImagePalm(left.x, left.y), handAtImagePalm(right.x, right.y)],
    });
  }
  return out;
}

/** A single static hand held at a fixed image-space palm position. */
export function staticHand(
  position: Point2,
  frames: number,
  startT = 0,
  hz = 60,
  shape: HandShape = {},
): FrameSpec[] {
  return sweep({
    x0: position.x,
    y0: position.y,
    x1: position.x,
    y1: position.y,
    frames,
    hz,
    startT,
    shape,
  });
}

/** Insert a dropout: `count` frames from `fromFrame` where `handIndex` is absent. */
export function withDropout(
  frames: FrameSpec[],
  handIndex: number,
  fromFrame: number,
  count: number,
): FrameSpec[] {
  return frames.map((frame, i) => {
    if (i < fromFrame || i >= fromFrame + count) return { t: frame.t, hands: [...frame.hands] };
    return { t: frame.t, hands: frame.hands.filter((_, h) => h !== handIndex) };
  });
}

/** Append `count` hand-free frames after the last frame of `frames`. */
export function withBlankTail(frames: FrameSpec[], count: number, hz = 60): FrameSpec[] {
  const step = 1000 / hz;
  const lastT = frames.length > 0 ? frames[frames.length - 1]!.t : 0;
  const out: FrameSpec[] = frames.map((frame) => ({ t: frame.t, hands: [...frame.hands] }));
  for (let i = 1; i <= count; i += 1) out.push({ t: lastT + i * step, hands: [] });
  return out;
}

/** Bounded uniform jitter on every palm position, from a seeded PRNG. */
export function withJitter(frames: FrameSpec[], amplitude: number, seed = 0x5eed): FrameSpec[] {
  const random = mulberry32(seed);
  return frames.map((frame) => ({
    t: frame.t,
    hands: frame.hands.map((hand) => ({
      ...hand,
      x: hand.x + (random() * 2 - 1) * amplitude,
      y: hand.y + (random() * 2 - 1) * amplitude,
    })),
  }));
}

/** Concatenate sequences, keeping their own timestamps. */
export function concatFrames(...parts: FrameSpec[][]): FrameSpec[] {
  return parts.flat();
}

/* -------------------------------------------------------------------------- */
/* Replay                                                                      */
/* -------------------------------------------------------------------------- */

function cloneVector(v: Vector3): Vector3 {
  return { x: v.x, y: v.y, z: v.z };
}

export function cloneTrackedHand(hand: TrackedHand): TrackedHand {
  return {
    id: hand.id,
    handedness: hand.handedness,
    confidence: hand.confidence,
    palm: cloneVector(hand.palm),
    indexTip: cloneVector(hand.indexTip),
    thumbTip: cloneVector(hand.thumbTip),
    middleTip: cloneVector(hand.middleTip),
    wrist: cloneVector(hand.wrist),
    velocity: cloneVector(hand.velocity),
    visible: hand.visible,
    timestamp: hand.timestamp,
  };
}

export function cloneControlOutput(output: Readonly<ControlOutput>): ControlOutput {
  return { ...output, note: { ...output.note } };
}

export interface TrackingRunOptions {
  identity?: Partial<HandIdentityOptions>;
  tracker?: HandIdentityTracker;
  /** Smoothing slider value (0..1) applied to the identity tracker, as the app does. */
  smoothing?: number;
}

/** Drive a `HandIdentityTracker` over the frames, returning a snapshot per frame. */
export function runTrackingSequence(
  frames: readonly FrameSpec[],
  mapper: VideoCoordinateMapper,
  options: TrackingRunOptions = {},
): TrackedHand[][] {
  const tracker = options.tracker ?? new HandIdentityTracker(options.identity ?? {});
  if (options.smoothing !== undefined) {
    tracker.setSmoothing(configFromSmoothingAmount(options.smoothing));
  }
  const out: TrackedHand[][] = [];
  for (const frame of frames) {
    const samples = synthesizeHands(frame.hands);
    out.push(tracker.update(samples, mapper, frame.t).map(cloneTrackedHand));
  }
  return out;
}

export interface ControlRunOptions extends TrackingRunOptions {
  timings?: Partial<ControlTimings>;
  controller?: ThereminController;
  pitchAnchor?: Point2;
  volumeAnchor?: Point2;
}

/**
 * Drive a `HandIdentityTracker` + `ThereminController` over the frames, returning per-frame
 * `ControlOutput` snapshots (deep copies — the controller reuses one output object).
 */
export function runControlSequence(
  frames: readonly FrameSpec[],
  settings: Readonly<Settings>,
  mapper: VideoCoordinateMapper,
  options: ControlRunOptions = {},
): ControlOutput[] {
  const tracker = options.tracker ?? new HandIdentityTracker(options.identity ?? {});
  if (!options.tracker) {
    tracker.setSmoothing(configFromSmoothingAmount(options.smoothing ?? settings.smoothing));
  }
  const controller =
    options.controller ?? new ThereminController(options.timings ? { timings: options.timings } : {});
  if (options.pitchAnchor && options.volumeAnchor) {
    controller.setAnchors(options.pitchAnchor, options.volumeAnchor);
  }

  const out: ControlOutput[] = [];
  for (const frame of frames) {
    const samples = synthesizeHands(frame.hands);
    const hands = tracker.update(samples, mapper, frame.t);
    out.push(cloneControlOutput(controller.update(hands, settings, frame.t)));
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Small statistics helpers                                                    */
/* -------------------------------------------------------------------------- */

export function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function stdDev(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const m = mean(values);
  const variance = values.reduce((sum, value) => sum + (value - m) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

/** Musical distance between two frequencies, in cents. */
export function cents(a: number, b: number): number {
  return 1200 * Math.log2(a / b);
}

/** Largest absolute step between consecutive samples. */
export function maxStep(values: readonly number[]): number {
  let worst = 0;
  for (let i = 1; i < values.length; i += 1) {
    worst = Math.max(worst, Math.abs(values[i]! - values[i - 1]!));
  }
  return worst;
}
