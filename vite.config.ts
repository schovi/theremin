import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

/**
 * Vite configuration.
 *
 * Notes:
 *  - `base: './'` keeps the production build portable (works from a sub-path or file server).
 *  - The MediaPipe WASM runtime and the hand-landmarker model are served from `public/`
 *    (populated by `scripts/fetch-assets.mjs`), so nothing is fetched from a third-party CDN
 *    at runtime unless the operator explicitly opts in via `VITE_MEDIAPIPE_*` env vars.
 *  - Workers are built as classic IIFE bundles; see the `worker` option below.
 */
export default defineConfig({
  base: './',
  worker: {
    // Classic (IIFE) workers, deliberately. MediaPipe's WASM loader is a classic script that
    // publishes `ModuleFactory` as a global via `importScripts`; in an ES module worker that
    // global never appears and the runtime refuses to start. See handTracker.worker.ts.
    format: 'iife',
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    host: true,
    port: 5173,
    // getUserMedia requires a secure context. localhost counts as secure; for LAN testing
    // on a phone use `npm run dev -- --https` with a locally trusted certificate, or a tunnel.
  },
  build: {
    target: 'es2022',
    sourcemap: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/three')) return 'three';
          if (id.includes('node_modules/@mediapipe')) return 'mediapipe';
          return undefined;
        },
      },
    },
  },
});
