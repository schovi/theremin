/**
 * Placement maths and the pointer gestures that drive it in camera-overlay mode.
 *
 * The maths lives in pure functions so it can be unit tested without a DOM: every one takes a
 * `PlacementSettings`, returns a new clamped `PlacementSettings`, and never mutates its input.
 * `PlacementGestureController` is the only stateful piece and does nothing except translate
 * pointer/wheel input into calls to those functions.
 *
 * Placement offsets are in isotropic screen units (see `camera/videoCoordinates.ts`), which
 * are also world units on the z = 0 plane, so `applyPlacementToObject` can write them onto an
 * `Object3D` directly.
 */

import type * as THREE from 'three';
import type { PlacementSettings } from '../app/settings';
import { SETTINGS_LIMITS } from '../app/settings';

export interface PlacementConstraints {
  minScale: number;
  maxScale: number;
  maxOffset: number;
}

/** Mirrors the limits `sanitizeSettings` enforces, so a placement survives a persistence round trip. */
export const DEFAULT_PLACEMENT_CONSTRAINTS: PlacementConstraints = {
  minScale: SETTINGS_LIMITS.scale.min,
  maxScale: SETTINGS_LIMITS.scale.max,
  maxOffset: SETTINGS_LIMITS.offset.max,
};

/**
 * Tilt is limited well short of the persisted +/-PI range: past this the instrument reads as
 * upside down and the user has no obvious way back.
 */
export const MAX_PITCH_TILT = Math.PI / 3;

const TAU = Math.PI * 2;

/** Wrap an angle into [-PI, PI). Yaw is periodic, so it is wrapped rather than clamped. */
function wrapAngle(radians: number): number {
  if (!Number.isFinite(radians)) return 0;
  const shifted = (radians + Math.PI) % TAU;
  return (shifted < 0 ? shifted + TAU : shifted) - Math.PI;
}

function clampFinite(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return value < min ? min : value > max ? max : value;
}

