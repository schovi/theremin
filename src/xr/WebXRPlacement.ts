/**
 * Optional Tier 2: an `immersive-ar` session in which the user scans a real surface and taps
 * to plant the theremin in the room.
 *
 * ## Scope, and why hand tracking is deliberately absent
 *
 * This layer places the *model*; it does not play the instrument. MediaPipe hand tracking
 * needs raw camera frames, and an `immersive-ar` session does not expose them: the compositor
 * owns the camera and the page only receives pose data. The WebXR Raw Camera Access module
 * (`camera-access`) would be required to get pixels back, and it is neither widely shipped nor
 * something we are willing to depend on. See `supportsRawCameraAccessDuringXr()` in
 * `WebXRCapabilities` — it exists purely so the app can *report* the situation honestly.
 *
 * Consequently the host app keeps the camera-overlay instrument as the playable mode, and
 * treats AR as a presentation/placement extra. `WebXRPlacement` never touches audio or
 * tracking; the `onFrame` hook is the host's escape hatch if it wants to drive anything of its
 * own while the session runs.
 *
 * ## Robustness contract
 *
 * Every WebXR call is wrapped. Nothing here throws or rejects into the host: failures are
 * reported through `events.onError` as `AppErrorInfo { kind: 'xr-session' }` and `start()`
 * resolves `false`. The per-frame path allocates nothing on our side (all THREE maths run
 * through preallocated scratch objects); the only allocations are the pose/result objects the
 * UA itself hands back.
 */

import {
  DoubleSide,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Quaternion,
  RingGeometry,
  Vector3,
} from 'three';

import type { AppErrorInfo } from '../app/AppStateMachine';
import type { ThereminScene } from '../scene/ThereminScene';
import type { XrCapabilities } from './WebXRCapabilities';
import { isSpatialArViable } from './WebXRCapabilities';

/**
 * Uniform scale applied to `scene.root` while it lives in the room.
 *
 * The model is authored roughly 0.55 units tall against a 1.0-unit-tall screen. WebXR works in
 * metres, so 1.2 puts the instrument at about 0.66 m of body on a ~0.9 m stand — close enough
 * to a real theremin that it reads correctly next to furniture.
 */
export const AR_WORLD_SCALE = 1.2;

/** Reticle dimensions in metres. Small enough not to dominate a tabletop. */
const RETICLE_INNER_RADIUS = 0.055;
const RETICLE_OUTER_RADIUS = 0.075;
const RETICLE_SEGMENTS = 40;
const RETICLE_COLOR = 0x7fd4ff;

/** Clamp for the frame delta so a backgrounded session cannot hand the scene a huge step. */
const MAX_FRAME_DELTA_SECONDS = 0.1;

/** Below this squared horizontal length an axis is considered vertical for yaw extraction. */
const YAW_EPSILON = 1e-6;

const WORLD_UP = new Vector3(0, 1, 0);

export type XrPlacementPhase = 'idle' | 'starting' | 'scanning' | 'placed' | 'ended';

export interface WebXRPlacementEvents {
  onPhase(phase: XrPlacementPhase): void;
  onError(error: AppErrorInfo): void;
  /** Fired when the session ends for any reason (user exit, UA policy, error). */
  onSessionEnd(): void;
  /** Optional per-frame hook so the host app can drive audio/tracking inside XR. */
  onFrame?(timeMs: number, frame: XRFrame): void;
}

export interface WebXRPlacementOptions {
  scene: ThereminScene;
  capabilities: XrCapabilities;
  /** Element used for `dom-overlay` when available (usually the UI root). */
  domOverlayRoot?: HTMLElement;
  events: WebXRPlacementEvents;
}

/** `navigator.xr` if it is reachable, otherwise null. Never throws. */
function readXrSystem(): XRSystem | null {
  try {
    if (typeof navigator === 'undefined') return null;
    return navigator.xr ?? null;
  } catch {
    // Partially-implemented or hostile `navigator` (throwing getter, revoked proxy).
    return null;
  }
}

export class WebXRPlacement {
  private readonly scene: ThereminScene;

  private readonly capabilities: XrCapabilities;

