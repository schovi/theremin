/**
 * Procedural theremin geometry.
 *
 * Everything is generated from a handful of primitives so the app ships no external models,
 * textures, environment maps or shadow maps. The whole instrument is authored in "model
 * units" and is roughly 0.55 units tall from the feet to the pitch-antenna tip, which means
 * a placement scale of 1 fills a comfortable slice of the 1.0-unit-tall viewport defined by
 * `ThereminScene`'s camera.
 *
 * Geometries are unit-sized and shared between meshes (scaled per instance) so the whole
 * instrument costs 12 draw calls and 6 materials.
 */

import * as THREE from 'three';
import { clamp01 } from '../tracking/types';

export interface ThereminModelHandles {
  object3D: THREE.Object3D;
  pitchAntennaTip: THREE.Object3D;
  volumeAntennaCenter: THREE.Object3D;
}

// --- layout ---------------------------------------------------------------------------

const BODY_WIDTH = 0.44;
const BODY_HEIGHT = 0.12;
const BODY_DEPTH = 0.15;

/** The cabinet sits right of centre so the volume loop balances the silhouette about x = 0. */
const BODY_CENTER_X = 0.08;
const BODY_CENTER_Y = -0.19;

const BODY_TOP = BODY_CENTER_Y + BODY_HEIGHT / 2;
const BODY_BOTTOM = BODY_CENTER_Y - BODY_HEIGHT / 2;
const BODY_LEFT = BODY_CENTER_X - BODY_WIDTH / 2;
const BODY_RIGHT = BODY_CENTER_X + BODY_WIDTH / 2;
const BODY_FRONT = BODY_DEPTH / 2;

const FOOT_HEIGHT = 0.025;
const FOOT_WIDTH = 0.07;
const FOOT_SPREAD = 0.15;

const PITCH_ANTENNA_X = BODY_RIGHT - 0.035;
const PITCH_ANTENNA_HEIGHT = 0.4;
const PITCH_ANTENNA_RADIUS = 0.006;
const PITCH_ANTENNA_TOP = BODY_TOP + PITCH_ANTENNA_HEIGHT;
const PITCH_TIP_RADIUS = 0.012;

const VOLUME_STEM_LENGTH = 0.06;
const VOLUME_LOOP_RADIUS = 0.07;
const VOLUME_LOOP_TUBE = 0.005;
const VOLUME_LOOP_CENTER_X = BODY_LEFT - VOLUME_STEM_LENGTH - VOLUME_LOOP_RADIUS;
const VOLUME_AXIS_Y = BODY_CENTER_Y + 0.02;

// --- glow response --------------------------------------------------------------------

/** Emissive intensity of an antenna's metal at rest and at full control deflection. */
const ANTENNA_GLOW_BASE = 0.06;
const ANTENNA_GLOW_RANGE = 0.9;
/** The pitch tip bead reads as a lamp, so it sits brighter and swings further. */
const TIP_GLOW_BASE = 0.3;
const TIP_GLOW_RANGE = 1.6;

/** Idle shimmer: a slow +/-12% breathing applied on top of the glow, skipped for reduced motion. */
const SHIMMER_DEPTH = 0.12;
const SHIMMER_HZ = 0.28;

export class ThereminModel implements ThereminModelHandles {
  readonly object3D: THREE.Group;

  readonly pitchAntennaTip: THREE.Object3D;

  readonly volumeAntennaCenter: THREE.Object3D;

  private readonly geometries: THREE.BufferGeometry[] = [];

  private readonly materials: THREE.Material[] = [];

  private readonly pitchMetal: THREE.MeshStandardMaterial;

  private readonly pitchTip: THREE.MeshStandardMaterial;

  private readonly volumeMetal: THREE.MeshStandardMaterial;

  private pitchAmount = 0;

  private volumeAmount = 0;

  private shimmerPhase = 0;

  private shimmer = 1;

