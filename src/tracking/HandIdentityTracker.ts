/**
 * Turns per-frame MediaPipe detections into identity-stable, smoothed `TrackedHand`s.
 *
 * MediaPipe emits an unordered list each frame with no persistent identity, and its
 * handedness label is unreliable on mirrored previews. Both would make the instrument swap
 * pitch and volume whenever the hands cross or one blinks out. So this module:
 *
 *  1. converts landmarks into screen space through the canonical coordinate pipeline,
 *  2. matches detections to existing tracks by predicted position (with a handedness hint
 *     used only as a tie-breaker),
 *  3. smooths each control point with a One Euro filter,
 *  4. coasts a track through short dropouts before retiring it.
 *
 * At most two hands are tracked, so the assignment problem is solved exactly by comparing
 * the two possible pairings rather than running a general Hungarian solver.
 */

import type { VideoCoordinateMapper } from '../camera/videoCoordinates';
import { Vector3Smoother } from './LandmarkSmoother';
import type { OneEuroConfig } from './LandmarkSmoother';
import type { HandLandmarkSample, Handedness, Point2, TrackedHand, Vector3 } from './types';
import { LANDMARK, PALM_LANDMARKS, createVector3 } from './types';

export interface HandIdentityOptions {
  /**
   * Maximum distance, in screen units, between a prediction and a detection for them to be
   * considered the same hand. 0.45 is a little under half a screen height: generous enough
   * for a fast swipe at 20 Hz inference, tight enough that two hands never steal each other.
   */
  maxMatchDistance: number;
  /** How long an unmatched track is coasted before it is deleted, in ms. */
  trackTimeoutMs: number;
  /** Detections below this handedness score are ignored entirely. */
  minConfidence: number;
  smoothing: Partial<OneEuroConfig>;
}

export const DEFAULT_HAND_IDENTITY_OPTIONS: HandIdentityOptions = {
  maxMatchDistance: 0.45,
  trackTimeoutMs: 700,
  minConfidence: 0.4,
  smoothing: {},
};

/** Landmarks converted to screen space, kept for the debug overlay. */
export interface HandOverlayPoints {
  id: string;
  points: Point2[];
}

interface Observation {
  palm: Vector3;
  indexTip: Vector3;
  thumbTip: Vector3;
  middleTip: Vector3;
  wrist: Vector3;
  handedness: Handedness;
  confidence: number;
  /** Index into the source sample array, used to line up overlay points. */
  sourceIndex: number;
}

class Track {
  readonly id: string;

  handedness: Handedness = 'Unknown';

  confidence = 0;

  lastSeen = 0;

  timestamp = 0;

  visible = false;

  readonly palm = new Vector3Smoother();

  readonly indexTip = new Vector3Smoother();

  readonly thumbTip = new Vector3Smoother();

  readonly middleTip = new Vector3Smoother();

  readonly wrist = new Vector3Smoother();

  /** Reused output object so the render loop never allocates. */
  readonly output: TrackedHand;

  overlay: Point2[] = [];

  /** Index of the detection this track consumed on the current frame, -1 when unmatched. */
  sourceIndex = -1;

  /**
   * Last *raw* observed palm position. Matching predicts from this rather than from the
   * smoothed estimate: the filter deliberately lags, and during a hand crossing that lag is
   * enough for the nearest-neighbour test to pick the wrong detection.
   */
  private rawX = 0;

  private rawY = 0;

  constructor(id: string) {
    this.id = id;
    this.output = {
      id,
      handedness: 'Unknown',
      confidence: 0,
      palm: createVector3(),
      indexTip: createVector3(),
      thumbTip: createVector3(),
      middleTip: createVector3(),
      wrist: createVector3(),
      velocity: createVector3(),
      visible: false,
      timestamp: 0,
    };
  }

  setSmoothing(config: Partial<OneEuroConfig>): void {
    this.palm.setConfig(config);
    this.indexTip.setConfig(config);
    this.thumbTip.setConfig(config);
    this.middleTip.setConfig(config);
    this.wrist.setConfig(config);
  }

