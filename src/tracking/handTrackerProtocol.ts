/** Message contract between `HandTracker` and `handTracker.worker.ts`. */

import type { LandmarkerConfig } from './handLandmarkerSetup';

export type WorkerInbound =
  | { type: 'init'; config: LandmarkerConfig }
  | { type: 'stream'; stream: ReadableStream<VideoFrame> }
  | { type: 'setHz'; hz: number }
  | { type: 'stop' }
  | { type: 'dispose' };

export type WorkerOutbound =
  | { type: 'ready' }
  | { type: 'error'; kind: 'wasm-init' | 'model-download' | 'unknown'; message: string }
  | {
      type: 'result';
      handCount: number;
      data: Float32Array;
      timestamp: number;
      inferenceMs: number;
      frameWidth: number;
      frameHeight: number;
    };
