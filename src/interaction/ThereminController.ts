/**
 * The instrument's control brain: hands in, frequency and gain out.
 *
 * Responsibilities kept deliberately narrow — it does not touch the DOM, Three.js or Web
 * Audio, so the whole control model can be driven from synthetic landmark sequences in unit
 * tests.
 *
 * Role assignment mirrors how a real theremin behaves: whichever hand is nearer the vertical
 * pitch antenna is the pitch hand. That is immune to mirrored-camera handedness confusion,
 * and the assignment is *sticky* — once made, it survives the hands crossing or one hand
 * briefly disappearing, so pitch and volume never trade places mid-note.
 */

import type { Point2, TrackedHand } from '../tracking/types';
import { clamp01 } from '../tracking/types';
import type { Settings } from '../app/settings';
import {
  distanceToPitchNormalized,
  frequencyToNote,
  normalizedToFrequency,
} from '../audio/pitchMapping';
import type { NoteReading } from '../audio/pitchMapping';
import { distanceToVolumeNormalized, normalizedToGain } from '../audio/volumeMapping';

export type ControlRole = 'pitch' | 'volume';

export interface ControlTimings {
  /** Hold the last value for this long after a hand disappears. */
  holdMs: number;
  /** Then fade the control's contribution to silence over this long. */
  fadeMs: number;
  /**
   * Fade back in over this long when the hand returns. Long enough that no single frame is a
   * large jump in amplitude, short enough to feel immediate when a hand re-enters frame.
   */
  attackMs: number;
}

export const DEFAULT_CONTROL_TIMINGS: ControlTimings = {
  holdMs: 160,
  fadeMs: 260,
  attackMs: 130,
};

export interface ControlOutput {
  frequency: number;
  /** Post-curve, post-master linear gain ready for the audio engine. */
  gain: number;
  pitchNormalized: number;
  volumeNormalized: number;
  /** Raw distances in screen units, or null when the hand is absent. Used by calibration. */
  pitchDistance: number | null;
  volumeDistance: number | null;
  pitchHandId: string | null;
  volumeHandId: string | null;
  /** True while the control has a live or held hand (i.e. before the fade completes). */
  pitchPresent: boolean;
  volumePresent: boolean;
  handCount: number;
  note: NoteReading;
}

/** Per-role presence tracking and hold/fade envelope. */
class RoleState {
  handId: string | null = null;

  lastSeenMs = 0;

  /** Last good normalized control value; held through dropouts. */
  value = 0;

  /** Last good distance, for calibration and visuals. */
  distance: number | null = null;

  /** 0..1 envelope; 1 while the hand is present, ramping down after the grace period. */
  presence = 0;

  seenOnce = false;

  reset(): void {
    this.handId = null;
    this.lastSeenMs = 0;
    this.value = 0;
    this.distance = null;
    this.presence = 0;
    this.seenOnce = false;
  }
}

export interface ThereminControllerOptions {
  timings?: Partial<ControlTimings>;
}

export class ThereminController {
  private readonly timings: ControlTimings;

  private readonly pitch = new RoleState();

  private readonly volume = new RoleState();

  /** Assignment by antenna proximity, before the user's swap preference is applied. */
  private slotNearPitch: string | null = null;

  private slotNearVolume: string | null = null;

  private readonly pitchAnchor: Point2 = { x: 0.32, y: 0.12 };

  private readonly volumeAnchor: Point2 = { x: -0.32, y: -0.04 };

  private lastUpdateMs = 0;

  private readonly output: ControlOutput = {
    frequency: 220,
    gain: 0,
    pitchNormalized: 0,
    volumeNormalized: 0,
    pitchDistance: null,
    volumeDistance: null,
    pitchHandId: null,
    volumeHandId: null,
    pitchPresent: false,
    volumePresent: false,
    handCount: 0,
    note: frequencyToNote(220),
  };

  constructor(options: ThereminControllerOptions = {}) {
    this.timings = { ...DEFAULT_CONTROL_TIMINGS, ...options.timings };
  }

