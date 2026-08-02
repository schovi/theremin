/**
 * Shared MediaPipe HandLandmarker construction, used identically by the worker and by the
 * main-thread fallback so the two paths cannot drift.
 *
 * Asset resolution: the WASM runtime and the `.task` model are served from this app's own
 * origin (populated by `scripts/fetch-assets.mjs`). No third-party CDN is contacted at
 * runtime unless an operator overrides the paths through Vite env vars.
 */

import type { HandLandmarker, HandLandmarkerResult } from '@mediapipe/tasks-vision';
import type { Handedness } from './types';

export interface LandmarkerConfig {
  /** Absolute URL of the directory holding `vision_wasm_internal.*`. */
  wasmBasePath: string;
  /** Absolute URL of `hand_landmarker.task`. */
  modelAssetPath: string;
  numHands: number;
  minHandDetectionConfidence: number;
  minHandPresenceConfidence: number;
  minTrackingConfidence: number;
  delegate: 'GPU' | 'CPU';
}

export const DEFAULT_LANDMARKER_TUNING = {
  numHands: 2,
  minHandDetectionConfidence: 0.55,
  minHandPresenceConfidence: 0.55,
  minTrackingConfidence: 0.5,
} as const;

export type LandmarkerFailure = 'wasm-init' | 'model-download';

export class LandmarkerSetupError extends Error {
  readonly failure: LandmarkerFailure;

  constructor(failure: LandmarkerFailure, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LandmarkerSetupError';
    this.failure = failure;
  }
}

/**
 * Create a HandLandmarker in VIDEO running mode.
 *
 * Falls back from the GPU delegate to CPU automatically: some Android WebViews advertise
 * WebGL2 but fail to create the GPU inference context, and a CPU-backed instrument is far
 * better than no instrument.
 */
export async function createHandLandmarker(config: LandmarkerConfig): Promise<HandLandmarker> {
  // Imported dynamically so the ~140 kB tasks-vision runtime stays out of the initial bundle.
  // On the worker path the main thread never loads it at all.
  const { FilesetResolver, HandLandmarker: HandLandmarkerClass } = await import(
    '@mediapipe/tasks-vision'
  );

  let fileset: Awaited<ReturnType<typeof FilesetResolver.forVisionTasks>>;
  try {
    fileset = await FilesetResolver.forVisionTasks(config.wasmBasePath);
  } catch (error) {
    throw new LandmarkerSetupError(
      'wasm-init',
      'The hand-tracking runtime (WebAssembly) could not be initialised.',
      { cause: error },
    );
  }

  const build = async (delegate: 'GPU' | 'CPU'): Promise<HandLandmarker> =>
    HandLandmarkerClass.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: config.modelAssetPath, delegate },
      runningMode: 'VIDEO',
      numHands: config.numHands,
      minHandDetectionConfidence: config.minHandDetectionConfidence,
      minHandPresenceConfidence: config.minHandPresenceConfidence,
      minTrackingConfidence: config.minTrackingConfidence,
    });

  try {
    return await build(config.delegate);
  } catch (error) {
    if (config.delegate === 'GPU') {
      try {
        return await build('CPU');
      } catch (cpuError) {
        throw classifyCreateFailure(cpuError, config.modelAssetPath);
      }
    }
    throw classifyCreateFailure(error, config.modelAssetPath);
  }
}

function classifyCreateFailure(error: unknown, modelPath: string): LandmarkerSetupError {
  const text = error instanceof Error ? error.message : String(error);
  const looksLikeDownload = /fetch|network|404|not found|failed to load|http/i.test(text);
  if (looksLikeDownload) {
    return new LandmarkerSetupError(
      'model-download',
      `The hand-tracking model could not be loaded from ${modelPath}. Run "npm run assets" to fetch it.`,
      { cause: error },
    );
  }
  return new LandmarkerSetupError(
    'wasm-init',
    `The hand-tracking model failed to initialise: ${text}`,
    { cause: error },
  );
}

/** MediaPipe reports handedness as a localized-ish category name; normalise it. */
export function readHandedness(result: HandLandmarkerResult, index: number): Handedness {
  const categories = result.handednesses[index] ?? result.handedness[index];
  const name = categories?.[0]?.categoryName ?? '';
  if (name === 'Left') return 'Left';
  if (name === 'Right') return 'Right';
  return 'Unknown';
}

export function readHandednessScore(result: HandLandmarkerResult, index: number): number {
  const categories = result.handednesses[index] ?? result.handedness[index];
  return categories?.[0]?.score ?? 0;
}
