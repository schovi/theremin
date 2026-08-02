/**
 * Visual language for the two control fields.
 *
 * Each antenna gets a soft influence field whose radius is the calibrated `far`
 * distance, a dark contrast ring on that edge (so the shape survives a bright camera image
 * behind it) and a thin ring at the calibrated `near` distance. Every visible hand gets a
 * marker and, when its role matches a control, a connector line back to that antenna.
 *
 * Everything is preallocated: there are exactly two connector lines, two hand markers and
 * two zones for the lifetime of the object, so `update()` performs no allocation at all.
 * Ring geometries are rebuilt only when the calibrated ranges change, because a ring needs a
 * constant *absolute* stroke width and therefore cannot simply be scaled.
 */

import * as THREE from 'three';
import { clamp, clamp01 } from '../tracking/types';

export type HandRole = 'pitch' | 'volume' | 'none';

export interface HandVisual {
  id: string;
  role: HandRole;
  /** control point in screen space (z is always 0 in overlay mode) */
  x: number;
  y: number;
  visible: boolean;
  /** 0..1 normalized control value for this hand */
  amount: number;
}

const PITCH_COLOR = 0xffb057;
const VOLUME_COLOR = 0x57d6ff;
const NEUTRAL_COLOR = 0xc9d4e6;
const CONTRAST_COLOR = 0x000000;

const RING_SEGMENTS = 96;
/** Stroke width of the outline rings, in screen units (~5 px on an 800 px-tall canvas). */
const RING_THICKNESS = 0.006;
const MIN_RADIUS = 0.012;

const FILL_OPACITY = 0.34;
const NEAR_OPACITY = 0.55;
const CONTRAST_OPACITY = 0.25;
const LINE_OPACITY = 0.7;
const MARKER_OPACITY = 0.85;

const MARKER_RADIUS = 0.024;
const MARKER_GROWTH = 0.45;

const PULSE_HZ = 0.45;
const PULSE_DEPTH = 0.18;
const TAU = Math.PI * 2;

// Draw order within the overlay. Depth testing is disabled so the zones always read on top of
// the instrument; ordering is therefore purely explicit.
const ORDER_FILL = 10;
const ORDER_CONTRAST = 11;
const ORDER_NEAR = 12;
const ORDER_LINE = 13;
const ORDER_MARKER = 14;

type BasicMesh = THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
type ConnectorLine = THREE.Line<THREE.BufferGeometry, THREE.LineBasicMaterial>;

function overlayMaterial(
  color: number,
  opacity: number,
  blending: THREE.Blending,
): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    color,
    transparent: true,
    opacity,
    blending,
    depthWrite: false,
    depthTest: false,
    side: THREE.DoubleSide,
    toneMapped: false,
  });
}

function ringGeometry(radius: number, thickness: number): THREE.RingGeometry {
  const inner = Math.max(1e-4, radius - thickness / 2);
  return new THREE.RingGeometry(inner, radius + thickness / 2, RING_SEGMENTS);
}

/**
 * A unit disc whose alpha falls off from the centre to the rim.
 *
 * A flat translucent disc of radius `far` covers most of a phone screen and washes the camera
 * image out. A gradient reads as "this is the antenna's field" while leaving the picture
 * legible, and it still costs a single draw call: the falloff lives in an RGBA vertex-colour
 * attribute rather than a shader, and `material.color` tints it per control.
 */
function radialFalloffDisc(segments: number): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  const vertexCount = segments + 2;
  const positions = new Float32Array(vertexCount * 3);
  const colors = new Float32Array(vertexCount * 4);
  const indices: number[] = [];

  // Centre vertex: opaque (scaled by material.opacity), white so the tint is exact.
  colors[0] = 1;
  colors[1] = 1;
  colors[2] = 1;
  colors[3] = 1;

  for (let i = 0; i <= segments; i += 1) {
    const angle = (i / segments) * TAU;
    const v = i + 1;
    positions[v * 3] = Math.cos(angle);
    positions[v * 3 + 1] = Math.sin(angle);
    colors[v * 4] = 1;
    colors[v * 4 + 1] = 1;
    colors[v * 4 + 2] = 1;
    colors[v * 4 + 3] = 0;
    if (i < segments) indices.push(0, v, v + 1);
  }

  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 4));
  geometry.setIndex(indices);
  return geometry;
}

/** The three meshes that make up one control's influence zone. */
class ControlZone {
  readonly group = new THREE.Group();

  private readonly fill: BasicMesh;

  private readonly contrast: BasicMesh;

  private readonly nearRing: BasicMesh;

  private nearRadius = -1;

  private farRadius = -1;

