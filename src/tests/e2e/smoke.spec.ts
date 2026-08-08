import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

/**
 * End-to-end smoke tests.
 *
 * These run against the production build (`vite preview`) in Chromium with a fake capture
 * device, so `getUserMedia` resolves without hardware. The app is loaded with `?mock=1`,
 * which substitutes only the landmark *source*: coordinate conversion, hand identity,
 * smoothing, control mapping and the readout all run exactly as they do in production.
 *
 * Landmarks are injected through `window.__theremin`, the app's namespaced test hook.
 */

/** Palm position in MediaPipe image-normalized coordinates. */
interface HandSpec {
  x: number;
  y: number;
  scale?: number;
  /** 0 = flat open hand, 1 = closed fist. Drives the gestural vibrato. */
  curl?: number;
}

const VIEWPORT = { width: 1280, height: 720 };

/**
 * With the default mirrored front camera, a 640x480 frame covering a 1280x720 stage, and the
 * default placement, these image coordinates put a hand near each antenna. Derived from the
 * documented coordinate pipeline; the tests assert on relative behaviour, not on these exact
 * numbers, so small model changes cannot make them brittle.
 */
const NEAR_PITCH: HandSpec = { x: 0.33, y: 0.34 };
const FAR_FROM_PITCH: HandSpec = { x: 0.08, y: 0.85 };
const NEAR_VOLUME: HandSpec = { x: 0.72, y: 0.55 };
const FAR_FROM_VOLUME: HandSpec = { x: 0.95, y: 0.9 };

async function gotoApp(page: Page, query = '?mock=1'): Promise<void> {
  await page.setViewportSize(VIEWPORT);
  await page.goto(`/${query}`);
  await expect(page.getByTestId('intro-panel')).toBeVisible();
}

/**
 * Inject the same hand configuration repeatedly over `durationMs` of real time.
 *
 * Real elapsed time matters: the One Euro filter is driven by frame timestamps, so a tight
 * synchronous loop would produce near-zero dt and the smoothed value would barely move.
 */
async function holdHands(page: Page, hands: HandSpec[], durationMs = 700): Promise<void> {
  const interval = 25;
  const iterations = Math.max(1, Math.round(durationMs / interval));
  for (let i = 0; i < iterations; i += 1) {
    await page.evaluate((specs) => {
      window.__theremin?.injectHands(specs);
    }, hands);
    await page.waitForTimeout(interval);
  }
}

async function readFrequency(page: Page): Promise<number> {
  const text = await page.getByTestId('frequency-value').textContent();
  return Number.parseFloat(text ?? 'NaN');
}

async function readVolume(page: Page): Promise<number> {
  const text = await page.getByTestId('volume-value').textContent();
  return Number.parseFloat(text ?? 'NaN');
}

async function reachReadyState(page: Page): Promise<void> {
  await page.getByTestId('enable-camera').click();
  // Placement is entered once, the first time the instrument is armed.
  const confirm = page.getByTestId('confirm-placement');
  await expect(confirm).toBeVisible({ timeout: 30_000 });
  await confirm.click();
  await expect(page.getByTestId('transport')).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => window.__theremin?.getState()), { timeout: 15_000 })
    .not.toBe('placement');
}