  /** Screen-space positions of the two interaction anchors, refreshed by the scene. */
  setAnchors(pitch: Point2, volume: Point2): void {
    this.pitchAnchor.x = pitch.x;
    this.pitchAnchor.y = pitch.y;
    this.volumeAnchor.x = volume.x;
    this.volumeAnchor.y = volume.y;
  }

  get anchors(): { pitch: Readonly<Point2>; volume: Readonly<Point2> } {
    return { pitch: this.pitchAnchor, volume: this.volumeAnchor };
  }

  /** Drop all assignments (used when the camera flips or the user resets). */
  reset(): void {
    this.pitch.reset();
    this.volume.reset();
    this.slotNearPitch = null;
    this.slotNearVolume = null;
  }

  get state(): Readonly<ControlOutput> {
    return this.output;
  }

  /**
   * Advance the control model by one frame.
   *
   * @param hands    identity-stable tracked hands (screen space)
   * @param settings live settings
   * @param nowMs    `performance.now()`
   */
  update(
    hands: readonly TrackedHand[],
    settings: Readonly<Settings>,
    nowMs: number,
  ): Readonly<ControlOutput> {
    const dtMs =
      this.lastUpdateMs === 0 ? 16 : Math.min(250, Math.max(0, nowMs - this.lastUpdateMs));
    this.lastUpdateMs = nowMs;

    this.assignSlots(hands, settings);

    const pitchHand = this.findHand(hands, this.pitch.handId);
    const volumeHand = this.findHand(hands, this.volume.handId);

    this.updateRole(this.pitch, pitchHand, 'pitch', settings, nowMs, dtMs);
    this.updateRole(this.volume, volumeHand, 'volume', settings, nowMs, dtMs);

    const frequency = normalizedToFrequency(this.pitch.value, settings);
    // Both envelopes gate the output: with no pitch hand the instrument has no meaningful
    // note, so it fades out rather than droning on the last frequency.
    //
    // The envelope multiplies the *output* gain rather than the pre-curve control value, so a
    // fade is linear in amplitude. Folding it in before the squaring curve would make the
    // fade quartic in time when both hands are lost together — slow, then abrupt.
    const envelope = this.pitch.presence * this.volume.presence;
    const gain = normalizedToGain(this.volume.value, settings.masterVolume) * envelope;

    const out = this.output;
    out.frequency = frequency;
    out.gain = settings.muted ? 0 : gain;
    out.pitchNormalized = this.pitch.value;
    out.volumeNormalized = this.volume.value * envelope;
    out.pitchDistance = this.pitch.distance;
    out.volumeDistance = this.volume.distance;
    out.pitchHandId = this.pitch.handId;
    out.volumeHandId = this.volume.handId;
    out.pitchPresent = this.pitch.presence > 0.001;
    out.volumePresent = this.volume.presence > 0.001;
    out.handCount = hands.reduce((count, hand) => count + (hand.visible ? 1 : 0), 0);
    out.note = frequencyToNote(frequency);
    return out;
  }

  private findHand(hands: readonly TrackedHand[], id: string | null): TrackedHand | null {
    if (!id) return null;
    for (const hand of hands) {
      if (hand.id === id) return hand;
    }
    return null;
  }

