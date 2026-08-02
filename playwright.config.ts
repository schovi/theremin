import { defineConfig, devices } from '@playwright/test';

/**
 * Normally Playwright uses the Chromium build it manages itself (`npm run test:e2e:install`).
 * Sandboxes and CI images that ship their own browser can point at it instead, without
 * editing this file:
 *
 *   PLAYWRIGHT_CHROMIUM_EXECUTABLE=/path/to/chrome npm run test:e2e
 */
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;

/**
 * End-to-end smoke tests run against the production build served by `vite preview`,
 * so the tests exercise the same bundle that ships.
 *
 * Chromium is launched with a fake capture device so `getUserMedia` resolves without
 * a physical camera, and with auto-granted media permissions. Landmarks are injected
 * through the deterministic test hooks exposed on `window.__theremin`.
 */
export default defineConfig({
  testDir: './src/tests/e2e',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  timeout: 60_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: 'http://127.0.0.1:4173',
    trace: 'retain-on-failure',
    video: 'off',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: {
          args: [
            '--use-fake-ui-for-media-stream',
            '--use-fake-device-for-media-stream',
            '--autoplay-policy=no-user-gesture-required',
            // Headless Chromium has no GPU; SwiftShader gives the WebGL context the scene needs.
            '--enable-unsafe-swiftshader',
            '--use-gl=angle',
            '--use-angle=swiftshader',
          ],
          ...(executablePath ? { executablePath } : {}),
        },
        permissions: ['camera'],
      },
    },
  ],
  webServer: {
    command: 'npm run preview',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