  /** Where we expect this hand to be at `timeMs`, given its last measurement and velocity. */
  predict(timeMs: number, out: Point2): Point2 {
    const dt = Math.min(0.25, Math.max(0, (timeMs - this.timestamp) / 1000));
    out.x = this.rawX + this.palm.velocity.x * dt;
    out.y = this.rawY + this.palm.velocity.y * dt;
    return out;
  }

  observe(observation: Observation, timeMs: number): void {
    const t = timeMs / 1000;
    const fresh = !this.palm.isInitialized;
    if (fresh) {
      this.palm.snapTo(observation.palm.x, observation.palm.y, observation.palm.z, t);
      this.indexTip.snapTo(
        observation.indexTip.x,
        observation.indexTip.y,
        observation.indexTip.z,
        t,
      );
      this.thumbTip.snapTo(
        observation.thumbTip.x,
        observation.thumbTip.y,
        observation.thumbTip.z,
        t,
      );
      this.middleTip.snapTo(
        observation.middleTip.x,
        observation.middleTip.y,
        observation.middleTip.z,
        t,
      );
      this.wrist.snapTo(observation.wrist.x, observation.wrist.y, observation.wrist.z, t);
    } else {
      this.palm.update(observation.palm.x, observation.palm.y, observation.palm.z, t);
      this.indexTip.update(
        observation.indexTip.x,
        observation.indexTip.y,
        observation.indexTip.z,
        t,
      );
      this.thumbTip.update(
        observation.thumbTip.x,
        observation.thumbTip.y,
        observation.thumbTip.z,
        t,
      );
      this.middleTip.update(
        observation.middleTip.x,
        observation.middleTip.y,
        observation.middleTip.z,
        t,
      );
      this.wrist.update(observation.wrist.x, observation.wrist.y, observation.wrist.z, t);
    }
    this.rawX = observation.palm.x;
    this.rawY = observation.palm.y;
    this.handedness = observation.handedness;
    this.confidence = observation.confidence;
    this.lastSeen = timeMs;
    this.timestamp = timeMs;
    this.visible = true;
    this.sourceIndex = observation.sourceIndex;
  }

  markMissing(timeMs: number): void {
    this.visible = false;
    this.timestamp = timeMs;
    this.sourceIndex = -1;
    this.overlay = [];
  }

  syncOutput(): TrackedHand {
    const o = this.output;
    o.handedness = this.handedness;
    o.confidence = this.confidence;
    o.visible = this.visible;
    o.timestamp = this.timestamp;
    copyInto(o.palm, this.palm.value);
    copyInto(o.indexTip, this.indexTip.value);
    copyInto(o.thumbTip, this.thumbTip.value);
    copyInto(o.middleTip, this.middleTip.value);
    copyInto(o.wrist, this.wrist.value);
    copyInto(o.velocity, this.palm.velocity);
    return o;
  }
}

function copyInto(target: Vector3, source: { x: number; y: number; z: number }): void {
  target.x = source.x;
  target.y = source.y;
  target.z = source.z;
}

function handednessPenalty(a: Handedness, b: Handedness): number {
  if (a === 'Unknown' || b === 'Unknown') return 0;
  // A small nudge only: on a mirrored preview the label is frequently wrong, so position
  // must dominate. 0.05 screen units is far below the match gate.
  return a === b ? 0 : 0.05;
}

export class HandIdentityTracker {
  private options: HandIdentityOptions;

  private readonly tracks: Track[] = [];

  private nextId = 1;

  /** Reused buffers. */
  private readonly observations: Observation[] = [];

  private readonly overlayBuffers: Point2[][] = [];

  private readonly resultBuffer: TrackedHand[] = [];

  private readonly predictionA: Point2 = { x: 0, y: 0 };

  private readonly predictionB: Point2 = { x: 0, y: 0 };

  private readonly scratchPoint: Point2 = { x: 0, y: 0 };

  constructor(options: Partial<HandIdentityOptions> = {}) {
    this.options = { ...DEFAULT_HAND_IDENTITY_OPTIONS, ...options };
  }

  setSmoothing(config: Partial<OneEuroConfig>): void {
    this.options = { ...this.options, smoothing: config };
    for (const track of this.tracks) track.setSmoothing(config);
  }

  setOptions(options: Partial<HandIdentityOptions>): void {
    this.options = { ...this.options, ...options };
  }

