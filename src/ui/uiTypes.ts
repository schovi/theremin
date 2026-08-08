/**
 * The contract between the application orchestrator and the DOM layer.
 *
 * The UI is a pure projection of these view models: it never reads app internals and never
 * mutates settings directly, it only invokes callbacks. That keeps the DOM replaceable and
 * makes the orchestrator testable without a browser.
 */

import type { AppErrorInfo, AppState } from '../app/AppStateMachine';
import type { PlacementSettings, Settings } from '../app/settings';
import type { CalibrationStepId } from '../interaction/CalibrationController';

export type CapabilityTier = 'camera-overlay' | 'spatial-ar';

/** Live per-frame readout shown around the instrument. */
export interface LiveReadout {
  /** Current audio frequency in Hz. */
  frequency: number;
  /** Nearest note name, e.g. "A3". */
  note: string;
  /** Signed cents from the nearest equal-tempered note, -50..50. */
  cents: number;
  /** Post-curve output level, 0..1. */
  volume: number;
  /** Normalized control values before mapping, 0..1. */
  pitchNormalized: number;
  volumeNormalized: number;
  /** Whether each control currently has a live hand. */
  pitchHandPresent: boolean;
  volumeHandPresent: boolean;
  handCount: number;
  /** True while the audio engine is running and unmuted. */
  sounding: boolean;
  /** Live vibrato depth, 0..1, after the mode has been applied. */
  vibrato: number;
  /** True when vibrato follows the pitch hand, so the meter is worth showing. */
  vibratoFollowsHand: boolean;
}

/**
 * A floating label pinned to one of the player's hands.
 *
 * Positions are fractions of the stage box (0,0 = top left, 1,1 = bottom right) rather than
 * screen units, so the shell can place them without knowing anything about the camera
 * geometry or the current canvas size.
 */
export interface HandTag {
  role: 'pitch' | 'volume';
  u: number;
  v: number;
}

export interface DiagnosticsSnapshot {
  renderFps: number;
  inferenceFps: number;
  inferenceMs: number;
  cameraWidth: number;
  cameraHeight: number;
  handCount: number;
  tier: CapabilityTier;
  /** 'worker' when inference runs off the main thread. */
  inferenceMode: 'worker' | 'main-thread' | 'idle';
  /** Current inference budget in Hz, lowered automatically under load. */
  targetInferenceHz: number;
  audioLatencyMs: number;
  droppedFrames: number;
}

export interface CalibrationViewModel {
  step: CalibrationStepId;
  index: number;
  total: number;
  title: string;
  instruction: string;
  /** 0..1 progress of the current step. */
  progress: number;
  /** Live sample count so the user sees it responding. */
  samples: number;
  canAdvance: boolean;
}

/** Everything the shell needs in order to enable/disable affordances. */
export interface UiCapabilities {
  canSwitchCamera: boolean;
  xrAvailable: boolean;
  xrActive: boolean;
  audioRunning: boolean;
  modelReady: boolean;
}

export interface UiCallbacks {
  /** Intro / permission-denied primary action. */
  onRequestCamera(): void;
  onRetry(): void;

  onStartInstrument(): void;
  onStopInstrument(): void;
  onToggleMute(): void;

  onSwitchCamera(): void;
  onEnterPlacement(): void;
  onConfirmPlacement(): void;
  onResetPlacement(): void;

  onStartCalibration(): void;
  onCalibrationAdvance(): void;
  onCalibrationCancel(): void;

  onSwapHands(): void;
  onResetAll(): void;

  onToggleSettings(): void;
  onToggleDiagnostics(): void;

  onEnterXr(): void;
  onExitXr(): void;

  onSettingChange<K extends keyof Settings>(key: K, value: Settings[K]): void;
  /** Several settings that must move together, e.g. both ends of a pitch-range preset. */
  onSettingsPatch(patch: Partial<Settings>): void;
  onPlacementChange(patch: Partial<PlacementSettings>): void;
}

/** Elements the orchestrator owns and the shell must host. */
export interface UiSurfaces {
  root: HTMLElement;
  video: HTMLVideoElement;
  canvas: HTMLCanvasElement;
  /** The element placement gestures are bound to (covers the whole stage). */
  stage: HTMLElement;
}

export interface UiShell {
  readonly surfaces: UiSurfaces;
  setState(state: AppState, error: AppErrorInfo | null): void;
  setSettings(settings: Readonly<Settings>): void;
  setCapabilities(capabilities: Readonly<UiCapabilities>): void;
  setReadout(readout: Readonly<LiveReadout>): void;
  /** Per-frame: labels pinned to the hands currently driving a control. */
  setHandTags(tags: readonly HandTag[]): void;
  setDiagnostics(snapshot: Readonly<DiagnosticsSnapshot>): void;
  setCalibration(model: Readonly<CalibrationViewModel> | null): void;
  /** Transient message shown as a toast; pass null to clear. */
  notify(message: string | null, tone?: 'info' | 'warn' | 'error'): void;
  dispose(): void;
}
