/**
 * Shared vocabulary for the tracking pipeline.
 *
 * Coordinate spaces used across the app (see `camera/videoCoordinates.ts` for the
 * conversion pipeline that connects them):
 *
 *  - **image**   MediaPipe normalized landmark space: x,y in [0,1] relative to the raw
 *                camera frame, origin top-left. z is a relative depth in roughly the same
 *                scale as x, negative towards the camera.
 *  - **display** Normalized coordinates of the on-screen video/canvas box: x,y in [0,1],
 *                origin top-left, already mirrored/cropped/rotated as the user sees it.
 *  - **screen**  Isotropic normalized screen space: origin at the centre of the canvas,
 *                +x right, +y up, y in [-0.5, 0.5] and x in [-aspect/2, aspect/2].
 *                Distances in this space are proportional to on-screen pixels, so a
 *                "distance" means the same thing horizontally and vertically.
 *
 * Everything the interaction layer consumes is expressed in **screen** space.
 */

export interface Vector3 {
  x: number;
  y: number;
  z: number;
}

export interface Point2 {
  x: number;
  y: number;
}

export type Handedness = 'Left' | 'Right' | 'Unknown';

/** MediaPipe hand-landmark indices we care about. */
export const LANDMARK = {
  WRIST: 0,
  THUMB_TIP: 4,
  INDEX_MCP: 5,
  INDEX_TIP: 8,
  MIDDLE_MCP: 9,
  MIDDLE_TIP: 12,
  RING_MCP: 13,
  PINKY_MCP: 17,
  PINKY_TIP: 20,
} as const;

/** Landmarks averaged to derive a stable palm centre. */
export const PALM_LANDMARKS: readonly number[] = [
  LANDMARK.WRIST,
  LANDMARK.INDEX_MCP,
  LANDMARK.MIDDLE_MCP,
  LANDMARK.RING_MCP,
  LANDMARK.PINKY_MCP,
];

/** Pairs of landmark indices forming the hand skeleton, used by the debug overlay. */
export const HAND_CONNECTIONS: readonly (readonly [number, number])[] = [
  [0, 1],
  [1, 2],
  [2, 3],
  [3, 4],
  [0, 5],
  [5, 6],
  [6, 7],
  [7, 8],
  [5, 9],
  [9, 10],
  [10, 11],
  [11, 12],
  [9, 13],
  [13, 14],
  [14, 15],
  [15, 16],
  [13, 17],
  [17, 18],
  [18, 19],
  [19, 20],
  [0, 17],
];

/** One landmark as produced by MediaPipe (image-normalized). */
export interface NormalizedLandmark {
  x: number;
  y: number;
  z: number;
  visibility?: number;
}

/** A single detected hand for one inference pass, still in image space. */
export interface HandLandmarkSample {
  /** 21 landmarks in image-normalized coordinates. */
  landmarks: NormalizedLandmark[];
  /** Optional metric landmarks relative to the hand's own origin (hand-relative, not room). */
  worldLandmarks?: NormalizedLandmark[];
  handedness: Handedness;
  /** Handedness classification score in [0,1]. */
  score: number;
}

/** Result of one hand-landmarker inference pass. */
export interface InferenceResult {
  hands: HandLandmarkSample[];
  /** `performance.now()`-based timestamp of the source video frame. */
  timestamp: number;
  /** Wall-clock cost of the inference call in milliseconds. */
  inferenceMs: number;
  frameWidth: number;
  frameHeight: number;
}

/**
 * Normalized, smoothed, identity-stable representation of one hand, in **screen** space.
 * This is the only hand type the interaction/audio layers are allowed to consume.
 */
export interface TrackedHand {
  id: string;
  handedness: Handedness;
  confidence: number;
  /** Palm centre, averaged from the palm landmarks. */
  palm: Vector3;
  indexTip: Vector3;
  thumbTip: Vector3;
  middleTip: Vector3;
  wrist: Vector3;
  /** Palm velocity in screen units per second. */
  velocity: Vector3;
  /** False while the hand is being coasted through a brief detection dropout. */
  visible: boolean;
  /** `performance.now()` timestamp of the most recent observation. */
  timestamp: number;
}

/** Which landmark drives the instrument. */
export type ControlPointMode = 'palm' | 'indexTip';

export function createVector3(x = 0, y = 0, z = 0): Vector3 {
  return { x, y, z };
}

export function copyVector3(target: Vector3, source: Vector3): Vector3 {
  target.x = source.x;
  target.y = source.y;
  target.z = source.z;
  return target;
}

/** Distance in the x/y plane only — z from MediaPipe is not metric and must not gate control. */
export function distance2d(a: Point2, b: Point2): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return Math.hypot(dx, dy);
}

export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

export function clamp01(value: number): number {
  return clamp(value, 0, 1);
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Maps a value from [inMin, inMax] to [0,1], clamped. Returns 0 for a degenerate range. */
export function normalizeRange(value: number, inMin: number, inMax: number): number {
  const span = inMax - inMin;
  if (!Number.isFinite(span) || Math.abs(span) < 1e-9) return 0;
  return clamp01((value - inMin) / span);
}
