/**
 * The virtual hand skeleton drawn over the camera image.
 *
 * This is not a debug view. Seeing a hand rendered on top of your own is what tells you, at a
 * glance, that the instrument can see you, how well it can see you, and — through colour —
 * which of your hands is currently driving which control. It is the app's main piece of
 * feedback, so it is drawn as a real object: tapered bones, glowing joints, brighter finger
 * tips and a soft palm web.
 *
 * Everything is preallocated. Five buffers sized for the worst case at construction time are
 * rewritten in place each frame and exposed through draw ranges, so the overlay costs five
 * draw calls and zero allocations however many hands are on screen.
 *
 * The whole thing sits slightly in front of the instrument (z = 0.02) with depth testing off,
 * so it is always legible. That offset inflates apparent positions by ~1.7% under the scene's
 * perspective camera, which is invisible at this scale.
 */

import * as THREE from 'three';
import { HAND_CONNECTIONS, LANDMARK, PALM_OUTLINE, TIP_LANDMARKS } from '../tracking/types';

export interface OverlayHand {
  /** 21 landmarks in screen space. */
  points: readonly { x: number; y: number }[];
  role: 'pitch' | 'volume' | 'none';
  /** False while the hand is coasting through a detection dropout; drawn faded. */
  visible: boolean;
}

const OVERLAY_Z = 0.02;
const LANDMARKS_PER_HAND = 21;
const DEFAULT_MAX_HANDS = 2;
/** Triangles in the palm fan: one less than the number of outline points, minus the apex. */
const PALM_TRIANGLES = PALM_OUTLINE.length - 2;

const ROLE_COLOR: Readonly<Record<OverlayHand['role'], THREE.Color>> = {
  pitch: new THREE.Color(0xffb057),
  volume: new THREE.Color(0x57d6ff),
  none: new THREE.Color(0xc9d4e6),
};

/** Draw order within the overlay; depth testing is off, so ordering is explicit. */
const ORDER_PALM = 18;
const ORDER_GLOW = 19;
const ORDER_BONES = 20;
const ORDER_JOINTS = 21;
const ORDER_TIPS = 22;

/**
 * Bone thickness at each landmark, relative to the base width.
 *
 * A hand reads as a hand because it tapers: thick across the palm, thin at the finger tips.
 * Indexed by MediaPipe landmark number.
 */
// prettier-ignore
const JOINT_WEIGHT = new Float32Array([
  1.0,                        // wrist
  0.9, 0.8, 0.66, 0.52,       // thumb:  cmc, mcp, ip, tip
  0.9, 0.74, 0.62, 0.5,       // index:  mcp, pip, dip, tip
  0.9, 0.74, 0.62, 0.5,       // middle
  0.88, 0.72, 0.6, 0.48,      // ring
  0.84, 0.68, 0.56, 0.46,     // pinky
]);

/** Base half-width of a bone, in screen units, for a hand of `REFERENCE_SPAN`. */
const BONE_HALF_WIDTH = 0.0055;
/** Palm length (wrist to middle knuckle) of a hand at a comfortable playing distance. */
const REFERENCE_SPAN = 0.115;

const FADED_ALPHA = 0.38;
const BONE_ALPHA = 0.92;
const JOINT_ALPHA = 1;
const GLOW_ALPHA = 0.28;
const TIP_ALPHA = 0.6;
const PALM_ALPHA = 0.17;

/**
 * A soft round dot, generated once, used as the sprite for every joint.
 *
 * `PointsMaterial` draws squares without a texture, which reads as pixel debris over a camera
 * image. A radial alpha ramp costs one 64x64 texture and turns the same draw call into
 * something that looks lit.
 */
