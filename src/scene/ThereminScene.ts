/**
 * Owner of the renderer, camera and every visual subsystem.
 *
 * The camera is deliberately set up so that the world XY plane at z = 0 *is* screen space as
 * defined by `camera/videoCoordinates.ts`: a 45-degree vertical FOV viewed from
 * {@link CAMERA_DISTANCE} spans exactly 1.0 world unit of height, so a world point at z = 0
 * has `world.x === screen.x` and `world.y === screen.y`. Anything off that plane has to be
 * projected explicitly, which is what {@link ThereminScene.getAntennaScreenPositions} does.
 *
 * The renderer draws with a transparent clear colour so the camera video shows through from
 * underneath. There are no shadows, no environment maps and no post-processing; the sense of
 * grounding comes from a single flat contact-shadow ellipse behind the instrument.
 */

import * as THREE from 'three';
import { DEFAULT_PLACEMENT } from '../app/settings';
import type { PlacementSettings } from '../app/settings';
import type { Point2 } from '../tracking/types';
import { clamp } from '../tracking/types';
import { ndcToScreen } from '../camera/videoCoordinates';
import { InteractionZones } from './InteractionZones';
import type { HandVisual } from './InteractionZones';
import { LandmarkOverlay } from './LandmarkOverlay';
import type { OverlayHand } from './LandmarkOverlay';
import { ThereminModel } from './ThereminModel';
import { applyPlacementToObject, clampPlacement } from './SpatialPlacement';

export const CAMERA_FOV = 45;

/**
 * Distance at which the vertical FOV spans exactly 1.0 world unit at z = 0. Keeping this exact
 * is what makes world XY at z = 0 identical to isotropic screen space.
 */
export const CAMERA_DISTANCE = 0.5 / Math.tan(THREE.MathUtils.degToRad(CAMERA_FOV) / 2);

const CAMERA_NEAR = 0.01;
const CAMERA_FAR = 50;
const DEFAULT_ASPECT = 16 / 9;

/** Measured width of the procedural model, in the 1.0-unit-tall screen space. */
const MODEL_WIDTH_UNITS = 0.65;
/** Fraction of the viewport width the instrument may occupy before it is scaled down. */
const MODEL_WIDTH_FRACTION = 0.8;
const MAX_PIXEL_RATIO = 2;
/** A tab that was backgrounded can hand back a huge delta; animations must not jump. */
const MAX_FRAME_DELTA = 0.1;

const EMPTY_HANDS: readonly HandVisual[] = [];

export class SceneUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SceneUnavailableError';
  }
}

export interface ThereminSceneOptions {
  canvas: HTMLCanvasElement;
  reducedMotion?: boolean;
}

export class ThereminScene {
  readonly renderer: THREE.WebGLRenderer;

  readonly scene: THREE.Scene;

  readonly camera: THREE.PerspectiveCamera;

  readonly model: ThereminModel;

  readonly zones: InteractionZones;

  readonly overlay: LandmarkOverlay;

  /** Root the model hangs off; WebXR placement re-parents/re-poses this. */
  readonly root: THREE.Group;

  private readonly hemisphere: THREE.HemisphereLight;

  private readonly keyLight: THREE.DirectionalLight;

  private readonly contactShadow: THREE.Mesh<THREE.CircleGeometry, THREE.MeshBasicMaterial>;

  private reducedMotion: boolean;

  private aspectRatio = DEFAULT_ASPECT;

  /** Last placement requested by the app, before the viewport fit factor is applied. */
  private placement: PlacementSettings = { ...DEFAULT_PLACEMENT };

  private hands: readonly HandVisual[] = EMPTY_HANDS;

  // Preallocated scratch: every per-frame path below writes into these and never allocates.
  private readonly worldScratch = new THREE.Vector3();

  private readonly pitchAnchor = new THREE.Vector3();

  private readonly volumeAnchor = new THREE.Vector3();

  private readonly antennaScreen: { pitch: Point2; volume: Point2 } = {
    pitch: { x: 0, y: 0 },
    volume: { x: 0, y: 0 },
  };