  /** `discGeometry` is a shared unit disc owned by the parent and must not be disposed here. */
  constructor(discGeometry: THREE.BufferGeometry, color: number) {
    const fillMaterial = overlayMaterial(color, FILL_OPACITY, THREE.NormalBlending);
    fillMaterial.vertexColors = true;
    this.fill = new THREE.Mesh(discGeometry, fillMaterial);
    this.fill.renderOrder = ORDER_FILL;

    this.contrast = new THREE.Mesh(
      ringGeometry(0.5, RING_THICKNESS),
      overlayMaterial(CONTRAST_COLOR, CONTRAST_OPACITY, THREE.NormalBlending),
    );
    this.contrast.renderOrder = ORDER_CONTRAST;

    this.nearRing = new THREE.Mesh(
      ringGeometry(0.1, RING_THICKNESS),
      overlayMaterial(color, NEAR_OPACITY, THREE.NormalBlending),
    );
    this.nearRing.renderOrder = ORDER_NEAR;

    this.group.add(this.fill, this.contrast, this.nearRing);
    this.setRange(0.1, 0.5);
  }

  setPosition(x: number, y: number): void {
    this.group.position.set(x, y, 0);
  }

  setRange(near: number, far: number): void {
    const safeFar = Math.max(far, MIN_RADIUS);
    const safeNear = clamp(near, MIN_RADIUS, safeFar);
    if (safeFar !== this.farRadius) {
      this.farRadius = safeFar;
      this.fill.scale.set(safeFar, safeFar, 1);
      this.contrast.geometry.dispose();
      this.contrast.geometry = ringGeometry(safeFar, RING_THICKNESS);
    }
    if (safeNear !== this.nearRadius) {
      this.nearRadius = safeNear;
      this.nearRing.geometry.dispose();
      this.nearRing.geometry = ringGeometry(safeNear, RING_THICKNESS);
    }
  }

  /** `amount` is the control's 0..1 deflection, `pulse` the shared idle breathing factor. */
  setEmphasis(amount: number, pulse: number): void {
    this.fill.material.opacity = FILL_OPACITY * (0.7 + 0.7 * amount) * pulse;
    this.nearRing.material.opacity = NEAR_OPACITY * (0.7 + 0.5 * amount);
  }

  dispose(): void {
    this.contrast.geometry.dispose();
    this.nearRing.geometry.dispose();
    this.fill.material.dispose();
    this.contrast.material.dispose();
    this.nearRing.material.dispose();
    this.group.clear();
  }
}

export class InteractionZones {
  readonly object3D: THREE.Group;

  private readonly discGeometry: THREE.BufferGeometry;

  private readonly markerGeometry: THREE.RingGeometry;

  private readonly pitchZone: ControlZone;

  private readonly volumeZone: ControlZone;

  private readonly lines: readonly [ConnectorLine, ConnectorLine];

  private readonly lineAttributes: readonly [THREE.BufferAttribute, THREE.BufferAttribute];

  private readonly markers: readonly [BasicMesh, BasicMesh];

  /** Antenna anchors, flattened onto the z = 0 overlay plane. Preallocated: never reassigned. */
  private readonly pitchAnchor = new THREE.Vector3();

  private readonly volumeAnchor = new THREE.Vector3();

  /** Slot 0 is anchored to the pitch antenna, slot 1 to the volume antenna. */
  private readonly slots: [HandVisual | null, HandVisual | null] = [null, null];

  private pulsePhase = 0;

  constructor() {
    this.object3D = new THREE.Group();
    this.object3D.name = 'interactionZones';

    // A unit disc: uniform scaling is exact for a filled circle, so this one geometry serves
    // both zones at any radius.
    this.discGeometry = radialFalloffDisc(RING_SEGMENTS);
    this.markerGeometry = new THREE.RingGeometry(0.62, 1, 48);

    this.pitchZone = new ControlZone(this.discGeometry, PITCH_COLOR);
    this.volumeZone = new ControlZone(this.discGeometry, VOLUME_COLOR);
    this.object3D.add(this.pitchZone.group, this.volumeZone.group);

    const pitchPoints = new THREE.BufferAttribute(new Float32Array(6), 3);
    const volumePoints = new THREE.BufferAttribute(new Float32Array(6), 3);
    pitchPoints.setUsage(THREE.DynamicDrawUsage);
    volumePoints.setUsage(THREE.DynamicDrawUsage);
    this.lineAttributes = [pitchPoints, volumePoints];
    this.lines = [
      InteractionZones.createLine(PITCH_COLOR, pitchPoints),
      InteractionZones.createLine(VOLUME_COLOR, volumePoints),
    ];
    this.markers = [this.createMarker(PITCH_COLOR), this.createMarker(VOLUME_COLOR)];
    this.object3D.add(this.lines[0], this.lines[1], this.markers[0], this.markers[1]);
  }

  /**
   * Antenna anchor positions in world space (already resolved by the scene). Only x/y are
   * used: the zones live on the z = 0 plane, which is exactly screen space, so the scene
   * projects any off-plane anchor before handing it over.
   */
  setAnchors(pitch: THREE.Vector3, volume: THREE.Vector3): void {
    this.pitchAnchor.set(pitch.x, pitch.y, 0);
    this.volumeAnchor.set(volume.x, volume.y, 0);
    this.pitchZone.setPosition(pitch.x, pitch.y);
    this.volumeZone.setPosition(volume.x, volume.y);
  }

