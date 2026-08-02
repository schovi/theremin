/**
 * WebXR capability detection for the optional spatial-AR tier.
 *
 * Two hard rules:
 *
 *  1. **Detection, never sniffing.** Nothing here looks at the user-agent string. A browser
 *     either advertises `immersive-ar` or it does not; anything else is a guess we refuse to
 *     make on the user's behalf.
 *  2. **Never throws, always settles.** This runs during startup on every device, including
 *     jsdom (no `navigator`), locked-down embeds (a `navigator.xr` getter that throws) and
 *     headsets whose runtime can block on `isSessionSupported` indefinitely. Every path
 *     resolves to a valid `XrCapabilities` within the timeout.
 *
 * WebXR global types come from `@types/webxr`, which is pulled into the program transitively
 * by `@types/three` (`renderers/webxr/WebXRManager.d.ts` carries the reference directive).
 */

export interface XrCapabilities {
  /** `navigator.xr` exists at all. */
  present: boolean;
  /** `immersive-ar` reported supported. */
  immersiveAr: boolean;
  /** Optional features we will *request*; presence here means "the UA advertised it or we will try it as optional". */
  hitTest: boolean;
  anchors: boolean;
  depthSensing: boolean;
  domOverlay: boolean;
  localFloor: boolean;
  /** Human-readable reason when immersiveAr is false. */
  reason: string | null;
}

const NO_WEBXR_REASON = 'This browser does not expose the WebXR Device API (navigator.xr).';
const NO_IMMERSIVE_AR_REASON =
  'This device or browser does not support immersive AR sessions (immersive-ar).';
const PROBE_FAILED_REASON = 'The browser could not report immersive AR support.';
const PROBE_TIMEOUT_REASON = 'The browser did not answer the immersive AR support query in time.';

export const UNSUPPORTED_XR: XrCapabilities = Object.freeze({
  present: false,
  immersiveAr: false,
  hitTest: false,
  anchors: false,
  depthSensing: false,
  domOverlay: false,
  localFloor: false,
  reason: NO_WEBXR_REASON,
});

const DEFAULT_DETECT_TIMEOUT_MS = 3000;

/** Read a global by name without ever throwing (some sandboxes install throwing getters). */
function readGlobal(name: string): unknown {
  try {
    if (!(name in globalThis)) return undefined;
    return (globalThis as unknown as Record<string, unknown>)[name];
  } catch {
    return undefined;
  }
}

function hasGlobal(name: string): boolean {
  return readGlobal(name) !== undefined;
}

/** `navigator.xr` if it is reachable, otherwise null. Safe in workers, jsdom and Node. */
function readXrSystem(): XRSystem | null {
  try {
    if (typeof navigator === 'undefined') return null;
    return navigator.xr ?? null;
  } catch {
    // A hostile or partially-implemented `navigator` (throwing getter, revoked proxy).
    return null;
  }
}

/**
 * Best-effort hints for the optional features we intend to *request*.
 *
 * WebXR deliberately provides no way to query optional-feature support before a session
 * exists: `isSessionSupported` only answers for the session *mode*. The global interface
 * checks below tell us the module's script-visible surface was compiled into the browser,
 * which is a decent proxy for "worth asking for" but is NOT a support guarantee — a UA can
 * ship the interfaces and still refuse the feature for this device, this origin or this
 * session. The authoritative answer is whether `requestSession` resolves, and after that,
 * `session.enabledFeatures`. Treat everything here as a hint that shapes the request only.
 */
function readFeatureHints(): Pick<
  XrCapabilities,
  'hitTest' | 'anchors' | 'depthSensing' | 'domOverlay'
> {
  return {
    // Hit testing module: `XRHitTestSource` is the module's marker interface.
    hitTest: hasGlobal('XRHitTestSource'),
    // Anchors module.
    anchors: hasGlobal('XRAnchor'),
    // Depth sensing module. Chromium exposes the base interface and the two concrete ones;
    // check all three so a partial rollout still registers.
    depthSensing:
      hasGlobal('XRDepthInformation') ||
      hasGlobal('XRCPUDepthInformation') ||
      hasGlobal('XRWebGLDepthInformation'),
    // The DOM overlay module adds no constructible global at all (it only contributes the
    // `domOverlay` init dictionary and `session.domOverlayState`), so there is nothing to
    // feature-detect. We report it as "we will try it as optional" whenever a DOM exists;
    // if the UA ignores it, `session.domOverlayState` is simply undefined and the app falls
    // back to in-scene UI.
    domOverlay: typeof document !== 'undefined',
  };
}