  private readonly events: WebXRPlacementEvents;

  private readonly domOverlayRoot: HTMLElement | undefined;

  private state: XrPlacementPhase = 'idle';

  private session: XRSession | null = null;

  private referenceSpace: XRReferenceSpace | null = null;

  private hitTestSource: XRHitTestSource | null = null;

  private anchor: XRAnchor | null = null;

  private reticle: Mesh<RingGeometry, MeshBasicMaterial> | null = null;

  /** Set by the `select` handler, consumed by the next frame that has a valid hit. */
  private placementRequested = false;

  private lastFrameTimeMs: number | null = null;

  private disposed = false;

  /** Deduplicates per-frame warnings so a broken UA cannot flood the console at 90 Hz. */
  private readonly warned = new Set<string>();

  // --- pre-XR transform of `scene.root`, restored verbatim when the session ends ---------
  private readonly savedPosition = new Vector3();
  private readonly savedQuaternion = new Quaternion();
  private readonly savedScale = new Vector3(1, 1, 1);
  private savedVisible = true;
  private savedTransformValid = false;

  // --- frame-loop scratch; nothing below is allocated per frame --------------------------
  private readonly scratchMatrix = new Matrix4();
  private readonly scratchPosition = new Vector3();
  private readonly scratchQuaternion = new Quaternion();
  private readonly scratchScale = new Vector3();
  private readonly scratchAxis = new Vector3();

  constructor(options: WebXRPlacementOptions) {
    this.scene = options.scene;
    this.capabilities = options.capabilities;
    this.events = options.events;
    this.domOverlayRoot = options.domOverlayRoot;
  }

  get phase(): XrPlacementPhase {
    return this.state;
  }

  /**
   * True while an XR session owns the render loop. The host must suspend its own rAF loop for
   * exactly this window, and resume it on `onSessionEnd`.
   */
  get active(): boolean {
    return this.session !== null;
  }

  /** Requests the session. Resolves false (and reports a typed error) instead of throwing. */
  async start(): Promise<boolean> {
    if (this.disposed) return false;
    if (this.session) return true;
    if (this.state === 'starting') return false;

    if (!isSpatialArViable(this.capabilities)) {
      this.reportError(
        this.capabilities.reason ?? 'Immersive AR is not available on this device.',
        undefined,
      );
      return false;
    }

    const xr = readXrSystem();
    if (!xr || typeof xr.requestSession !== 'function') {
      this.reportError(
        'This browser does not expose the WebXR Device API (navigator.xr).',
        undefined,
      );
      return false;
    }

    this.setPhase('starting');
    this.enableRendererXr();

    // Three tiers of ambition. Some runtimes reject the whole request when a single optional
    // feature is unknown to them rather than silently dropping it, so degrade and retry.
    const attempts = this.buildSessionInits();
    let session: XRSession | null = null;
    let acceptedInit: XRSessionInit | null = null;
    let lastError: unknown;

    for (const init of attempts) {
      try {
        session = await xr.requestSession('immersive-ar', init);
        acceptedInit = init;
        break;
      } catch (error) {
        lastError = error;
      }
    }

    if (!session || !acceptedInit) {
      this.disableRendererXr();
      this.setPhase('idle');
      this.reportError(
        'Could not start an immersive AR session. Check that the headset or phone is ready and that AR permission was granted.',
        lastError,
      );
      return false;
    }

    this.session = session;
    session.addEventListener('end', this.handleSessionEnd);
    session.addEventListener('select', this.handleSelect);

    try {
      await this.attachSession(session, acceptedInit);
    } catch (error) {
      this.reportError('The immersive AR session could not be attached to the renderer.', error);
      this.forceEnd();
      return false;
    }

    return true;
  }

  async end(): Promise<void> {
    const session = this.session;
    if (!session) return;
    try {
      await session.end();
    } catch (error) {
      this.warnOnce('session-end', error);
    }
    // Not every runtime dispatches 'end' for a programmatic exit; make teardown deterministic.
    this.handleSessionEnd();
  }