function createDotTexture(): THREE.Texture {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  if (context) {
    const gradient = context.createRadialGradient(
      size / 2,
      size / 2,
      0,
      size / 2,
      size / 2,
      size / 2,
    );
    gradient.addColorStop(0, 'rgba(255,255,255,1)');
    gradient.addColorStop(0.55, 'rgba(255,255,255,0.92)');
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    context.fillStyle = gradient;
    context.fillRect(0, 0, size, size);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

/** Position + RGBA colour buffers for one preallocated draw. */
class VertexBuffers {
  readonly geometry = new THREE.BufferGeometry();

  readonly positions: THREE.BufferAttribute;

  readonly colors: THREE.BufferAttribute;

  private cursor = 0;

  constructor(vertexCount: number) {
    this.positions = new THREE.BufferAttribute(new Float32Array(vertexCount * 3), 3);
    this.colors = new THREE.BufferAttribute(new Float32Array(vertexCount * 4), 4);
    this.positions.setUsage(THREE.DynamicDrawUsage);
    this.colors.setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('position', this.positions);
    this.geometry.setAttribute('color', this.colors);
    this.geometry.setDrawRange(0, 0);
  }

  begin(): void {
    this.cursor = 0;
  }

  push(x: number, y: number, color: THREE.Color, alpha: number): void {
    this.positions.setXYZ(this.cursor, x, y, OVERLAY_Z);
    this.colors.setXYZW(this.cursor, color.r, color.g, color.b, alpha);
    this.cursor += 1;
  }

  /** Publish what was written this frame. Returns the vertex count. */
  end(): number {
    this.positions.needsUpdate = true;
    this.colors.needsUpdate = true;
    this.geometry.setDrawRange(0, this.cursor);
    return this.cursor;
  }

  dispose(): void {
    this.geometry.dispose();
  }
}

export class LandmarkOverlay {
  readonly object3D: THREE.Group;

  private readonly maxHands: number;

  private readonly bones: VertexBuffers;

  private readonly joints: VertexBuffers;

  private readonly tips: VertexBuffers;

  private readonly palms: VertexBuffers;

  private readonly boneMesh: THREE.Mesh;

  private readonly palmMesh: THREE.Mesh;

  private readonly jointPoints: THREE.Points;

  private readonly glowPoints: THREE.Points;

  private readonly tipPoints: THREE.Points;

  private readonly materials: THREE.Material[] = [];

  private readonly dotTexture: THREE.Texture;

  constructor(maxHands: number = DEFAULT_MAX_HANDS) {
    this.maxHands = Math.max(1, Math.floor(maxHands));

    this.object3D = new THREE.Group();
    this.object3D.name = 'handSkeleton';
    this.object3D.visible = false;

    this.dotTexture = createDotTexture();

    // Six vertices per bone (two triangles), three per palm triangle.
    this.bones = new VertexBuffers(this.maxHands * HAND_CONNECTIONS.length * 6);
    this.palms = new VertexBuffers(this.maxHands * PALM_TRIANGLES * 3);
    this.joints = new VertexBuffers(this.maxHands * LANDMARKS_PER_HAND);
    this.tips = new VertexBuffers(this.maxHands * TIP_LANDMARKS.length);

    this.boneMesh = new THREE.Mesh(this.bones.geometry, this.surfaceMaterial(BONE_ALPHA));
    this.boneMesh.renderOrder = ORDER_BONES;
    this.boneMesh.frustumCulled = false;

    this.palmMesh = new THREE.Mesh(this.palms.geometry, this.surfaceMaterial(1));
    this.palmMesh.renderOrder = ORDER_PALM;
    this.palmMesh.frustumCulled = false;

    this.jointPoints = new THREE.Points(this.joints.geometry, this.dotMaterial(0.017, 1, false));
    this.jointPoints.renderOrder = ORDER_JOINTS;
    this.jointPoints.frustumCulled = false;

    // Shares the joint buffers: a larger, additive, low-alpha pass reads as a soft halo and
    // costs nothing beyond the draw call.
    this.glowPoints = new THREE.Points(
      this.joints.geometry,
      this.dotMaterial(0.05, GLOW_ALPHA, true),
    );
    this.glowPoints.renderOrder = ORDER_GLOW;
    this.glowPoints.frustumCulled = false;

    this.tipPoints = new THREE.Points(this.tips.geometry, this.dotMaterial(0.026, 1, true));
    this.tipPoints.renderOrder = ORDER_TIPS;
    this.tipPoints.frustumCulled = false;

    this.object3D.add(
      this.palmMesh,
      this.glowPoints,
      this.boneMesh,
      this.jointPoints,
      this.tipPoints,
    );
  }

  private surfaceMaterial(opacity: number): THREE.MeshBasicMaterial {
    const material = new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    this.materials.push(material);
    return material;
  }

  private dotMaterial(size: number, opacity: number, additive: boolean): THREE.PointsMaterial {
    const material = new THREE.PointsMaterial({
      vertexColors: true,
      map: this.dotTexture,
      // World-unit size, so a dot keeps a constant on-screen size across device pixel ratios.
      size,
      sizeAttenuation: true,
      transparent: true,
      opacity,
      blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    this.materials.push(material);
    return material;
  }

  /** `hands[].points` are SCREEN-space landmarks, 21 per hand. Extra hands/points are ignored. */
  update(hands: readonly OverlayHand[]): void {
    this.bones.begin();
    this.palms.begin();
    this.joints.begin();
    this.tips.begin();

    const handCount = Math.min(hands.length, this.maxHands);
    for (let h = 0; h < handCount; h += 1) {
      const hand = hands[h];
      if (hand === undefined) continue;
      if (hand.points.length < LANDMARKS_PER_HAND) continue;
      const color = ROLE_COLOR[hand.role];
      const fade = hand.visible ? 1 : FADED_ALPHA;
      const width = BONE_HALF_WIDTH * this.widthScale(hand);

      this.writePalm(hand, color, fade);
      this.writeBones(hand, color, fade, width);
      this.writeJoints(hand, color, fade);
    }

    const boneVertices = this.bones.end();
    const palmVertices = this.palms.end();
    const jointVertices = this.joints.end();
    const tipVertices = this.tips.end();

    this.boneMesh.visible = boneVertices > 0;
    this.palmMesh.visible = palmVertices > 0;
    this.jointPoints.visible = jointVertices > 0;
    this.glowPoints.visible = jointVertices > 0;
    this.tipPoints.visible = tipVertices > 0;
  }

  /**
   * Bones scale with the hand so a player at the back of the room gets a proportionate
   * skeleton rather than a blob. Clamped: a mis-detected hand must not paint the screen.
   */
  private widthScale(hand: OverlayHand): number {
    const wrist = hand.points[LANDMARK.WRIST];
    const middle = hand.points[LANDMARK.MIDDLE_MCP];
    if (!wrist || !middle) return 1;
    const span = Math.hypot(middle.x - wrist.x, middle.y - wrist.y);
    const scale = span / REFERENCE_SPAN;
    return scale < 0.45 ? 0.45 : scale > 1.8 ? 1.8 : scale;
  }

  private writePalm(hand: OverlayHand, color: THREE.Color, fade: number): void {
    const apex = hand.points[PALM_OUTLINE[0] ?? 0];
    if (!apex) return;
    const alpha = PALM_ALPHA * fade;
    for (let i = 1; i < PALM_OUTLINE.length - 1; i += 1) {
      const a = hand.points[PALM_OUTLINE[i] ?? 0];
      const b = hand.points[PALM_OUTLINE[i + 1] ?? 0];
      if (!a || !b) continue;
      this.palms.push(apex.x, apex.y, color, alpha);
      this.palms.push(a.x, a.y, color, alpha);
      this.palms.push(b.x, b.y, color, alpha);
    }
  }

  private writeBones(hand: OverlayHand, color: THREE.Color, fade: number, halfWidth: number): void {
    for (const connection of HAND_CONNECTIONS) {
      const fromIndex = connection[0];
      const toIndex = connection[1];
      const from = hand.points[fromIndex];
      const to = hand.points[toIndex];
      if (!from || !to) continue;

      const dx = to.x - from.x;
      const dy = to.y - from.y;
      const length = Math.hypot(dx, dy);
      if (length < 1e-6) continue;

      // Perpendicular, scaled per end so the bone tapers along the finger.
      const wFrom = (halfWidth * (JOINT_WEIGHT[fromIndex] ?? 1)) / length;
      const wTo = (halfWidth * (JOINT_WEIGHT[toIndex] ?? 1)) / length;
      const ax = -dy * wFrom;
      const ay = dx * wFrom;
      const bx = -dy * wTo;
      const by = dx * wTo;
      const alpha = fade;

      this.bones.push(from.x + ax, from.y + ay, color, alpha);
      this.bones.push(from.x - ax, from.y - ay, color, alpha);
      this.bones.push(to.x - bx, to.y - by, color, alpha);

      this.bones.push(from.x + ax, from.y + ay, color, alpha);
      this.bones.push(to.x - bx, to.y - by, color, alpha);
      this.bones.push(to.x + bx, to.y + by, color, alpha);
    }
  }

  private writeJoints(hand: OverlayHand, color: THREE.Color, fade: number): void {
    for (let i = 0; i < LANDMARKS_PER_HAND; i += 1) {
      const point = hand.points[i];
      if (!point) continue;
      this.joints.push(point.x, point.y, color, JOINT_ALPHA * fade);
    }
    for (const index of TIP_LANDMARKS) {
      const point = hand.points[index];
      if (!point) continue;
      this.tips.push(point.x, point.y, color, TIP_ALPHA * fade);
    }
  }

  setVisible(v: boolean): void {
    this.object3D.visible = v;
  }

  dispose(): void {
    this.bones.dispose();
    this.palms.dispose();
    this.joints.dispose();
    this.tips.dispose();
    for (const material of this.materials) material.dispose();
    this.materials.length = 0;
    this.dotTexture.dispose();
    this.object3D.clear();
  }
}