  constructor(options: ThereminSceneOptions) {
    this.reducedMotion = options.reducedMotion ?? false;
    this.renderer = ThereminScene.createRenderer(options.canvas);

    this.camera = new THREE.PerspectiveCamera(CAMERA_FOV, DEFAULT_ASPECT, CAMERA_NEAR, CAMERA_FAR);
    this.camera.position.set(0, 0, CAMERA_DISTANCE);
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(0, 0, 0);
    this.syncCameraMatrices();

    this.scene = new THREE.Scene();

    this.hemisphere = new THREE.HemisphereLight(0xe4edff, 0x14171d, 1.1);
    this.keyLight = new THREE.DirectionalLight(0xffffff, 1.7);
    this.keyLight.position.set(0.55, 0.9, 1.2);
    this.keyLight.castShadow = false;
    this.scene.add(this.hemisphere, this.keyLight);

    this.root = new THREE.Group();
    this.root.name = 'thereminRoot';
    this.scene.add(this.root);

    this.model = new ThereminModel();
    this.root.add(this.model.object3D);

    this.contactShadow = ThereminScene.createContactShadow(this.model);
    this.root.add(this.contactShadow);

    // Zones and landmarks are driven by screen-space coordinates, so they hang off the scene
    // rather than the placement root: placement must not move or scale them.
    this.zones = new InteractionZones();
    this.scene.add(this.zones.object3D);

    this.overlay = new LandmarkOverlay();
    this.scene.add(this.overlay.object3D);
  }

  /**
   * Keep the whole instrument on screen in portrait.
   *
   * The model is authored roughly `MODEL_WIDTH_UNITS` wide in a viewport that is exactly 1.0
   * screen unit tall, so on a narrow phone (aspect ~0.46) it would overflow horizontally
   * before the user has touched anything. This multiplies the user's placement scale by a
   * viewport-derived fit factor, leaving landscape untouched.
   */
  private fitScaleForAspect(): number {
    const usable = this.aspectRatio * MODEL_WIDTH_FRACTION;
    return Math.min(1, usable / MODEL_WIDTH_UNITS);
  }

  private reapplyPlacement(): void {
    const p = clampPlacement(this.placement);
    applyPlacementToObject(this.root, p);
    this.root.scale.multiplyScalar(this.fitScaleForAspect());
  }

  resize(cssWidth: number, cssHeight: number, devicePixelRatio: number): void {
    const width = Math.max(1, Math.floor(cssWidth));
    const height = Math.max(1, Math.floor(cssHeight));
    const ratio = Number.isFinite(devicePixelRatio) ? devicePixelRatio : 1;

    this.renderer.setPixelRatio(clamp(ratio, 1, MAX_PIXEL_RATIO));
    // three refuses (and warns) about resizes while an XR session owns the framebuffer.
    if (!this.renderer.xr.isPresenting) {
      this.renderer.setSize(width, height, false);
    }

    this.aspectRatio = width / height;
    this.camera.aspect = this.aspectRatio;
    this.syncCameraMatrices();
    this.reapplyPlacement();
  }

  get aspect(): number {
    return this.aspectRatio;
  }

  setPlacement(p: PlacementSettings): void {
    this.placement = { ...p };
    this.reapplyPlacement();
  }

  setReducedMotion(v: boolean): void {
    this.reducedMotion = v;
  }

  setRanges(pitch: { near: number; far: number }, volume: { near: number; far: number }): void {
    this.zones.setRanges(pitch, volume);
  }

  /**
   * Screen-space positions of the two antenna anchors. Writes into `out` when supplied;
   * otherwise returns an internal object that is overwritten by the next call.
   */
  getAntennaScreenPositions(out?: { pitch: Point2; volume: Point2 }): {
    pitch: Point2;
    volume: Point2;
  } {
    const target = out ?? this.antennaScreen;
    this.root.updateWorldMatrix(true, true);
    this.projectAnchor(this.model.pitchAntennaTip, target.pitch);
    this.projectAnchor(this.model.volumeAntennaCenter, target.volume);
    return target;
  }

  /**
   * Hands to draw on the next frame. The array is retained by reference until the next call,
   * so callers should not mutate it afterwards.
   */
  updateHands(hands: readonly HandVisual[]): void {
    this.hands = hands;
  }

  setGlow(pitchAmount: number, volumeAmount: number): void {
    this.model.setGlow(pitchAmount, volumeAmount);
  }