  constructor() {
    this.object3D = new THREE.Group();
    this.object3D.name = 'theremin';

    // Unit primitives, scaled per instance. Cylinders point along +Y before rotation.
    const box = new THREE.BoxGeometry(1, 1, 1);
    const cylinder = new THREE.CylinderGeometry(1, 1, 1, 24, 1);
    const sphere = new THREE.SphereGeometry(1, 24, 16);
    const loop = new THREE.TorusGeometry(VOLUME_LOOP_RADIUS, VOLUME_LOOP_TUBE, 12, 64);
    this.geometries.push(box, cylinder, sphere, loop);

    const bodyMaterial = new THREE.MeshStandardMaterial({
      color: 0x1b1f27,
      metalness: 0.75,
      roughness: 0.35,
    });
    const accentMaterial = new THREE.MeshStandardMaterial({
      color: 0x39414f,
      metalness: 0.6,
      roughness: 0.5,
    });
    const warmMaterial = new THREE.MeshStandardMaterial({
      color: 0xffb26b,
      emissive: 0xff8a3d,
      emissiveIntensity: 0.6,
      metalness: 0.2,
      roughness: 0.55,
    });
    // Antennas are cool polished metal; their *emissive* carries the role colour so the
    // instrument echoes the amber/cyan language used by the interaction zones.
    this.pitchMetal = new THREE.MeshStandardMaterial({
      color: 0xd7e6ff,
      emissive: 0xffb057,
      emissiveIntensity: ANTENNA_GLOW_BASE,
      metalness: 0.95,
      roughness: 0.18,
    });
    this.pitchTip = new THREE.MeshStandardMaterial({
      color: 0xffe0bd,
      emissive: 0xffb057,
      emissiveIntensity: TIP_GLOW_BASE,
      metalness: 0.3,
      roughness: 0.35,
    });
    this.volumeMetal = new THREE.MeshStandardMaterial({
      color: 0xd7e6ff,
      emissive: 0x57d6ff,
      emissiveIntensity: ANTENNA_GLOW_BASE,
      metalness: 0.95,
      roughness: 0.18,
    });
    this.materials.push(
      bodyMaterial,
      accentMaterial,
      warmMaterial,
      this.pitchMetal,
      this.pitchTip,
      this.volumeMetal,
    );

    // Cabinet. The accent block is inset on x/z but slightly taller than the dark shell, which
    // reads as a bevelled cap and lid without needing rounded-box geometry.
    this.add(
      box,
      bodyMaterial,
      BODY_CENTER_X,
      BODY_CENTER_Y,
      0,
      BODY_WIDTH,
      BODY_HEIGHT,
      BODY_DEPTH,
    );
    this.add(
      box,
      accentMaterial,
      BODY_CENTER_X,
      BODY_CENTER_Y,
      0,
      BODY_WIDTH * 0.93,
      BODY_HEIGHT * 1.07,
      BODY_DEPTH * 0.93,
    );

    // Front control panel with two knobs, on the +Z face that looks at the camera.
    const panelCenterX = BODY_CENTER_X - 0.02;
    this.add(
      box,
      warmMaterial,
      panelCenterX,
      BODY_CENTER_Y,
      BODY_FRONT + 0.004,
      BODY_WIDTH * 0.5,
      BODY_HEIGHT * 0.42,
      0.008,
    );
    for (const offset of [-0.05, 0.05]) {
      const knob = this.add(
        cylinder,
        warmMaterial,
        panelCenterX + offset,
        BODY_CENTER_Y,
        BODY_FRONT + 0.012,
        0.014,
        0.016,
        0.014,
      );
      knob.rotation.x = Math.PI / 2; // lay the cylinder axis along +Z so it faces the camera
    }

    // Feet.
    for (const side of [-1, 1]) {
      this.add(
        box,
        accentMaterial,
        BODY_CENTER_X + side * FOOT_SPREAD,
        BODY_BOTTOM - FOOT_HEIGHT / 2,
        0,
        FOOT_WIDTH,
        FOOT_HEIGHT,
        BODY_DEPTH * 0.8,
      );
    }

    // Pitch antenna: vertical rod off the right end, with a collar at the base and a lamp tip.
    this.add(cylinder, accentMaterial, PITCH_ANTENNA_X, BODY_TOP + 0.008, 0, 0.017, 0.022, 0.017);
    this.add(
      cylinder,
      this.pitchMetal,
      PITCH_ANTENNA_X,
      BODY_TOP + PITCH_ANTENNA_HEIGHT / 2,
      0,
      PITCH_ANTENNA_RADIUS,
      PITCH_ANTENNA_HEIGHT,
      PITCH_ANTENNA_RADIUS,
    );
    this.add(
      sphere,
      this.pitchTip,
      PITCH_ANTENNA_X,
      PITCH_ANTENNA_TOP,
      0,
      PITCH_TIP_RADIUS,
      PITCH_TIP_RADIUS,
      PITCH_TIP_RADIUS,
    );

    // Volume antenna: a horizontal loop on a short stem off the left end.
    const stem = this.add(
      cylinder,
      this.volumeMetal,
      BODY_LEFT - VOLUME_STEM_LENGTH / 2,
      VOLUME_AXIS_Y,
      0,
      0.007,
      VOLUME_STEM_LENGTH + 0.03,
      0.007,
    );
    stem.rotation.z = Math.PI / 2; // +Y -> -X, pointing the stem out of the left end
    const loopMesh = this.add(
      loop,
      this.volumeMetal,
      VOLUME_LOOP_CENTER_X,
      VOLUME_AXIS_Y,
      0,
      1,
      1,
      1,
    );
    loopMesh.rotation.x = -Math.PI / 2; // torus axis +Z -> +Y, so the loop lies horizontally

    this.pitchAntennaTip = new THREE.Object3D();
    this.pitchAntennaTip.name = 'pitchAntennaTip';
    this.pitchAntennaTip.position.set(PITCH_ANTENNA_X, PITCH_ANTENNA_TOP, 0);
    this.object3D.add(this.pitchAntennaTip);

    this.volumeAntennaCenter = new THREE.Object3D();
    this.volumeAntennaCenter.name = 'volumeAntennaCenter';
    this.volumeAntennaCenter.position.set(VOLUME_LOOP_CENTER_X, VOLUME_AXIS_Y, 0);
    this.object3D.add(this.volumeAntennaCenter);

    this.applyGlow();
  }