  /** near/far radii in screen units for each control, from calibration. */
  setRanges(pitch: { near: number; far: number }, volume: { near: number; far: number }): void {
    this.pitchZone.setRange(pitch.near, pitch.far);
    this.volumeZone.setRange(volume.near, volume.far);
  }

  update(hands: readonly HandVisual[], dtSeconds: number, reducedMotion: boolean): void {
    if (reducedMotion) {
      this.pulsePhase = 0;
    } else {
      this.pulsePhase = (this.pulsePhase + dtSeconds * PULSE_HZ * TAU) % TAU;
    }
    const pulse = reducedMotion ? 1 : 1 + PULSE_DEPTH * Math.sin(this.pulsePhase);

    this.assignSlots(hands);

    const pitchHand = this.slots[0];
    const volumeHand = this.slots[1];
    this.pitchZone.setEmphasis(
      pitchHand !== null && pitchHand.role === 'pitch' ? clamp01(pitchHand.amount) : 0,
      pulse,
    );
    this.volumeZone.setEmphasis(
      volumeHand !== null && volumeHand.role === 'volume' ? clamp01(volumeHand.amount) : 0,
      pulse,
    );

    this.updateSlot(0, pitchHand, this.pitchAnchor, 'pitch', PITCH_COLOR, pulse);
    this.updateSlot(1, volumeHand, this.volumeAnchor, 'volume', VOLUME_COLOR, pulse);
  }

  setVisible(v: boolean): void {
    this.object3D.visible = v;
  }

  dispose(): void {
    this.pitchZone.dispose();
    this.volumeZone.dispose();
    for (const line of this.lines) {
      line.geometry.dispose();
      line.material.dispose();
    }
    for (const marker of this.markers) {
      marker.material.dispose();
    }
    this.discGeometry.dispose();
    this.markerGeometry.dispose();
    this.object3D.clear();
  }

  /**
   * Bind hands to the two fixed slots. Role wins, so a pitch hand always drives the pitch
   * connector; unclassified hands only fill whatever slot is left over.
   */
  private assignSlots(hands: readonly HandVisual[]): void {
    this.slots[0] = null;
    this.slots[1] = null;
    for (let i = 0; i < hands.length; i += 1) {
      const hand = hands[i];
      if (hand === undefined || !hand.visible) continue;
      if (hand.role === 'pitch' && this.slots[0] === null) this.slots[0] = hand;
      else if (hand.role === 'volume' && this.slots[1] === null) this.slots[1] = hand;
    }
    for (let i = 0; i < hands.length; i += 1) {
      const hand = hands[i];
      if (hand === undefined || !hand.visible || hand.role !== 'none') continue;
      if (this.slots[0] === null) this.slots[0] = hand;
      else if (this.slots[1] === null) this.slots[1] = hand;
      else break;
    }
  }

  private updateSlot(
    index: 0 | 1,
    hand: HandVisual | null,
    anchor: THREE.Vector3,
    role: HandRole,
    color: number,
    pulse: number,
  ): void {
    const line = this.lines[index];
    const marker = this.markers[index];
    if (hand === null) {
      line.visible = false;
      marker.visible = false;
      return;
    }

    const amount = clamp01(hand.amount);
    const matches = hand.role === role;

    line.visible = matches;
    if (matches) {
      const attribute = this.lineAttributes[index];
      attribute.setXYZ(0, anchor.x, anchor.y, 0);
      attribute.setXYZ(1, hand.x, hand.y, 0);
      attribute.needsUpdate = true;
      line.material.opacity = LINE_OPACITY * (0.55 + 0.45 * amount);
    }

    marker.visible = true;
    marker.position.set(hand.x, hand.y, 0);
    const radius = MARKER_RADIUS * (1 + MARKER_GROWTH * amount);
    marker.scale.set(radius, radius, 1);
    marker.material.color.setHex(matches ? color : NEUTRAL_COLOR);
    marker.material.opacity = MARKER_OPACITY * (matches ? pulse : 0.6);
  }

  private static createLine(color: number, points: THREE.BufferAttribute): ConnectorLine {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', points);
    const material = new THREE.LineBasicMaterial({
      color,
      transparent: true,
      opacity: LINE_OPACITY,
      depthWrite: false,
      depthTest: false,
      toneMapped: false,
    });
    const line = new THREE.Line(geometry, material);
    line.renderOrder = ORDER_LINE;
    // The two endpoints move every frame; a cached bounding sphere would cull incorrectly.
    line.frustumCulled = false;
    line.visible = false;
    return line;
  }

  private createMarker(color: number): BasicMesh {
    const marker = new THREE.Mesh(
      this.markerGeometry,
      overlayMaterial(color, MARKER_OPACITY, THREE.NormalBlending),
    );
    marker.renderOrder = ORDER_MARKER;
    marker.visible = false;
    return marker;
  }
}
