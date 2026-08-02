/// <reference lib="webworker" />
/**
 * Off-main-thread hand inference.
 *
 * The worker consumes `VideoFrame`s straight from a `MediaStreamTrackProcessor` readable
 * stream, so the main thread does no per-frame work at all: no `createImageBitmap`, no
 * canvas copy, no inference. This is the fastest path available and keeps the render loop
 * free to run at display refresh rate.
 *
 * It is only usable where `MediaStreamTrackProcessor` and transferable `ReadableStream`s
 * exist (Chromium today). `HandTracker` detects that and falls back to a throttled
 * main-thread loop elsewhere; both paths share the same landmarker construction.
 *
 * This must be a **classic** worker, not a module worker: MediaPipe's WASM loader is a
 * classic script whose top-level `var ModuleFactory` only becomes a global when it is run
 * through `importScripts`. Loaded as an ES module it stays module-scoped and the runtime
 * fails with "ModuleFactory not set". `vite.config.ts` therefore builds workers as IIFE.
 */

import type { HandLandmarker } from '@mediapipe/tasks-vision';
import { createHandLandmarker } from './createHandLandmarker';
import { LandmarkerSetupError, readHandedness, readHandednessScore } from './handLandmarkerSetup';
import type { LandmarkerConfig } from './handLandmarkerSetup';
import { FRAME_BUFFER_LENGTH, MAX_HANDS, encodeHand } from './handFrameCodec';
import type { WorkerInbound, WorkerOutbound } from './handTrackerProtocol';

const scope = self as unknown as DedicatedWorkerGlobalScope;

let landmarker: HandLandmarker | null = null;
let reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
let running = false;
let targetHz = 26;
let lastInferenceAt = 0;
/**
 * MediaPipe requires strictly increasing timestamps; VideoFrame timestamps are microseconds
 * on a different epoch, so we keep our own monotonic millisecond counter.
 */
let syntheticTimestamp = 0;

const buffer = new Float32Array(FRAME_BUFFER_LENGTH);

function post(message: WorkerOutbound): void {
  scope.postMessage(message);
}

function reportError(kind: 'wasm-init' | 'model-download' | 'unknown', error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  post({ type: 'error', kind, message });
}

async function handleInit(config: LandmarkerConfig): Promise<void> {
  try {
    landmarker = await createHandLandmarker(config);
    post({ type: 'ready' });
  } catch (error) {
    reportError(error instanceof LandmarkerSetupError ? error.failure : 'unknown', error);
  }
}

async function consume(stream: ReadableStream<VideoFrame>): Promise<void> {
  reader = stream.getReader();
  running = true;
  while (running) {
    let result: ReadableStreamReadResult<VideoFrame>;
    try {
      result = await reader.read();
    } catch {
      break;
    }
    if (result.done) break;
    const frame = result.value;
    if (!frame) continue;

    try {
      processFrame(frame);
    } catch (error) {
      reportError('unknown', error);
    } finally {
      frame.close();
    }
  }
  try {
    reader.releaseLock();
  } catch {
    // Reader already released.
  }
  reader = null;
  running = false;
}

function processFrame(frame: VideoFrame): void {
  if (!landmarker) return;

  // Throttle to the inference budget. Dropping frames here is deliberate: the render loop
  // is unaffected and the newest frame is always the one we process.
  const now = performance.now();
  const minInterval = 1000 / Math.max(4, targetHz);
  if (now - lastInferenceAt < minInterval) return;
  lastInferenceAt = now;

  syntheticTimestamp = Math.max(syntheticTimestamp + 1, Math.round(now));

  const started = performance.now();
  const result = landmarker.detectForVideo(frame, syntheticTimestamp);
  const inferenceMs = performance.now() - started;

  const handCount = Math.min(result.landmarks.length, MAX_HANDS);
  for (let i = 0; i < handCount; i += 1) {
    const landmarks = result.landmarks[i];
    if (!landmarks) continue;
    encodeHand(buffer, i, landmarks, readHandedness(result, i), readHandednessScore(result, i));
  }

  post({
    type: 'result',
    handCount,
    data: buffer,
    timestamp: now,
    inferenceMs,
    frameWidth: frame.displayWidth || frame.codedWidth,
    frameHeight: frame.displayHeight || frame.codedHeight,
  });
}

function stop(): void {
  running = false;
  const active = reader;
  reader = null;
  if (active) {
    active.cancel().catch(() => undefined);
  }
}

scope.addEventListener('message', (event: MessageEvent<WorkerInbound>) => {
  const message = event.data;
  switch (message.type) {
    case 'init':
      void handleInit(message.config);
      break;
    case 'stream':
      stop();
      void consume(message.stream);
      break;
    case 'setHz':
      targetHz = message.hz;
      break;
    case 'stop':
      stop();
      break;
    case 'dispose':
      stop();
      try {
        landmarker?.close();
      } catch {
        // Nothing to do; the worker is terminating.
      }
      landmarker = null;
      break;
    default:
      break;
  }
});