  setOverlayEnabled(v: boolean): void {
    this.overlay.setVisible(v);
  }

  updateOverlay(hands: readonly OverlayHand[]): void {
    this.overlay.update(hands);
  }

  /** Advance animations + draw. dtSeconds is clamped internally. */
  render(dtSeconds: number): void {
    const dt = Number.isFinite(dtSeconds) ? clamp(dtSeconds, 0, MAX_FRAME_DELTA) : 0;

    this.model.update(dt, this.reducedMotion);
    this.refreshAnchors();
    this.zones.update(this.hands, dt, this.reducedMotion);

    // In an XR session three's XRManager substitutes its own cameras; passing ours is still
    // correct because the manager only reads it for near/far and layer settings.
    this.renderer.render(this.scene, this.camera);
  }

  dispose(): void {
    this.model.dispose();
    this.zones.dispose();
    this.overlay.dispose();

    this.contactShadow.geometry.dispose();
    this.contactShadow.material.dispose();
    this.hemisphere.dispose();
    this.keyLight.dispose();

    this.root.clear();
    this.scene.clear();
    this.hands = EMPTY_HANDS;

    this.renderer.dispose();
    try {
      this.renderer.forceContextLoss();
    } catch {
      // Some drivers and headless contexts do not expose WEBGL_lose_context; nothing to do.
    }
  }

  /** Re-project the antenna anchors and hand them to the zones, without allocating. */
  private refreshAnchors(): void {
    const screen = this.getAntennaScreenPositions();
    this.pitchAnchor.set(screen.pitch.x, screen.pitch.y, 0);
    this.volumeAnchor.set(screen.volume.x, screen.volume.y, 0);
    this.zones.setAnchors(this.pitchAnchor, this.volumeAnchor);
  }

  private projectAnchor(anchor: THREE.Object3D, out: Point2): void {
    anchor.getWorldPosition(this.worldScratch);
    this.worldScratch.project(this.camera);
    ndcToScreen(this.worldScratch.x, this.worldScratch.y, this.aspectRatio, out);
  }

  /**
   * `Vector3.project` reads `matrixWorldInverse`, which the renderer only refreshes during
   * `render()`. Keep it in sync here so projections are valid before the first frame.
   */
  private syncCameraMatrices(): void {
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld(true);
    this.camera.matrixWorldInverse.copy(this.camera.matrixWorld).invert();
  }

  private static createRenderer(canvas: HTMLCanvasElement): THREE.WebGLRenderer {
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        canvas,
        alpha: true,
        antialias: true,
        powerPreference: 'high-performance',
      });
      const context: WebGLRenderingContext | WebGL2RenderingContext | null = renderer.getContext();
      if (context === null) throw new Error('WebGL context creation returned nothing');
    } catch (error) {
      throw new SceneUnavailableError('WebGL is unavailable in this browser', { cause: error });
    }

    renderer.setClearAlpha(0);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    // Tone mapping would darken the instrument against a bright camera image for no benefit:
    // there is no HDR content in the scene.
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.shadowMap.enabled = false;
    renderer.setPixelRatio(
      clamp(typeof devicePixelRatio === 'number' ? devicePixelRatio : 1, 1, MAX_PIXEL_RATIO),
    );
    return renderer;
  }

  /**
   * A flat, slightly squashed dark ellipse sitting just behind the instrument. Cheaper and more
   * legible over live video than a real shadow map, and it never fights the camera image.
   */
  private static createContactShadow(
    model: ThereminModel,
  ): THREE.Mesh<THREE.CircleGeometry, THREE.MeshBasicMaterial> {
    model.object3D.updateMatrixWorld(true);
    const bounds = new THREE.Box3().setFromObject(model.object3D);
    const centerX = (bounds.min.x + bounds.max.x) / 2;
    const width = Math.max(0.1, bounds.max.x - bounds.min.x);

    const mesh = new THREE.Mesh(
      new THREE.CircleGeometry(1, 48),
      new THREE.MeshBasicMaterial({
        color: 0x000000,
        transparent: true,
        opacity: 0.22,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    mesh.position.set(centerX, bounds.min.y + 0.008, -0.02);
    mesh.scale.set(width * 0.55, 0.05, 1);
    mesh.renderOrder = -1;
    return mesh;
  }
}