  /** Drop the current anchor/pose so the user can re-place. */
  resetPlacement(): void {
    this.placementRequested = false;
    this.deleteAnchor();
    if (!this.session || this.disposed) return;
    // Hide the instrument again so the room is clear while the user re-scans.
    this.setRootVisible(false);
    this.setReticleVisible(false);
    this.setPhase('scanning');
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    const session = this.session;
    if (session) {
      this.cleanupSession();
      try {
        void session.end().catch(() => undefined);
      } catch {
        // Already ending or ended; nothing further to do.
      }
    }

    const reticle = this.reticle;
    this.reticle = null;
    if (reticle) {
      try {
        reticle.removeFromParent();
        reticle.geometry.dispose();
        reticle.material.dispose();
      } catch (error) {
        console.warn('[xr] reticle disposal failed', error);
      }
    }

    this.warned.clear();
  }

  // -----------------------------------------------------------------------------------------
  // Session setup
  // -----------------------------------------------------------------------------------------

  /**
   * The optional-feature ladder. `requiredFeatures` stays empty on purpose: nothing here is
   * load-bearing enough to justify refusing the user a session.
   */
  private buildSessionInits(): XRSessionInit[] {
    const caps = this.capabilities;
    const overlayRoot = this.domOverlayRoot;

    const optionalFeatures: string[] = [];
    if (caps.localFloor) optionalFeatures.push('local-floor');
    if (caps.hitTest) optionalFeatures.push('hit-test');
    if (caps.anchors) optionalFeatures.push('anchors');
    if (caps.domOverlay && overlayRoot) optionalFeatures.push('dom-overlay');
    if (caps.depthSensing) optionalFeatures.push('depth-sensing');

    const primary: XRSessionInit = { requiredFeatures: [], optionalFeatures };
    // The init dictionaries are only meaningful — and on some runtimes only tolerated — when
    // their feature is actually being requested.
    if (overlayRoot && optionalFeatures.includes('dom-overlay')) {
      primary.domOverlay = { root: overlayRoot };
    }
    if (optionalFeatures.includes('depth-sensing')) {
      primary.depthSensing = {
        usagePreference: ['cpu-optimized'],
        dataFormatPreference: ['luminance-alpha'],
      };
    }

    return [
      primary,
      { requiredFeatures: [], optionalFeatures: ['local-floor', 'hit-test'] },
      { requiredFeatures: [], optionalFeatures: [] },
    ];
  }

  /**
   * Bind the granted session to the renderer and stand up hit testing. Only a failure of
   * `renderer.xr.setSession` is fatal (and rethrown); everything else degrades.
   */
  private async attachSession(session: XRSession, init: XRSessionInit): Promise<void> {
    const renderer = this.scene.renderer;

    // `enabledFeatures` is the authoritative answer when the UA provides it; otherwise fall
    // back to what this particular attempt asked for.
    const requestedLocalFloor = (init.optionalFeatures ?? []).includes('local-floor');
    const enabled = session.enabledFeatures;
    const localFloor = enabled ? enabled.includes('local-floor') : requestedLocalFloor;
    this.setReferenceSpaceType(localFloor ? 'local-floor' : 'local');

    await renderer.xr.setSession(session);

    this.referenceSpace = await this.resolveReferenceSpace(
      session,
      localFloor ? ['local-floor', 'local'] : ['local'],
    );
    await this.setupHitTesting(session);

    this.ensureReticle();
    this.saveRootTransform();
    // Nothing is placed yet, so keep the room clear: only the reticle should be visible.
    this.setRootVisible(false);

    this.lastFrameTimeMs = null;
    // From here the XR session drives rendering; the host's own rAF loop must stay parked
    // until `onSessionEnd`.
    renderer.setAnimationLoop(this.handleXrFrame);
    this.setPhase('scanning');
  }

  private async resolveReferenceSpace(
    session: XRSession,
    types: readonly XRReferenceSpaceType[],
  ): Promise<XRReferenceSpace | null> {
    for (const type of types) {
      try {
        return await session.requestReferenceSpace(type);
      } catch {
        // Not offered by this runtime; try the next-best space.
      }
    }
    return null;
  }