function finiteDelta(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

/** Pure: clamp a placement into range. */
export function clampPlacement(
  p: PlacementSettings,
  c: PlacementConstraints = DEFAULT_PLACEMENT_CONSTRAINTS,
): PlacementSettings {
  const minScale = Math.min(c.minScale, c.maxScale);
  const maxScale = Math.max(c.minScale, c.maxScale);
  const maxOffset = Math.abs(c.maxOffset);
  return {
    offsetX: clampFinite(p.offsetX, -maxOffset, maxOffset, 0),
    offsetY: clampFinite(p.offsetY, -maxOffset, maxOffset, 0),
    scale: clampFinite(p.scale, minScale, maxScale, clampFinite(1, minScale, maxScale, minScale)),
    rotationY: wrapAngle(p.rotationY),
    rotationX: clampFinite(p.rotationX, -MAX_PITCH_TILT, MAX_PITCH_TILT, 0),
  };
}

/** Pure: apply a drag in screen units. */
export function applyDrag(
  p: PlacementSettings,
  dxScreen: number,
  dyScreen: number,
  c: PlacementConstraints = DEFAULT_PLACEMENT_CONSTRAINTS,
): PlacementSettings {
  return clampPlacement(
    {
      ...p,
      offsetX: p.offsetX + finiteDelta(dxScreen),
      offsetY: p.offsetY + finiteDelta(dyScreen),
    },
    c,
  );
}

/** Pure: apply a pinch/wheel scale factor. */
export function applyScale(
  p: PlacementSettings,
  factor: number,
  c: PlacementConstraints = DEFAULT_PLACEMENT_CONSTRAINTS,
): PlacementSettings {
  const safeFactor = Number.isFinite(factor) && factor > 0 ? factor : 1;
  return clampPlacement({ ...p, scale: p.scale * safeFactor }, c);
}

/** Pure: apply a yaw/pitch rotation delta in radians. */
export function applyRotation(
  p: PlacementSettings,
  dYaw: number,
  dPitch: number,
  c: PlacementConstraints = DEFAULT_PLACEMENT_CONSTRAINTS,
): PlacementSettings {
  return clampPlacement(
    {
      ...p,
      rotationY: p.rotationY + finiteDelta(dYaw),
      rotationX: p.rotationX + finiteDelta(dPitch),
    },
    c,
  );
}

/** Write a placement onto an Object3D (position in screen units at z=0, scale, rotation). */
export function applyPlacementToObject(object: THREE.Object3D, p: PlacementSettings): void {
  object.position.set(p.offsetX, p.offsetY, 0);
  object.scale.setScalar(p.scale);
  // YXZ applies yaw about the world up axis and pitch about the already-yawed local right
  // axis, which is the turntable behaviour the gestures imply.
  object.rotation.set(p.rotationX, p.rotationY, 0, 'YXZ');
}

export interface PlacementGestureOptions {
  getPlacement: () => PlacementSettings;
  onChange: (next: PlacementSettings) => void;
  /** converts a CSS-pixel delta into screen units, including the y-axis flip (+y is up) */
  pixelsToScreen: (
    px: number,
    py: number,
    out: { x: number; y: number },
  ) => { x: number; y: number };
  /** Defaults to {@link DEFAULT_PLACEMENT_CONSTRAINTS}. */
  constraints?: PlacementConstraints;
}

interface PointerState {
  x: number;
  y: number;
}

/** Scale/tilt response per CSS pixel of wheel travel. */
const WHEEL_SCALE_SENSITIVITY = 0.0016;
const WHEEL_TILT_SENSITIVITY = 0.0035;
/** WheelEvent.deltaMode is in lines or pages on some platforms; convert to approximate pixels. */
const LINE_HEIGHT_PX = 16;
const PAGE_HEIGHT_PX = 400;
/** Below this finger separation the pinch ratio and twist angle are too noisy to use. */
const MIN_PINCH_DISTANCE = 12;
const MIN_SCALE_STEP = 1e-4;
const MIN_YAW_STEP = 1e-4;

function wheelPixels(event: WheelEvent): number {
  // Browsers move the scroll amount onto deltaX while shift is held, so read whichever is set.
  const raw = event.deltaY !== 0 ? event.deltaY : event.deltaX;
  if (event.deltaMode === 1) return raw * LINE_HEIGHT_PX;
  if (event.deltaMode === 2) return raw * PAGE_HEIGHT_PX;
  return raw;
}

/**
 * Attaches pointer/touch/wheel listeners to an element and reports placement deltas.
 * One-finger drag = move. Two-finger pinch = scale. Two-finger twist = yaw. Shift+wheel = pitch tilt.
 */
export class PlacementGestureController {
  private readonly element: HTMLElement;

  private readonly options: PlacementGestureOptions;

  private readonly constraints: PlacementConstraints;

  private readonly pointers = new Map<number, PointerState>();

  private readonly scratch: PointerState = { x: 0, y: 0 };

  private active = false;

  private previousTouchAction: string | null = null;

  private twoPointerActive = false;

  private lastPinchDistance = 0;

  private lastTwistAngle = 0;

  constructor(element: HTMLElement, opts: PlacementGestureOptions) {
    this.element = element;
    this.options = opts;
    this.constraints = opts.constraints ?? DEFAULT_PLACEMENT_CONSTRAINTS;
  }

  enable(): void {
    if (this.active) return;
    this.active = true;
    // Without this the browser claims touch drags for scrolling before we ever see them.
    this.previousTouchAction = this.element.style.touchAction;
    this.element.style.touchAction = 'none';
    this.element.addEventListener('pointerdown', this.onPointerDown, { passive: false });
    this.element.addEventListener('pointermove', this.onPointerMove, { passive: false });
    this.element.addEventListener('pointerup', this.onPointerRelease);
    this.element.addEventListener('pointercancel', this.onPointerRelease);
    this.element.addEventListener('lostpointercapture', this.onPointerRelease);
    this.element.addEventListener('wheel', this.onWheel, { passive: false });
  }

  disable(): void {
    if (!this.active) return;
    this.active = false;
    this.element.removeEventListener('pointerdown', this.onPointerDown);
    this.element.removeEventListener('pointermove', this.onPointerMove);
    this.element.removeEventListener('pointerup', this.onPointerRelease);
    this.element.removeEventListener('pointercancel', this.onPointerRelease);
    this.element.removeEventListener('lostpointercapture', this.onPointerRelease);
    this.element.removeEventListener('wheel', this.onWheel);
    for (const pointerId of this.pointers.keys()) {
      if (this.element.hasPointerCapture(pointerId)) this.element.releasePointerCapture(pointerId);
    }
    this.pointers.clear();
    this.twoPointerActive = false;
    this.element.style.touchAction = this.previousTouchAction ?? '';
    this.previousTouchAction = null;
  }

  get enabled(): boolean {
    return this.active;
  }

  dispose(): void {
    this.disable();
    this.pointers.clear();
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (!this.active) return;
    // Secondary mouse buttons stay available for the browser's own affordances.
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    try {
      this.element.setPointerCapture(event.pointerId);
    } catch {
      // The pointer disappeared between the event and this call; the gesture simply never starts.
    }
    this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    // Re-baseline so the first two-finger move does not report a huge jump.
    this.twoPointerActive = false;
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (!this.active) return;
    const state = this.pointers.get(event.pointerId);
    if (state === undefined) return;
    event.preventDefault();

    const dx = event.clientX - state.x;
    const dy = event.clientY - state.y;
    state.x = event.clientX;
    state.y = event.clientY;

    if (this.pointers.size === 1) {
      if (dx === 0 && dy === 0) return;
      const delta = this.options.pixelsToScreen(dx, dy, this.scratch);
      this.options.onChange(
        applyDrag(this.options.getPlacement(), delta.x, delta.y, this.constraints),
      );
      return;
    }
    this.applyTwoPointerGesture();
  };

  private readonly onPointerRelease = (event: PointerEvent): void => {
    if (!this.pointers.delete(event.pointerId)) return;
    if (this.element.hasPointerCapture(event.pointerId)) {
      this.element.releasePointerCapture(event.pointerId);
    }
    this.twoPointerActive = false;
  };

  private readonly onWheel = (event: WheelEvent): void => {
    if (!this.active) return;
    event.preventDefault();
    const pixels = wheelPixels(event);
    if (pixels === 0) return;

    const placement = this.options.getPlacement();
    if (event.shiftKey) {
      this.options.onChange(
        applyRotation(placement, 0, pixels * WHEEL_TILT_SENSITIVITY, this.constraints),
      );
      return;
    }
    // Scrolling up (negative delta) enlarges, matching the usual zoom convention. The
    // exponential keeps every notch a constant *ratio* rather than a constant step.
    this.options.onChange(
      applyScale(placement, Math.exp(-pixels * WHEEL_SCALE_SENSITIVITY), this.constraints),
    );
  };

  /** Pinch changes scale and twist changes yaw, both derived from the first two live pointers. */
  private applyTwoPointerGesture(): void {
    let first: PointerState | null = null;
    let second: PointerState | null = null;
    for (const state of this.pointers.values()) {
      if (first === null) {
        first = state;
      } else {
        second = state;
        break;
      }
    }
    if (first === null || second === null) return;

    const distance = Math.hypot(second.x - first.x, second.y - first.y);
    const angle = Math.atan2(second.y - first.y, second.x - first.x);
    if (!this.twoPointerActive || this.lastPinchDistance < MIN_PINCH_DISTANCE) {
      this.twoPointerActive = true;
      this.lastPinchDistance = distance;
      this.lastTwistAngle = angle;
      return;
    }

    const factor = distance / this.lastPinchDistance;
    // clientY grows downwards, so a clockwise on-screen twist increases `angle`; +rotationY is
    // also clockwise seen from above, so the sign carries straight through.
    const dYaw = wrapAngle(angle - this.lastTwistAngle);
    this.lastPinchDistance = distance;
    this.lastTwistAngle = angle;

    let next = this.options.getPlacement();
    let changed = false;
    if (distance >= MIN_PINCH_DISTANCE && Math.abs(factor - 1) > MIN_SCALE_STEP) {
      next = applyScale(next, factor, this.constraints);
      changed = true;
    }
    if (Math.abs(dYaw) > MIN_YAW_STEP) {
      next = applyRotation(next, dYaw, 0, this.constraints);
      changed = true;
    }
    if (changed) this.options.onChange(next);
  }
}