test.describe('Virtual Theremin', () => {
  test('loads and explains what it does before touching the camera', async ({ page }) => {
    // Count getUserMedia calls so "no camera until you opt in" is actually verified rather
    // than assumed.
    await page.addInitScript(() => {
      const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      (window as { __gumCalls?: number }).__gumCalls = 0;
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
        configurable: true,
        value: (constraints: MediaStreamConstraints) => {
          const counter = window as { __gumCalls?: number; __gumAudio?: boolean };
          counter.__gumCalls = (counter.__gumCalls ?? 0) + 1;
          counter.__gumAudio = Boolean(constraints.audio);
          return original(constraints);
        },
      });
    });

    await gotoApp(page);

    await expect(page.getByTestId('state-title')).toContainText(/theremin/i);

    const intro = page.getByTestId('intro-panel');
    // The privacy promise is a product requirement, not decoration.
    await expect(intro).toContainText(/never leaves this device|processed locally/i);
    await expect(intro).toContainText(/microphone/i);
    await expect(page.getByTestId('enable-camera')).toBeEnabled();

    expect(await page.evaluate(() => (window as { __gumCalls?: number }).__gumCalls)).toBe(0);

    await page.getByTestId('enable-camera').click();
    await expect
      .poll(() => page.evaluate(() => (window as { __gumCalls?: number }).__gumCalls ?? 0), {
        timeout: 15_000,
      })
      .toBeGreaterThan(0);
    // The instrument makes sound but must never ask to listen.
    expect(await page.evaluate(() => (window as { __gumAudio?: boolean }).__gumAudio)).toBe(false);
  });

  test('shows a recovery path when camera permission is denied', async ({ page }) => {
    await page.addInitScript(() => {
      const error = new Error('Permission denied by test');
      error.name = 'NotAllowedError';
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
        configurable: true,
        value: () => Promise.reject(error),
      });
    });

    await gotoApp(page);
    await page.getByTestId('enable-camera').click();

    await expect(page.getByTestId('permission-denied-panel')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('permission-denied-panel')).toContainText(/camera/i);
    await expect(page.getByTestId('retry-camera')).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => window.__theremin?.getState()))
      .toBe('permissionDenied');
  });

  test('reaches the ready state with a mocked camera and landmark source', async ({ page }) => {
    await gotoApp(page);
    await reachReadyState(page);

    // No hands injected yet, so the app reports that it cannot see any.
    await expect
      .poll(() => page.evaluate(() => window.__theremin?.getState()), { timeout: 10_000 })
      .toBe('noHands');
    await expect(page.getByTestId('no-hands-badge')).toBeVisible();

    await holdHands(page, [NEAR_PITCH, NEAR_VOLUME], 500);

    await expect
      .poll(() => page.evaluate(() => window.__theremin?.getReadout().handCount), { timeout: 5000 })
      .toBe(2);
    await expect(page.getByTestId('hand-count')).toContainText('2');
    await expect.poll(() => page.evaluate(() => window.__theremin?.getState())).toBe('ready');
  });

  test('pitch readout responds to the pitch hand approaching the antenna', async ({ page }) => {
    await gotoApp(page);
    await reachReadyState(page);

    // Establish the role assignment with the pitch hand near the pitch antenna, then pull it
    // away so we start from the low end of the range.
    await holdHands(page, [NEAR_PITCH, NEAR_VOLUME], 400);
    await holdHands(page, [FAR_FROM_PITCH, NEAR_VOLUME], 900);
    const far = await readFrequency(page);

    await holdHands(page, [NEAR_PITCH, NEAR_VOLUME], 900);
    const near = await readFrequency(page);

    expect(Number.isFinite(far)).toBe(true);
    expect(Number.isFinite(near)).toBe(true);
    // Closer to the antenna must mean a higher pitch, by a musically obvious margin.
    expect(near).toBeGreaterThan(far * 1.5);
    // And it must stay inside the configured range.
    const settings = await page.evaluate(() => window.__theremin?.getSettings());
    expect(near).toBeLessThanOrEqual((settings?.maxFrequency ?? 1760) + 1);
    expect(far).toBeGreaterThanOrEqual((settings?.minFrequency ?? 110) - 1);

    await expect(page.getByTestId('note-name')).not.toHaveText('—');
  });

  test('volume readout responds to the volume hand moving away from the loop', async ({ page }) => {
    await gotoApp(page);
    await reachReadyState(page);

    await holdHands(page, [NEAR_PITCH, NEAR_VOLUME], 900);
    const quiet = await readVolume(page);

    await holdHands(page, [NEAR_PITCH, FAR_FROM_VOLUME], 900);
    const loud = await readVolume(page);

    expect(Number.isFinite(quiet)).toBe(true);
    expect(Number.isFinite(loud)).toBe(true);
    expect(loud).toBeGreaterThan(quiet);
  });

  test('losing both hands fades the output to silence', async ({ page }) => {
    await gotoApp(page);
    await reachReadyState(page);

    await holdHands(page, [NEAR_PITCH, FAR_FROM_VOLUME], 900);
    expect(await readVolume(page)).toBeGreaterThan(0);

    await page.evaluate(() => window.__theremin?.clearHands());
    // Hold (160 ms) plus fade (260 ms) plus slack.
    await expect
      .poll(() => page.evaluate(() => window.__theremin?.getReadout().volumeNormalized ?? 1), {
        timeout: 5000,
      })
      .toBeLessThan(0.001);
    await expect(page.getByTestId('volume-value')).toHaveText('0');
  });

  test('diagnostics panel can be toggled and reports live figures', async ({ page }) => {
    await gotoApp(page);
    await reachReadyState(page);
    await holdHands(page, [NEAR_PITCH, NEAR_VOLUME], 400);

    await expect(page.getByTestId('diagnostics-panel')).toBeHidden();
    // Diagnostics live in the secondary transport row, which is collapsed while playing.
    await expect(page.getByTestId('transport-more')).toBeHidden();
    await page.getByTestId('more-toggle').click();
    await expect(page.getByTestId('transport-more')).toBeVisible();
    await page.getByTestId('diagnostics-toggle').click();
    const panel = page.getByTestId('diagnostics-panel');
    await expect(panel).toBeVisible();

    await expect
      .poll(
        async () =>
          Number.parseFloat((await page.getByTestId('diag-render-fps').textContent()) ?? '0'),
        {
          timeout: 10_000,
        },
      )
      .toBeGreaterThan(1);
    await expect(page.getByTestId('diag-tier')).toContainText(/camera/i);
    await expect(page.getByTestId('diag-resolution')).toContainText('640');
  });

  test('swap hands exchanges the pitch and volume assignment', async ({ page }) => {
    await gotoApp(page);
    await reachReadyState(page);
    await holdHands(page, [NEAR_PITCH, NEAR_VOLUME], 700);

    const before = await readFrequency(page);
    await page.getByTestId('swap-hands').click();
    await holdHands(page, [NEAR_PITCH, NEAR_VOLUME], 700);
    const after = await readFrequency(page);

    expect(await page.evaluate(() => window.__theremin?.getSettings().swapHands)).toBe(true);
    // The hand now driving pitch is the one parked by the volume loop, which is much further
    // from the pitch antenna, so the frequency must drop noticeably.
    expect(after).toBeLessThan(before);
  });

  test('labels each hand with the control it is driving', async ({ page }) => {
    await gotoApp(page);
    await reachReadyState(page);

    await expect(page.getByTestId('hand-tag-pitch')).toBeHidden();
    await holdHands(page, [NEAR_PITCH, NEAR_VOLUME], 600);

    const pitchTag = page.getByTestId('hand-tag-pitch');
    const volumeTag = page.getByTestId('hand-tag-volume');
    await expect(pitchTag).toBeVisible();
    await expect(volumeTag).toBeVisible();

    // The labels are pinned to the hands, so they sit on opposite sides of the stage.
    const pitchBox = await pitchTag.boundingBox();
    const volumeBox = await volumeTag.boundingBox();
    expect(pitchBox).not.toBeNull();
    expect(volumeBox).not.toBeNull();
    expect(Math.abs(pitchBox!.x - volumeBox!.x)).toBeGreaterThan(100);

    await page.evaluate(() => window.__theremin?.clearHands());
    await expect(pitchTag).toBeHidden();
  });

  test('opening the pitch hand widens the vibrato', async ({ page }) => {
    await gotoApp(page);
    await reachReadyState(page);

    await holdHands(page, [{ ...NEAR_PITCH, curl: 1 }, NEAR_VOLUME], 700);
    const closed = await page.evaluate(() => window.__theremin?.getReadout().vibrato ?? -1);

    await holdHands(page, [{ ...NEAR_PITCH, curl: 0 }, NEAR_VOLUME], 900);
    const open = await page.evaluate(() => window.__theremin?.getReadout().vibrato ?? -1);

    expect(closed).toBeLessThan(0.1);
    expect(open).toBeGreaterThan(0.8);
    expect(await page.evaluate(() => window.__theremin?.getSettings().vibratoMode)).toBe('hand');

    // A fixed preset ignores the hand entirely.
    await page.evaluate(() => window.__theremin?.updateSettings({ vibratoMode: 'gentle' }));
    await holdHands(page, [{ ...NEAR_PITCH, curl: 1 }, NEAR_VOLUME], 400);
    const preset = await page.evaluate(() => window.__theremin?.getReadout().vibrato ?? -1);
    expect(preset).toBeGreaterThan(0.3);
  });

  test('settings open on plain-language controls, with the numbers one level down', async ({
    page,
  }) => {
    await gotoApp(page);
    await reachReadyState(page);

    await expect(page.getByTestId('settings-drawer')).toBeHidden();
    await page.getByTestId('settings-toggle').click();
    const drawer = page.getByTestId('settings-drawer');
    await expect(drawer).toBeVisible();

    // The first screen is choices, not numbers.
    await expect(page.getByTestId('setting-vibrato')).toBeVisible();
    await expect(page.getByTestId('setting-pitch-range')).toBeVisible();
    await expect(page.getByTestId('setting-response')).toBeVisible();
    // Exact frequencies exist, but only for whoever goes looking.
    await expect(page.getByTestId('setting-min-frequency')).toBeHidden();
    await page.getByTestId('settings-advanced').locator('summary').click();
    await expect(page.getByTestId('setting-min-frequency')).toBeVisible();

    // Choosing a named pitch range moves both ends together.
    await drawer.locator('label[for="setting-pitch-range-bright"]').click();
    const settings = await page.evaluate(() => window.__theremin?.getSettings());
    expect(settings?.minFrequency).toBe(220);
    expect(settings?.maxFrequency).toBe(3520);
    await expect(page.getByTestId('setting-min-frequency')).toHaveValue('220');
  });

  test('keyboard shortcuts drive the transport without aiming at a button', async ({ page }) => {
    await gotoApp(page);
    await reachReadyState(page);
    await holdHands(page, [NEAR_PITCH, NEAR_VOLUME], 300);

    expect(await page.evaluate(() => window.__theremin?.getSettings().swapHands)).toBe(false);
    await page.keyboard.press('s');
    expect(await page.evaluate(() => window.__theremin?.getSettings().swapHands)).toBe(true);

    await page.keyboard.press('m');
    expect(await page.evaluate(() => window.__theremin?.getSettings().muted)).toBe(true);

    // Typing into a field must never reach the transport.
    await page.getByTestId('settings-toggle').click();
    await page.getByTestId('setting-sensitivity').focus();
    await page.keyboard.press('m');
    expect(await page.evaluate(() => window.__theremin?.getSettings().muted)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('settings-drawer')).toBeHidden();
  });

  test('settings persist across a reload', async ({ page }) => {
    await gotoApp(page);
    await reachReadyState(page);

    await page.evaluate(() =>
      window.__theremin?.updateSettings({ minFrequency: 220, sensitivity: 2 }),
    );
    // Give the debounced write time to land.
    await page.waitForTimeout(500);
    await page.reload();
    await expect(page.getByTestId('intro-panel')).toBeVisible();

    const settings = await page.evaluate(() => window.__theremin?.getSettings());
    expect(settings?.minFrequency).toBe(220);
    expect(settings?.sensitivity).toBe(2);
  });
});