  private async setupHitTesting(session: XRSession): Promise<void> {
    const requestHitTestSource = session.requestHitTestSource;
    if (typeof requestHitTestSource !== 'function') {
      // Hit-test module absent or not granted: the user can still enter AR, they just get no
      // reticle, and placement stays unavailable.
      this.warnOnce('hit-test-unavailable', 'requestHitTestSource is not implemented');
      return;
    }
    try {
      const viewerSpace = await session.requestReferenceSpace('viewer');
      const pending = requestHitTestSource.call(session, { space: viewerSpace });
      if (!pending) return;
      const source = await pending;
      if (this.disposed || this.session !== session) {
        source.cancel();
        return;
      }
      this.hitTestSource = source;
    } catch (error) {
      this.warnOnce('hit-test-source', error);
    }
  }

  // -----------------------------------------------------------------------------------------
  // Frame loop
  // -----------------------------------------------------------------------------------------

  /**
   * `three` types the frame as non-optional, but it is genuinely absent outside a session, so
   * the parameter is widened and guarded.
   */
  private readonly handleXrFrame = (timeMs: number, frame: XRFrame | undefined): void => {
    if (this.disposed) return;

    const previous = this.lastFrameTimeMs;
    this.lastFrameTimeMs = timeMs;
    const dt =
      previous === null
        ? 0
        : Math.min(MAX_FRAME_DELTA_SECONDS, Math.max(0, (timeMs - previous) / 1000));

    if (frame) {
      try {
        this.updateFromFrame(frame);
      } catch (error) {
        this.warnOnce('frame-update', error);
      }
      try {
        this.events.onFrame?.(timeMs, frame);
      } catch (error) {
        this.warnOnce('on-frame-hook', error);
      }
    }

    try {
      this.scene.render(dt);
    } catch (error) {
      this.warnOnce('scene-render', error);
    }
  };

  private updateFromFrame(frame: XRFrame): void {
    const refSpace = this.currentReferenceSpace();
    if (!refSpace) return;

    // Anchored: the runtime owns the truth about where the instrument is, every frame.
    const anchor = this.anchor;
    if (anchor) {
      const pose = frame.getPose(anchor.anchorSpace, refSpace);
      if (pose) this.applyUprightPose(pose.transform.matrix);
      return;
    }

    // Placed without an anchor (anchors module unavailable): leave the pose where it landed.
    if (this.state === 'placed') return;

    const source = this.hitTestSource;
    if (!source) {
      this.setReticleVisible(false);
      return;
    }

    const hit = frame.getHitTestResults(source)[0];
    if (!hit) {
      this.setReticleVisible(false);
      return;
    }
    const pose = hit.getPose(refSpace);
    if (!pose) {
      this.setReticleVisible(false);
      return;
    }

    if (this.placementRequested) {
      this.commitPlacement(hit, pose.transform.matrix);
      return;
    }

    const reticle = this.reticle;
    if (reticle) {
      reticle.matrix.fromArray(pose.transform.matrix);
      reticle.visible = true;
    }
  }

  /**
   * Prefer the space `three` is rendering against — poses resolved in any other space would
   * disagree with the XR camera. Falls back to our own if the manager has not published one.
   */
  private currentReferenceSpace(): XRReferenceSpace | null {
    try {
      const fromRenderer = this.scene.renderer.xr.getReferenceSpace();
      if (fromRenderer) return fromRenderer;
    } catch {
      // Renderer torn down mid-frame; use the space we requested ourselves.
    }
    return this.referenceSpace;
  }

  private commitPlacement(hit: XRHitTestResult, matrix: ArrayLike<number>): void {
    this.placementRequested = false;
    this.applyUprightPose(matrix);
    this.setRootVisible(true);
    this.setReticleVisible(false);
    this.setPhase('placed');
    this.requestAnchor(hit);
  }

