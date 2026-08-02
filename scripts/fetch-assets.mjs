#!/usr/bin/env node
/**
 * Populate `public/` with the assets the app needs at runtime.
 *
 *  1. `public/mediapipe-wasm/`  — copied out of the installed `@mediapipe/tasks-vision`
 *                                 package. No network access required.
 *  2. `public/models/hand_landmarker.task` — downloaded once from Google's model storage.
 *
 * Both live under `public/` so Vite serves them from the app's own origin: camera frames
 * and inference stay on-device, and the production build has no third-party runtime
 * dependency.
 *
 * Environment overrides:
 *   THEREMIN_MODEL_URL   alternative URL for hand_landmarker.task
 *   THEREMIN_SKIP_ASSETS set to "1" to skip entirely (offline CI that already has assets)
 *
 * The script is intentionally non-fatal: if the download fails, it prints instructions and
 * exits 0 so `npm install` still succeeds. The app detects the missing model at runtime and
 * shows a recoverable error with a retry action.
 */
import { createWriteStream } from 'node:fs';
import { access, cp, mkdir, rm, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const publicDir = path.join(root, 'public');
const wasmOutDir = path.join(publicDir, 'mediapipe-wasm');
const modelDir = path.join(publicDir, 'models');
const modelPath = path.join(modelDir, 'hand_landmarker.task');

const MODEL_URL =
  process.env.THEREMIN_MODEL_URL ??
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

/** Sanity floor: the float16 hand landmarker bundle is ~7.8 MB. */
const MIN_MODEL_BYTES = 1_000_000;

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function copyWasmRuntime() {
  const require = createRequire(import.meta.url);
  // `package.json` is not in the package's `exports` map, but the wasm loader scripts are,
  // so resolve one of those and take its directory.
  let wasmSrc;
  try {
    wasmSrc = path.dirname(require.resolve('@mediapipe/tasks-vision/vision_wasm_internal.js'));
  } catch {
    console.warn('[assets] @mediapipe/tasks-vision is not installed yet; skipping WASM copy.');
    return false;
  }
  if (!(await exists(wasmSrc))) {
    console.warn(`[assets] No wasm directory at ${wasmSrc}; skipping WASM copy.`);
    return false;
  }
  await rm(wasmOutDir, { recursive: true, force: true });
  await mkdir(wasmOutDir, { recursive: true });
  await cp(wasmSrc, wasmOutDir, { recursive: true });
  console.info(`[assets] MediaPipe WASM runtime -> ${path.relative(root, wasmOutDir)}`);
  return true;
}

async function downloadModel() {
  if (await exists(modelPath)) {
    const info = await stat(modelPath);
    if (info.size >= MIN_MODEL_BYTES) {
      console.info(`[assets] Model already present (${(info.size / 1e6).toFixed(1)} MB).`);
      return true;
    }
    await rm(modelPath, { force: true });
  }

  await mkdir(modelDir, { recursive: true });
  const tmp = `${modelPath}.download`;
  console.info(`[assets] Downloading hand landmarker model from ${MODEL_URL}`);
  try {
    const res = await fetch(MODEL_URL, { redirect: 'follow' });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
    const info = await stat(tmp);
    if (info.size < MIN_MODEL_BYTES) {
      throw new Error(`downloaded file is only ${info.size} bytes`);
    }
    const { rename } = await import('node:fs/promises');
    await rename(tmp, modelPath);
    console.info(
      `[assets] Model -> ${path.relative(root, modelPath)} (${(info.size / 1e6).toFixed(1)} MB)`,
    );
    return true;
  } catch (error) {
    await rm(tmp, { force: true });
    console.warn(
      `[assets] Model download failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    console.warn(
      '[assets] Fix by running `npm run assets` when online, or place the file manually at',
    );
    console.warn(`[assets]   ${path.relative(root, modelPath)}`);
    console.warn(`[assets] Source: ${MODEL_URL}`);
    return false;
  }
}

async function main() {
  if (process.env.THEREMIN_SKIP_ASSETS === '1') {
    console.info('[assets] THEREMIN_SKIP_ASSETS=1 — skipping.');
    return;
  }
  await mkdir(publicDir, { recursive: true });
  const wasmOk = await copyWasmRuntime();
  const modelOk = await downloadModel();
  if (!wasmOk || !modelOk) {
    console.warn('[assets] Some assets are missing. Run `npm run assets` to retry.');
  }
}

await main();
