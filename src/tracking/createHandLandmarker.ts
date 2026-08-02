/**
 * The one place that pulls in the MediaPipe vision runtime.
 *
 * Kept in its own module so it can be a static import inside the worker bundle (where the
 * runtime is genuinely needed) while the main thread reaches it through a dynamic import
 * only on the fallback path.
 */

import { FilesetResolver, HandLandmarker } from '@mediapipe/tasks-vision';
import { LandmarkerSetupError, classifyCreateFailure } from './handLandmarkerSetup';
import type { LandmarkerConfig } from './handLandmarkerSetup';

/**
 * Create a HandLandmarker in VIDEO running mode.
 *
 * Falls back from the GPU delegate to CPU automatically: some Android WebViews advertise
 * WebGL2 but fail to create the GPU inference context, and a CPU-backed instrument is far
 * better than no instrument.
 */
export async function createHandLandmarker(config: LandmarkerConfig): Promise<HandLandmarker> {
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
    HandLandmarker.createFromOptions(fileset, {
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
