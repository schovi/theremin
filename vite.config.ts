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
 *  - Worker format is set to `es` so `handTracker.worker.ts` can use ES module imports.
 */
export default defineConfig({
  base: './',
  worker: {
    format: 'es',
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