  /**
   * Ask the runtime to anchor the placement. Optional in every sense: the method may not
   * exist, may return nothing, and may reject. Without an anchor the instrument simply keeps
   * the static pose it was given, which drifts with the reference space but still looks right.
   */
  private requestAnchor(hit: XRHitTestResult): void {
    const createAnchor = hit.createAnchor;
    if (typeof createAnchor !== 'function') return;

    let pending: Promise<XRAnchor>;
    try {
      pending = createAnchor.call(hit);
    } catch (error) {
      this.warnOnce('create-anchor', error);
      return;
    }
    if (typeof pending?.then !== 'function') return;

    void pending.then(
      (anchor) => {
        // The session may have ended, or the user may have reset, while we waited.
        if (this.disposed || !this.session || this.state !== 'placed') {
          try {
            anchor.delete();
          } catch {
            // Anchor already invalidated with the session.
          }
          return;
        }
        this.anchor = anchor;
      },
      (error: unknown) => {
        this.warnOnce('create-anchor', error);
      },
    );
  }

  /**
   * Drive `scene.root` from an XR pose matrix, keeping the instrument upright: position and
   * yaw are taken from the pose, pitch and roll are discarded. A theremin leaning with the
   * slope of a table is wrong in a way users read instantly.
   */
  private applyUprightPose(matrix: ArrayLike<number>): void {
    const root = this.scene.root;
    this.scratchMatrix.fromArray(matrix);
    this.scratchMatrix.decompose(this.scratchPosition, this.scratchQuaternion, this.scratchScale);

    root.position.copy(this.scratchPosition);
    root.quaternion.setFromAxisAngle(WORLD_UP, this.uprightYaw(this.scratchQuaternion));
    root.scale.setScalar(AR_WORLD_SCALE);
    root.updateMatrix();
  }

  /** Heading of a pose once flattened onto the horizontal plane, in radians. */
  private uprightYaw(orientation: Quaternion): number {
    // Rotating (0,0,-1) by a yaw of t yields (-sin t, 0, -cos t).
    const forward = this.scratchAxis.set(0, 0, -1).applyQuaternion(orientation);
    if (forward.x * forward.x + forward.z * forward.z > YAW_EPSILON) {
      return Math.atan2(-forward.x, -forward.z);
    }
    // Forward points (near) straight up or down — typical for a floor hit whose local -Z is
    // the surface normal. The right axis is horizontal in that case: (1,0,0) -> (cos t, 0, -sin t).
    const right = this.scratchAxis.set(1, 0, 0).applyQuaternion(orientation);
    if (right.x * right.x + right.z * right.z > YAW_EPSILON) {
      return Math.atan2(-right.z, right.x);
    }
    return 0;
  }

  private readonly handleSelect = (): void => {
    if (this.disposed || !this.session) return;
    if (this.state !== 'scanning') return;
    // Never place from inside the event handler: an XRHitTestResult is only valid for the
    // frame that produced it, and `createAnchor()` requires an active frame. Latch the intent
    // and let the next frame callback act on a fresh, valid hit.
    this.placementRequested = true;
  };

  // -----------------------------------------------------------------------------------------
  // Teardown
  // -----------------------------------------------------------------------------------------

  private readonly handleSessionEnd = (): void => {
    // Idempotent: 'end' can arrive after an explicit `end()` has already cleaned up.
    if (!this.session) return;
    this.cleanupSession();
    if (this.disposed) return;
    this.setPhase('ended');
    try {
      this.events.onSessionEnd();
    } catch (error) {
      console.error('[xr] onSessionEnd handler failed', error);
    }
  };

  /** End the session without waiting for it, then tear down immediately. */
  private forceEnd(): void {
    const session = this.session;
    if (!session) return;
    try {
      void session.end().catch(() => undefined);
    } catch {
      // Session already ending; teardown below still runs.
    }
    this.handleSessionEnd();
  }

  private cleanupSession(): void {
    const session = this.session;
    this.session = null;
    this.placementRequested = false;
    this.lastFrameTimeMs = null;

    if (session) {
      try {
        session.removeEventListener('end', this.handleSessionEnd);
        session.removeEventListener('select', this.handleSelect);
      } catch {
        // Detached session object; the listeners die with it.
      }
    }

    const source = this.hitTestSource;
    this.hitTestSource = null;
    if (source) {
      try {
        source.cancel();
      } catch {
        // Already cancelled with the session.
      }
    }

    this.deleteAnchor();
    this.referenceSpace = null;
    this.setReticleVisible(false);

    try {
      this.scene.renderer.setAnimationLoop(null);
    } catch (error) {
      this.warnOnce('clear-animation-loop', error);
    }
    this.disableRendererXr();
    this.restoreRootTransform();
  }