  reset(): void {
    this.tracks.length = 0;
    this.resultBuffer.length = 0;
  }

  /** Screen-space landmark polylines for the debug overlay, aligned with `update`'s output. */
  get overlayPoints(): readonly HandOverlayPoints[] {
    return this.overlayList;
  }

  private readonly overlayList: HandOverlayPoints[] = [];

  /**
   * Ingest one inference result.
   *
   * @param samples   raw detections for this frame (may be empty)
   * @param mapper    live coordinate mapper (mirroring/crop/rotation aware)
   * @param timeMs    `performance.now()` timestamp of the frame
   * @returns         reused array of tracked hands, most confident first
   */
  update(
    samples: readonly HandLandmarkSample[],
    mapper: VideoCoordinateMapper,
    timeMs: number,
  ): readonly TrackedHand[] {
    this.buildObservations(samples, mapper);
    this.assign(timeMs);
    this.retire(timeMs);

    this.resultBuffer.length = 0;
    this.overlayList.length = 0;
    for (const track of this.tracks) {
      this.resultBuffer.push(track.syncOutput());
      if (track.visible && track.overlay.length > 0) {
        this.overlayList.push({ id: track.id, points: track.overlay });
      }
    }
    return this.resultBuffer;
  }

  private buildObservations(
    samples: readonly HandLandmarkSample[],
    mapper: VideoCoordinateMapper,
  ): void {
    this.observations.length = 0;
    const limit = Math.min(samples.length, 2);
    for (let i = 0; i < limit; i += 1) {
      const sample = samples[i];
      if (!sample || sample.landmarks.length < 21) continue;
      if (sample.score < this.options.minConfidence) continue;

      const observation = this.observationAt(i);
      this.readLandmark(sample, LANDMARK.INDEX_TIP, mapper, observation.indexTip);
      this.readLandmark(sample, LANDMARK.THUMB_TIP, mapper, observation.thumbTip);
      this.readLandmark(sample, LANDMARK.MIDDLE_TIP, mapper, observation.middleTip);
      this.readLandmark(sample, LANDMARK.WRIST, mapper, observation.wrist);
      this.readPalm(sample, mapper, observation.palm);
      observation.handedness = sample.handedness;
      observation.confidence = sample.score;
      observation.sourceIndex = i;

      const overlay = this.overlayBufferAt(i, sample.landmarks.length);
      for (let j = 0; j < sample.landmarks.length; j += 1) {
        const landmark = sample.landmarks[j];
        const target = overlay[j];
        if (!landmark || !target) continue;
        mapper.toScreen(landmark.x, landmark.y, target);
      }
      this.observations.push(observation);
    }
  }

  private readLandmark(
    sample: HandLandmarkSample,
    index: number,
    mapper: VideoCoordinateMapper,
    out: Vector3,
  ): void {
    const landmark = sample.landmarks[index];
    if (!landmark) return;
    mapper.toScreen(landmark.x, landmark.y, this.scratchPoint);
    out.x = this.scratchPoint.x;
    out.y = this.scratchPoint.y;
    out.z = mapper.toScreenDepth(landmark.z);
  }

  private readPalm(sample: HandLandmarkSample, mapper: VideoCoordinateMapper, out: Vector3): void {
    let sx = 0;
    let sy = 0;
    let sz = 0;
    let count = 0;
    for (const index of PALM_LANDMARKS) {
      const landmark = sample.landmarks[index];
      if (!landmark) continue;
      mapper.toScreen(landmark.x, landmark.y, this.scratchPoint);
      sx += this.scratchPoint.x;
      sy += this.scratchPoint.y;
      sz += landmark.z;
      count += 1;
    }
    if (count === 0) return;
    out.x = sx / count;
    out.y = sy / count;
    out.z = mapper.toScreenDepth(sz / count);
  }

  private observationAt(index: number): Observation {
    let observation = this.observationPool[index];
    if (!observation) {
      observation = {
        palm: createVector3(),
        indexTip: createVector3(),
        thumbTip: createVector3(),
        middleTip: createVector3(),
        wrist: createVector3(),
        handedness: 'Unknown',
        confidence: 0,
        sourceIndex: index,
      };
      this.observationPool[index] = observation;
    }
    return observation;
  }

