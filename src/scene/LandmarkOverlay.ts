/**
 * Debug hand-skeleton overlay.
 *
 * All hands share one `LineSegments` and one `Points` object, both backed by buffers sized
 * for the worst case at construction time. Each update rewrites the used prefix of those
 * buffers and moves the draw range, so nothing is ever reallocated and the overlay costs two
 * draw calls regardless of how many hands are on screen.
 *
 * The overlay sits slightly in front of the instrument (z = 0.02) with depth testing off, so
 * it is always legible. That offset inflates apparent positions by ~1.7% under the scene's
 * perspective camera, which is irrelevant for a diagnostic view.
 */

import * as THREE from 'three';
import { HAND_CONNECTIONS } from '../tracking/types';

export interface OverlayHand {
  points: readonly { x: number; y: number }[];
  role: 'pitch' | 'volume' | 'none';
}

const OVERLAY_Z = 0.02;
const LANDMARKS_PER_HAND = 21;
const DEFAULT_MAX_HANDS = 2;

const ROLE_COLOR: Readonly<Record<OverlayHand['role'], THREE.Color>> = {
  pitch: new THREE.Color(0xffb057),
  volume: new THREE.Color(0x57d6ff),
  none: new THREE.Color(0xc9d4e6),
};

const ORDER_LINES = 20;
const ORDER_POINTS = 21;

export class LandmarkOverlay {
  readonly object3D: THREE.Group;

  private readonly maxHands: number;

  private readonly lineGeometry: THREE.BufferGeometry;

  private readonly linePositions: THREE.BufferAttribute;

  private readonly lineColors: THREE.BufferAttribute;

  private readonly lineMaterial: THREE.LineBasicMaterial;

  private readonly pointGeometry: THREE.BufferGeometry;

  private readonly pointPositions: THREE.BufferAttribute;

  private readonly pointColors: THREE.BufferAttribute;

  private readonly pointMaterial: THREE.PointsMaterial;

  private readonly segments: THREE.LineSegments;

  private readonly points: THREE.Points;

  constructor(maxHands: number = DEFAULT_MAX_HANDS) {
    this.maxHands = Math.max(1, Math.floor(maxHands));

    this.object3D = new THREE.Group();
    this.object3D.name = 'landmarkOverlay';
    this.object3D.visible = false;

    const lineVertices = this.maxHands * HAND_CONNECTIONS.length * 2;
    this.linePositions = new THREE.BufferAttribute(new Float32Array(lineVertices * 3), 3);
    this.lineColors = new THREE.BufferAttribute(new Float32Array(lineVertices * 3), 3);
    this.linePositions.setUsage(THREE.DynamicDrawUsage);
    this.lineColors.setUsage(THREE.DynamicDrawUsage);
    this.lineGeometry = new THREE.BufferGeometry();
    this.lineGeometry.setAttribute('position', this.linePositions);
    this.lineGeometry.setAttribute('color', this.lineColors);
    this.lineGeometry.setDrawRange(0, 0);
    this.lineMaterial = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.85,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    this.segments = new THREE.LineSegments(this.lineGeometry, this.lineMaterial);
    this.segments.renderOrder = ORDER_LINES;
    this.segments.frustumCulled = false;

    const pointVertices = this.maxHands * LANDMARKS_PER_HAND;
    this.pointPositions = new THREE.BufferAttribute(new Float32Array(pointVertices * 3), 3);
    this.pointColors = new THREE.BufferAttribute(new Float32Array(pointVertices * 3), 3);
    this.pointPositions.setUsage(THREE.DynamicDrawUsage);
    this.pointColors.setUsage(THREE.DynamicDrawUsage);
    this.pointGeometry = new THREE.BufferGeometry();
    this.pointGeometry.setAttribute('position', this.pointPositions);
    this.pointGeometry.setAttribute('color', this.pointColors);
    this.pointGeometry.setDrawRange(0, 0);
    this.pointMaterial = new THREE.PointsMaterial({
      vertexColors: true,
      // World-unit size, so the dots keep a constant on-screen size across device pixel ratios.
      size: 0.014,
      sizeAttenuation: true,
      transparent: true,
      opacity: 0.95,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    this.points = new THREE.Points(this.pointGeometry, this.pointMaterial);
    this.points.renderOrder = ORDER_POINTS;
    this.points.frustumCulled = false;

    this.object3D.add(this.segments, this.points);
  }

  /** `hands[].points` are SCREEN-space landmarks, 21 per hand. Extra hands/points are ignored. */
  update(hands: readonly OverlayHand[]): void {
    let lineVertex = 0;
    let pointVertex = 0;
    const handCount = Math.min(hands.length, this.maxHands);

    for (let h = 0; h < handCount; h += 1) {
      const hand = hands[h];
      if (hand === undefined) continue;
      const color = ROLE_COLOR[hand.role];
      const points = hand.points;

      const usable = Math.min(points.length, LANDMARKS_PER_HAND);
      for (let i = 0; i < usable; i += 1) {
        const point = points[i];
        if (point === undefined) continue;
        this.pointPositions.setXYZ(pointVertex, point.x, point.y, OVERLAY_Z);
        this.pointColors.setXYZ(pointVertex, color.r, color.g, color.b);
        pointVertex += 1;
      }

      for (let c = 0; c < HAND_CONNECTIONS.length; c += 1) {
        const connection = HAND_CONNECTIONS[c];
        if (connection === undefined) continue;
        const from = points[connection[0]];
        const to = points[connection[1]];
        if (from === undefined || to === undefined) continue;
        this.linePositions.setXYZ(lineVertex, from.x, from.y, OVERLAY_Z);
        this.lineColors.setXYZ(lineVertex, color.r, color.g, color.b);
        lineVertex += 1;
        this.linePositions.setXYZ(lineVertex, to.x, to.y, OVERLAY_Z);
        this.lineColors.setXYZ(lineVertex, color.r, color.g, color.b);
        lineVertex += 1;
      }
    }

    this.linePositions.needsUpdate = true;
    this.lineColors.needsUpdate = true;
    this.pointPositions.needsUpdate = true;
    this.pointColors.needsUpdate = true;
    this.lineGeometry.setDrawRange(0, lineVertex);
    this.pointGeometry.setDrawRange(0, pointVertex);
    this.segments.visible = lineVertex > 0;
    this.points.visible = pointVertex > 0;
  }

  setVisible(v: boolean): void {
    this.object3D.visible = v;
  }

  dispose(): void {
    this.lineGeometry.dispose();
    this.pointGeometry.dispose();
    this.lineMaterial.dispose();
    this.pointMaterial.dispose();
    this.object3D.clear();
  }
}