  private deleteAnchor(): void {
    const anchor = this.anchor;
    this.anchor = null;
    if (!anchor) return;
    try {
      anchor.delete();
    } catch {
      // Anchor already invalidated by the runtime.
    }
  }

  // -----------------------------------------------------------------------------------------
  // Small guarded helpers
  // -----------------------------------------------------------------------------------------

  private enableRendererXr(): void {
    try {
      this.scene.renderer.xr.enabled = true;
    } catch (error) {
      this.warnOnce('renderer-xr-enable', error);
    }
    this.setReferenceSpaceType('local-floor');
  }

  private disableRendererXr(): void {
    try {
      this.scene.renderer.xr.enabled = false;
    } catch {
      // Renderer already disposed.
    }
  }

  private setReferenceSpaceType(type: XRReferenceSpaceType): void {
    try {
      this.scene.renderer.xr.setReferenceSpaceType(type);
    } catch (error) {
      this.warnOnce(`reference-space-type:${type}`, error);
      if (type !== 'local') this.setReferenceSpaceType('local');
    }
  }

  private ensureReticle(): void {
    if (this.reticle || this.disposed) return;
    try {
      // Built once and reused for the lifetime of the instance; disposed in `dispose()`.
      const geometry = new RingGeometry(
        RETICLE_INNER_RADIUS,
        RETICLE_OUTER_RADIUS,
        RETICLE_SEGMENTS,
      );
      // Authored in the XY plane; lay it flat so it hugs horizontal surfaces.
      geometry.rotateX(-Math.PI / 2);
      const material = new MeshBasicMaterial({
        color: RETICLE_COLOR,
        side: DoubleSide,
        transparent: true,
        opacity: 0.9,
        depthTest: false,
      });
      const mesh = new Mesh(geometry, material);
      mesh.matrixAutoUpdate = false; // Poses are written straight into `mesh.matrix`.
      mesh.renderOrder = 10;
      mesh.visible = false;
      this.scene.scene.add(mesh);
      this.reticle = mesh;
    } catch (error) {
      this.warnOnce('reticle-create', error);
    }
  }

  private setReticleVisible(visible: boolean): void {
    if (this.reticle) this.reticle.visible = visible;
  }

  private setRootVisible(visible: boolean): void {
    try {
      this.scene.root.visible = visible;
    } catch {
      // Scene torn down; nothing to show or hide.
    }
  }

  private saveRootTransform(): void {
    if (this.savedTransformValid) return;
    try {
      const root = this.scene.root;
      this.savedPosition.copy(root.position);
      this.savedQuaternion.copy(root.quaternion);
      this.savedScale.copy(root.scale);
      this.savedVisible = root.visible;
      this.savedTransformValid = true;
    } catch (error) {
      this.warnOnce('save-root-transform', error);
    }
  }

  /** Put `scene.root` back exactly as overlay mode left it. */
  private restoreRootTransform(): void {
    if (!this.savedTransformValid) return;
    this.savedTransformValid = false;
    try {
      const root = this.scene.root;
      root.position.copy(this.savedPosition);
      root.quaternion.copy(this.savedQuaternion);
      root.scale.copy(this.savedScale);
      root.visible = this.savedVisible;
      root.updateMatrix();
    } catch (error) {
      this.warnOnce('restore-root-transform', error);
    }
  }

  private setPhase(next: XrPlacementPhase): void {
    if (this.state === next) return;
    this.state = next;
    try {
      this.events.onPhase(next);
    } catch (error) {
      console.error('[xr] onPhase handler failed', error);
    }
  }

  private reportError(message: string, cause: unknown): void {
    const info: AppErrorInfo = { kind: 'xr-session', message, recoverable: true, cause };
    try {
      this.events.onError(info);
    } catch (error) {
      console.error('[xr] onError handler failed', error);
    }
  }

  private warnOnce(key: string, error: unknown): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    console.warn(`[xr] ${key}`, error);
  }
}