  /**
   * Keep `slotNearPitch` / `slotNearVolume` populated, then project them onto the two roles
   * according to the swap preference.
   *
   * Slots are only (re)assigned for hands that are currently visible and unclaimed, so a
   * momentarily lost hand keeps its slot until the identity tracker retires it entirely.
   */
  private assignSlots(hands: readonly TrackedHand[], settings: Readonly<Settings>): void {
    const live = new Set<string>();
    for (const hand of hands) live.add(hand.id);
    if (this.slotNearPitch && !live.has(this.slotNearPitch)) this.slotNearPitch = null;
    if (this.slotNearVolume && !live.has(this.slotNearVolume)) this.slotNearVolume = null;

    const free: TrackedHand[] = [];
    for (const hand of hands) {
      if (!hand.visible) continue;
      if (hand.id === this.slotNearPitch || hand.id === this.slotNearVolume) continue;
      free.push(hand);
    }

    if (free.length > 0) {
      if (!this.slotNearPitch && !this.slotNearVolume && free.length >= 2) {
        // Two unclaimed hands: choose the pairing that minimises total distance so the hands
        // cannot both grab the same antenna.
        const [a, b] = free as [TrackedHand, TrackedHand];
        const straight =
          this.distanceTo(a, this.pitchAnchor, settings) +
          this.distanceTo(b, this.volumeAnchor, settings);
        const crossed =
          this.distanceTo(b, this.pitchAnchor, settings) +
          this.distanceTo(a, this.volumeAnchor, settings);
        if (straight <= crossed) {
          this.slotNearPitch = a.id;
          this.slotNearVolume = b.id;
        } else {
          this.slotNearPitch = b.id;
          this.slotNearVolume = a.id;
        }
      } else {
        for (const hand of free) {
          const toPitch = this.distanceTo(hand, this.pitchAnchor, settings);
          const toVolume = this.distanceTo(hand, this.volumeAnchor, settings);
          if (!this.slotNearPitch && (toPitch <= toVolume || this.slotNearVolume)) {
            this.slotNearPitch = hand.id;
          } else if (!this.slotNearVolume) {
            this.slotNearVolume = hand.id;
          }
        }
      }
    }

    this.pitch.handId = settings.swapHands ? this.slotNearVolume : this.slotNearPitch;
    this.volume.handId = settings.swapHands ? this.slotNearPitch : this.slotNearVolume;
  }

  private controlPointOf(hand: TrackedHand, settings: Readonly<Settings>): Point2 {
    return settings.controlPoint === 'indexTip' ? hand.indexTip : hand.palm;
  }

  private distanceTo(hand: TrackedHand, anchor: Point2, settings: Readonly<Settings>): number {
    const point = this.controlPointOf(hand, settings);
    return Math.hypot(point.x - anchor.x, point.y - anchor.y);
  }

  /** Screen-space control point for a role, or null when that role has no hand. */
  controlPointFor(
    role: ControlRole,
    hands: readonly TrackedHand[],
    settings: Readonly<Settings>,
  ): Point2 | null {
    const id = role === 'pitch' ? this.pitch.handId : this.volume.handId;
    const hand = this.findHand(hands, id);
    if (!hand || !hand.visible) return null;
    return this.controlPointOf(hand, settings);
  }

  private updateRole(
    state: RoleState,
    hand: TrackedHand | null,
    role: ControlRole,
    settings: Readonly<Settings>,
    nowMs: number,
    dtMs: number,
  ): void {
    const anchor = role === 'pitch' ? this.pitchAnchor : this.volumeAnchor;
    const range = role === 'pitch' ? settings.pitchRange : settings.volumeRange;
    const invert = role === 'pitch' ? settings.invertPitch : settings.invertVolume;

    if (hand && hand.visible) {
      const distance = this.distanceTo(hand, anchor, settings);
      const options = {
        near: range.near,
        far: range.far,
        sensitivity: settings.sensitivity,
        invert,
      };
      state.value =
        role === 'pitch'
          ? distanceToPitchNormalized(distance, options)
          : distanceToVolumeNormalized(distance, options);
      state.distance = distance;
      state.lastSeenMs = nowMs;
      state.seenOnce = true;
      // Ramp in rather than snapping, so re-acquiring a hand never clicks.
      state.presence = clamp01(state.presence + dtMs / Math.max(1, this.timings.attackMs));
      return;
    }

    state.distance = null;
    if (!state.seenOnce) {
      state.presence = 0;
      return;
    }

    const elapsed = nowMs - state.lastSeenMs;
    if (elapsed <= this.timings.holdMs) {
      // Grace period: hold the last value untouched.
      return;
    }
    const fadeElapsed = elapsed - this.timings.holdMs;
    state.presence = clamp01(1 - fadeElapsed / Math.max(1, this.timings.fadeMs));
    if (state.presence <= 0) {
      // Safe state. The stored value is kept so a returning hand resumes smoothly rather
      // than jumping from zero.
      state.presence = 0;
    }
  }
}