type ArProbe =
  | { readonly outcome: 'supported' }
  | { readonly outcome: 'unsupported' }
  | { readonly outcome: 'failed'; readonly reason: string };

/**
 * Ask the UA about `immersive-ar`, bounded by `timeoutMs`. Rejections and hangs are both
 * folded into a `failed` outcome rather than propagating.
 */
function probeImmersiveAr(xr: XRSystem, timeoutMs: number): Promise<ArProbe> {
  return new Promise<ArProbe>((resolve) => {
    let settled = false;
    const settle = (probe: ArProbe): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(probe);
    };

    const timer: ReturnType<typeof setTimeout> = setTimeout(
      () => {
        settle({ outcome: 'failed', reason: PROBE_TIMEOUT_REASON });
      },
      Math.max(0, timeoutMs),
    );

    try {
      if (typeof xr.isSessionSupported !== 'function') {
        settle({ outcome: 'failed', reason: PROBE_FAILED_REASON });
        return;
      }
      const query = xr.isSessionSupported('immersive-ar');
      if (typeof query?.then !== 'function') {
        settle({ outcome: 'failed', reason: PROBE_FAILED_REASON });
        return;
      }
      void Promise.resolve(query).then(
        (supported) => {
          settle({ outcome: supported === true ? 'supported' : 'unsupported' });
        },
        () => {
          // Most commonly a SecurityError from a cross-origin iframe without `xr-spatial-tracking`.
          settle({ outcome: 'failed', reason: PROBE_FAILED_REASON });
        },
      );
    } catch {
      settle({ outcome: 'failed', reason: PROBE_FAILED_REASON });
    }
  });
}

/** Never throws; resolves within `timeoutMs` (default 3000) even if the UA hangs. */
export async function detectXrCapabilities(
  timeoutMs: number = DEFAULT_DETECT_TIMEOUT_MS,
): Promise<XrCapabilities> {
  const xr = readXrSystem();
  if (!xr) return { ...UNSUPPORTED_XR };

  const hints = readFeatureHints();
  const probe = await probeImmersiveAr(xr, timeoutMs);
  const immersiveAr = probe.outcome === 'supported';

  let reason: string | null = null;
  if (probe.outcome === 'unsupported') reason = NO_IMMERSIVE_AR_REASON;
  else if (probe.outcome === 'failed') reason = probe.reason;

  return {
    present: true,
    immersiveAr,
    // Only advertise optional features when the mode itself is usable; otherwise they are
    // noise that could tempt callers into offering AR affordances that cannot work.
    hitTest: immersiveAr && hints.hitTest,
    anchors: immersiveAr && hints.anchors,
    depthSensing: immersiveAr && hints.depthSensing,
    domOverlay: immersiveAr && hints.domOverlay,
    // Hint only. There is no pre-session query for reference-space types; every UA that
    // supports immersive-ar in practice also supports 'local-floor', and we fall back to
    // 'local' at session-creation time if it turns out not to be granted.
    localFloor: immersiveAr,
    reason,
  };
}

/** True when the app should offer the "Enter AR" affordance. */
export function isSpatialArViable(caps: XrCapabilities): boolean {
  return caps.present && caps.immersiveAr;
}

/**
 * Whether raw camera frames are available *during* an XR session, which is what would be
 * required to run MediaPipe hand tracking inside immersive-ar. Currently this needs the
 * WebXR Raw Camera Access module (`camera-access`). Detection only — we never assume it.
 *
 * The module's script surface is `XRView.camera` plus `XRWebGLBinding.getCameraImage()`.
 * Neither is queryable without a live session, so we probe the prototypes instead. As with
 * every other hint here, a positive result means "the interfaces exist", not "the feature
 * will be granted": `camera-access` must still be requested and approved per session.
 */
export function supportsRawCameraAccessDuringXr(): boolean {
  const binding = readGlobal('XRWebGLBinding');
  if (typeof binding === 'function') {
    const proto = (binding as { prototype?: unknown }).prototype;
    if (typeof proto === 'object' && proto !== null && 'getCameraImage' in proto) return true;
  }
  // Secondary signal: Chromium exposes the `XRCamera` interface alongside the module.
  return hasGlobal('XRCamera');
}
