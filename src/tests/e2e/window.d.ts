/**
 * The slice of `window.__theremin` the end-to-end tests rely on.
 *
 * Declared locally rather than imported from `src/app/testHooks.ts` so the browser-automation
 * project stays decoupled from the application's module graph: these tests exercise the
 * published hook as a contract, exactly as an external harness would.
 */

interface ThereminE2EHandSpec {
  x: number;
  y: number;
  scale?: number;
  rotation?: number;
  handedness?: 'Left' | 'Right' | 'Unknown';
  score?: number;
  /** 0 = flat open hand, 1 = closed fist. */
  curl?: number;
}

interface ThereminE2EReadout {
  frequency: number;
  note: string;
  cents: number;
  volume: number;
  pitchNormalized: number;
  volumeNormalized: number;
  pitchHandPresent: boolean;
  volumeHandPresent: boolean;
  handCount: number;
  sounding: boolean;
  vibrato: number;
  vibratoFollowsHand: boolean;
}

interface ThereminE2ESettings {
  minFrequency: number;
  maxFrequency: number;
  sensitivity: number;
  smoothing: number;
  swapHands: boolean;
  muted: boolean;
  masterVolume: number;
  [key: string]: unknown;
}

interface ThereminE2EApi {
  readonly version: 1;
  getState(): string;
  getReadout(): ThereminE2EReadout;
  getSettings(): ThereminE2ESettings;
  updateSettings(patch: Record<string, unknown>): void;
  injectHands(specs: ThereminE2EHandSpec[], frameWidth?: number, frameHeight?: number): void;
  clearHands(frameWidth?: number, frameHeight?: number): void;
  isMockTracking(): boolean;
  forceState(state: string): void;
}

interface Window {
  __theremin?: ThereminE2EApi;
}

declare const window: Window & typeof globalThis;
declare const navigator: Navigator;