  /** 0..1 control amounts. Drives emissive intensity on the two antennas only. */
  setGlow(pitchAmount: number, volumeAmount: number): void {
    this.pitchAmount = clamp01(pitchAmount);
    this.volumeAmount = clamp01(volumeAmount);
    this.applyGlow();
  }

  /** Advances the idle shimmer. No-op (and resets to a flat glow) when reduced motion is on. */
  update(dtSeconds: number, reducedMotion: boolean): void {
    if (reducedMotion) {
      if (this.shimmer !== 1) {
        this.shimmer = 1;
        this.applyGlow();
      }
      return;
    }
    this.shimmerPhase = (this.shimmerPhase + dtSeconds * SHIMMER_HZ * Math.PI * 2) % (Math.PI * 2);
    this.shimmer = 1 + SHIMMER_DEPTH * Math.sin(this.shimmerPhase);
    this.applyGlow();
  }

  dispose(): void {
    this.object3D.clear();
    for (const geometry of this.geometries) geometry.dispose();
    for (const material of this.materials) material.dispose();
    this.geometries.length = 0;
    this.materials.length = 0;
  }

  private applyGlow(): void {
    const shimmer = this.shimmer;
    this.pitchMetal.emissiveIntensity =
      (ANTENNA_GLOW_BASE + ANTENNA_GLOW_RANGE * this.pitchAmount) * shimmer;
    this.pitchTip.emissiveIntensity = (TIP_GLOW_BASE + TIP_GLOW_RANGE * this.pitchAmount) * shimmer;
    this.volumeMetal.emissiveIntensity =
      (ANTENNA_GLOW_BASE + ANTENNA_GLOW_RANGE * this.volumeAmount) * shimmer;
  }

  private add(
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
  ): THREE.Mesh {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(x, y, z);
    mesh.scale.set(sx, sy, sz);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    this.object3D.add(mesh);
    return mesh;
  }
}