  private readonly observationPool: Observation[] = [];

  private overlayBufferAt(index: number, size: number): Point2[] {
    let buffer = this.overlayBuffers[index];
    if (!buffer) {
      buffer = [];
      this.overlayBuffers[index] = buffer;
    }
    while (buffer.length < size) buffer.push({ x: 0, y: 0 });
    buffer.length = size;
    return buffer;
  }

  /** Cost of assigning `observation` to `track`, or Infinity when it exceeds the gate. */
  private cost(track: Track, observation: Observation, timeMs: number, out: Point2): number {
    track.predict(timeMs, out);
    const distance = Math.hypot(out.x - observation.palm.x, out.y - observation.palm.y);
    if (distance > this.options.maxMatchDistance) return Number.POSITIVE_INFINITY;
    return distance + handednessPenalty(track.handedness, observation.handedness);
  }

  private assign(timeMs: number): void {
    const observations = this.observations;
    const tracks = this.tracks;

    if (tracks.length === 0) {
      for (const observation of observations) this.spawn(observation, timeMs);
      this.attachOverlays();
      return;
    }

    const matchedTracks = new Set<Track>();
    const matchedObservations = new Set<Observation>();

    if (tracks.length === 2 && observations.length === 2) {
      // Exact 2x2 assignment: compare the only two pairings.
      const [t0, t1] = tracks as [Track, Track];
      const [o0, o1] = observations as [Observation, Observation];
      const straight =
        this.cost(t0, o0, timeMs, this.predictionA) + this.cost(t1, o1, timeMs, this.predictionB);
      const crossed =
        this.cost(t0, o1, timeMs, this.predictionA) + this.cost(t1, o0, timeMs, this.predictionB);
      const pairs: [Track, Observation][] =
        straight <= crossed
          ? [
              [t0, o0],
              [t1, o1],
            ]
          : [
              [t0, o1],
              [t1, o0],
            ];
      for (const [track, observation] of pairs) {
        if (this.cost(track, observation, timeMs, this.predictionA) === Number.POSITIVE_INFINITY) {
          continue;
        }
        track.observe(observation, timeMs);
        matchedTracks.add(track);
        matchedObservations.add(observation);
      }
    } else {
      // Greedy nearest-neighbour is optimal enough for <= 2 items on either side.
      const candidates: { track: Track; observation: Observation; cost: number }[] = [];
      for (const track of tracks) {
        for (const observation of observations) {
          const cost = this.cost(track, observation, timeMs, this.predictionA);
          if (Number.isFinite(cost)) candidates.push({ track, observation, cost });
        }
      }
      candidates.sort((a, b) => a.cost - b.cost);
      for (const candidate of candidates) {
        if (matchedTracks.has(candidate.track) || matchedObservations.has(candidate.observation)) {
          continue;
        }
        candidate.track.observe(candidate.observation, timeMs);
        matchedTracks.add(candidate.track);
        matchedObservations.add(candidate.observation);
      }
    }

    for (const track of tracks) {
      if (!matchedTracks.has(track)) track.markMissing(timeMs);
    }
    for (const observation of observations) {
      if (matchedObservations.has(observation)) continue;
      if (tracks.length >= 2) continue;
      this.spawn(observation, timeMs);
    }
    this.attachOverlays();
  }

  /** Point each matched track at the overlay buffer of the detection it consumed. */
  private attachOverlays(): void {
    for (const track of this.tracks) {
      track.overlay = track.sourceIndex >= 0 ? (this.overlayBuffers[track.sourceIndex] ?? []) : [];
    }
  }

  private spawn(observation: Observation, timeMs: number): void {
    const track = new Track(`hand-${this.nextId}`);
    this.nextId += 1;
    track.setSmoothing(this.options.smoothing);
    track.observe(observation, timeMs);
    this.tracks.push(track);
  }

  private retire(timeMs: number): void {
    for (let i = this.tracks.length - 1; i >= 0; i -= 1) {
      const track = this.tracks[i];
      if (!track) continue;
      if (!track.visible && timeMs - track.lastSeen > this.options.trackTimeoutMs) {
        this.tracks.splice(i, 1);
      }
    }
  }
}
