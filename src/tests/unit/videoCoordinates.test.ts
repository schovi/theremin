import { describe, it, expect } from 'vitest';

import {
  VideoCoordinateMapper,
  computeVideoDisplayTransform,
  displayToPixels,
  displayToScreen,
  imageDepthToScreenDepth,
  imageToDisplayNormalized,
  imageToScreen,
  isWithinDisplay,
  ndcToScreen,
  orientedFrameSize,
  rotateNormalized,
  screenToDisplay,
  screenToNdc,
} from '../../camera/videoCoordinates';
import type {
  FrameRotation,
  VideoDisplayGeometry,
  VideoDisplayTransform,
} from '../../camera/videoCoordinates';
import type { Point2 } from '../../tracking/types';

function geometry(overrides: Partial<VideoDisplayGeometry> = {}): VideoDisplayGeometry {
  return {
    frameWidth: 640,
    frameHeight: 480,
    displayWidth: 800,
    displayHeight: 400,
    objectFit: 'cover',
    mirrored: false,
    rotation: 0,
    ...overrides,
  };
}

describe('fitting a camera frame into the display box', () => {
  it('scales up until both axes are covered and crops the overflow symmetrically', () => {
    // 800/640 = 1.25 beats 400/480 = 0.833, so `cover` takes the larger scale and the
    // height overflows: painted 800x600 inside an 800x400 box.
    const t = computeVideoDisplayTransform(geometry());

    expect(t.scale).toBeCloseTo(800 / 640, 12);
    expect(t.scale).toBe(Math.max(800 / 640, 400 / 480));
    expect(t.offsetX).toBe(0);
    expect(t.offsetY).toBe(-100);
    // Symmetric crop: as much of the frame hangs off the bottom as off the top.
    const paintedHeight = t.orientedHeight * t.scale;
    expect(t.offsetY + paintedHeight - t.displayHeight).toBeCloseTo(-t.offsetY, 12);
    expect(t.visibleFractionX).toBe(1);
    expect(t.visibleFractionY).toBeCloseTo(400 / 600, 12);
    expect(t.aspect).toBe(2);
  });

  it('letterboxes rather than cropping when object-fit is contain', () => {
    const t = computeVideoDisplayTransform(geometry({ objectFit: 'contain' }));

    expect(t.scale).toBe(Math.min(800 / 640, 400 / 480));
    expect(t.offsetY).toBe(0);
    expect(t.offsetX).toBeGreaterThan(0);
    expect(t.offsetX).toBeCloseTo((800 - 640 * (400 / 480)) / 2, 10);
    // Nothing is cropped, so the whole frame is visible on both axes.
    expect(t.visibleFractionX).toBe(1);
    expect(t.visibleFractionY).toBe(1);
  });

  it('leaves a square frame in a square box untouched', () => {
    const t = computeVideoDisplayTransform(
      geometry({ frameWidth: 480, frameHeight: 480, displayWidth: 480, displayHeight: 480 }),
    );

    expect(t.scale).toBe(1);
    expect(t.offsetX).toBe(0);
    expect(t.offsetY).toBe(0);
    expect(t.aspect).toBe(1);
    expect(imageToDisplayNormalized(0.37, 0.62, t)).toEqual({ x: 0.37, y: 0.62 });
  });
});

describe('mirroring the preview', () => {
  const plain = computeVideoDisplayTransform(geometry());
  const mirrored = computeVideoDisplayTransform(geometry({ mirrored: true }));

  it('reflects display x about the centre and leaves y alone', () => {
    const straight = imageToDisplayNormalized(0.25, 0.3, plain);
    const flipped = imageToDisplayNormalized(0.25, 0.3, mirrored);

    expect(flipped.x).toBeCloseTo(1 - straight.x, 12);
    expect(flipped.y).toBeCloseTo(straight.y, 12);
  });

  it('keeps the centre of the frame at the centre of the display', () => {
    expect(imageToDisplayNormalized(0.5, 0.5, mirrored).x).toBeCloseTo(0.5, 12);
    expect(imageToScreen(0.5, 0.5, mirrored).x).toBeCloseTo(0, 12);
  });

  it('mirrors after the crop, so an off-centre crop is reflected as painted', () => {
    // A hand-built transform whose crop is *not* centred: the frame is painted flush to the
    // left edge (offsetX 0) and 480 px of it hang off the right. Mirroring before the crop
    // and mirroring after it give different answers here, unlike the centred case.
    const offCentre: VideoDisplayTransform = {
      orientedWidth: 640,
      orientedHeight: 480,
      scale: 2,
      offsetX: 0,
      offsetY: 0,
      visibleFractionX: 800 / 1280,
      visibleFractionY: 1,
      displayWidth: 800,
      displayHeight: 960,
      aspect: 800 / 960,
      mirrored: false,
      rotation: 0,
    };
    const unmirrored = imageToDisplayNormalized(0.25, 0.5, offCentre);
    expect(unmirrored.x).toBeCloseTo(0.4, 12);

    const flipped = imageToDisplayNormalized(0.25, 0.5, { ...offCentre, mirrored: true });
    expect(flipped.x).toBeCloseTo(1 - unmirrored.x, 12);
    // Mirroring the image first would place it at (1 - 0.25) * 1280 / 800 = 1.2.
    expect(flipped.x).not.toBeCloseTo(1.2, 6);
  });
});

describe('frame rotation', () => {
  const corners: Point2[] = [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
  ];
  const mapCorners = (rotation: FrameRotation): Point2[] =>
    corners.map((c) => rotateNormalized(c.x, c.y, rotation));

  it('leaves the corners in place at 0 degrees', () => {
    expect(mapCorners(0)).toEqual(corners);
  });

  it('turns the corners one step clockwise at 90 degrees', () => {
    expect(mapCorners(90)).toEqual([
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
      { x: 0, y: 0 },
    ]);
  });

  it('sends every corner to its opposite at 180 degrees', () => {
    expect(mapCorners(180)).toEqual([
      { x: 1, y: 1 },
      { x: 0, y: 1 },
      { x: 0, y: 0 },
      { x: 1, y: 0 },
    ]);
  });

  it('turns the corners one step anticlockwise at 270 degrees', () => {
    expect(mapCorners(270)).toEqual([
      { x: 0, y: 1 },
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
    ]);
  });

  it('writes into the supplied point instead of allocating', () => {
    const out: Point2 = { x: -1, y: -1 };
    const returned = rotateNormalized(0.2, 0.8, 90, out);
    expect(returned).toBe(out);
    expect(out).toEqual({ x: 1 - 0.8, y: 0.2 });
  });

  it('swaps frame width and height for quarter turns only', () => {
    expect(orientedFrameSize(640, 480, 0)).toEqual({ width: 640, height: 480 });
    expect(orientedFrameSize(640, 480, 180)).toEqual({ width: 640, height: 480 });
    expect(orientedFrameSize(640, 480, 90)).toEqual({ width: 480, height: 640 });
    expect(orientedFrameSize(640, 480, 270)).toEqual({ width: 480, height: 640 });
  });

  it('covers a portrait box with a rotated landscape frame', () => {
    const t = computeVideoDisplayTransform(
      geometry({ displayWidth: 360, displayHeight: 640, rotation: 90 }),
    );

    expect(t.orientedWidth).toBe(480);
    expect(t.orientedHeight).toBe(640);
    // Height binds after the rotation: 640/640 = 1 beats 360/480 = 0.75.
    expect(t.scale).toBe(1);
    expect(t.offsetY).toBe(0);
    expect(t.offsetX).toBe(-60);
    expect(t.visibleFractionX).toBeCloseTo(0.75, 12);
    expect(t.visibleFractionY).toBe(1);

    // The frame's top-left lands off the right-hand edge once rotated clockwise.
    const topLeft = imageToDisplayNormalized(0, 0, t);
    expect(topLeft.x).toBeCloseTo(420 / 360, 12);
    expect(topLeft.y).toBeCloseTo(0, 12);
    expect(isWithinDisplay(topLeft.x, topLeft.y)).toBe(false);
  });
});

describe('screen-space conversions', () => {
  const aspects = [0.5625, 1, 4 / 3, 2, 3.5];
  const grid = [0, 0.13, 0.25, 0.5, 0.77, 1];

  it('round-trips display space through screen space exactly', () => {
    let worst = 0;
    for (const aspect of aspects) {
      for (const dx of grid) {
        for (const dy of grid) {
          const screen = displayToScreen(dx, dy, { aspect });
          const back = screenToDisplay(screen.x, screen.y, { aspect });
          worst = Math.max(worst, Math.abs(back.x - dx), Math.abs(back.y - dy));
        }
      }
    }
    expect(worst).toBeLessThan(1e-12);
  });

  it('round-trips normalized device coordinates through screen space exactly', () => {
    let worst = 0;
    for (const aspect of aspects) {
      for (const nx of [-1, -0.4, 0, 0.31, 1]) {
        for (const ny of [-1, -0.4, 0, 0.31, 1]) {
          const screen = ndcToScreen(nx, ny, aspect);
          const back = screenToNdc(screen.x, screen.y, aspect);
          worst = Math.max(worst, Math.abs(back.x - nx), Math.abs(back.y - ny));
        }
      }
    }
    expect(worst).toBeLessThan(1e-12);
  });

  it('puts the origin at the centre with +y pointing up', () => {
    const centre = displayToScreen(0.5, 0.5, { aspect: 2 });
    expect(centre).toEqual({ x: 0, y: 0 });
    // Moving *down* the display must decrease screen y.
    expect(displayToScreen(0.5, 0.75, { aspect: 2 }).y).toBeLessThan(centre.y);
    expect(displayToScreen(0.5, 0, { aspect: 2 }).y).toBeCloseTo(0.5, 12);
  });

  it('imageToScreen equals the display conversion followed by the screen conversion', () => {
    const t = computeVideoDisplayTransform(geometry({ mirrored: true }));
    const display = imageToDisplayNormalized(0.31, 0.68, t);
    const expected = displayToScreen(display.x, display.y, t);
    expect(imageToScreen(0.31, 0.68, t)).toEqual(expected);
  });

  it('converts display coordinates to CSS pixels', () => {
    const t = computeVideoDisplayTransform(geometry());
    expect(displayToPixels(0.25, 0.5, t)).toEqual({ x: 200, y: 200 });
  });
});

describe('screen space is isotropic', () => {
  it('scales x by the aspect so equal pixel distances become equal screen distances', () => {
    const aspect = 2; // an 800x400 box
    const displayWidth = 800;
    const displayHeight = 400;

    const origin = displayToScreen(0.5, 0.5, { aspect });
    const horizontal = displayToScreen(0.6, 0.5, { aspect });
    const vertical = displayToScreen(0.5, 0.6, { aspect });

    // A 0.1 step along display x is twice as long, in screen units, as one along display y.
    expect(horizontal.x - origin.x).toBeCloseTo(0.2, 12);
    expect(origin.y - vertical.y).toBeCloseTo(0.1, 12);

    // ...because 0.1 of the width is 80 px while 0.1 of the height is only 40 px.
    const pxHorizontal = 0.1 * displayWidth;
    const pxVertical = 0.1 * displayHeight;
    expect(pxHorizontal / (horizontal.x - origin.x)).toBeCloseTo(
      pxVertical / (origin.y - vertical.y),
      10,
    );

    // The real invariant: 80 px in either direction is the same screen distance.
    const eightyPxRight = displayToScreen(0.5 + 80 / displayWidth, 0.5, { aspect });
    const eightyPxUp = displayToScreen(0.5, 0.5 - 80 / displayHeight, { aspect });
    expect(eightyPxRight.x - origin.x).toBeCloseTo(eightyPxUp.y - origin.y, 12);
    expect(eightyPxRight.x - origin.x).toBeCloseTo(0.2, 12);
  });
});

describe('VideoCoordinateMapper', () => {
  it('reports whether an update changed anything and recaches the transform', () => {
    const mapper = new VideoCoordinateMapper();
    const before = mapper.transform;

    expect(mapper.update({})).toBe(false);
    expect(mapper.update({ frameWidth: before.orientedWidth })).toBe(false);
    expect(mapper.transform).toBe(before);

    expect(mapper.update({ displayWidth: 800, displayHeight: 400 })).toBe(true);
    expect(mapper.transform).not.toBe(before);
    expect(mapper.aspect).toBe(2);
    expect(mapper.update({ displayWidth: 800, displayHeight: 400 })).toBe(false);
  });

  it('applies mirroring through every conversion once it is switched on', () => {
    const mapper = new VideoCoordinateMapper();
    mapper.update({ frameWidth: 640, frameHeight: 480, displayWidth: 640, displayHeight: 480 });
    const straight = mapper.toScreen(0.2, 0.4);

    expect(mapper.mirrored).toBe(false);
    expect(mapper.update({ mirrored: true })).toBe(true);
    expect(mapper.mirrored).toBe(true);

    const flipped = mapper.toScreen(0.2, 0.4);
    expect(flipped.x).toBeCloseTo(-straight.x, 12);
    expect(flipped.y).toBeCloseTo(straight.y, 12);
    expect(mapper.toPixels(0.5, 0.5)).toEqual({ x: 320, y: 240 });
  });

  it('round-trips normalized device coordinates through its cached aspect', () => {
    const mapper = new VideoCoordinateMapper();
    mapper.update({ displayWidth: 1000, displayHeight: 400 });
    const screen = mapper.ndcToScreen(0.4, -0.7);
    const back = mapper.screenToNdc(screen.x, screen.y);
    expect(back.x).toBeCloseTo(0.4, 12);
    expect(back.y).toBeCloseTo(-0.7, 12);
  });
});

describe('degenerate geometry', () => {
  it('substitutes safe sizes rather than emitting NaN', () => {
    const t = computeVideoDisplayTransform(
      geometry({
        frameWidth: 0,
        frameHeight: Number.NaN,
        displayWidth: -100,
        displayHeight: 0,
        mirrored: true,
      }),
    );

    for (const value of [
      t.orientedWidth,
      t.orientedHeight,
      t.scale,
      t.offsetX,
      t.offsetY,
      t.visibleFractionX,
      t.visibleFractionY,
      t.displayWidth,
      t.displayHeight,
      t.aspect,
    ]) {
      expect(Number.isFinite(value)).toBe(true);
    }
    expect(t.scale).toBeGreaterThan(0);
    expect(t.aspect).toBeGreaterThan(0);

    const screen = imageToScreen(0.3, 0.7, t);
    expect(Number.isFinite(screen.x)).toBe(true);
    expect(Number.isFinite(screen.y)).toBe(true);
  });

  it('does not divide by a zero aspect', () => {
    expect(screenToNdc(0.4, 0.2, 0)).toEqual({ x: 0, y: 0.4 });
    const back = screenToDisplay(0.4, 0.2, { aspect: 0 });
    expect(Number.isFinite(back.x)).toBe(true);
    expect(Number.isFinite(back.y)).toBe(true);
  });

  it('keeps a NaN landmark from poisoning the rest of the pipeline output', () => {
    const t = computeVideoDisplayTransform(geometry());
    const screen = imageToScreen(Number.NaN, 0.5, t);
    // x is unavoidably NaN, but y must still be usable.
    expect(Number.isFinite(screen.y)).toBe(true);
    expect(screen.y).toBeCloseTo(0.5 - (t.offsetY + 0.5 * 600) / 400, 12);
  });
});

describe('depth and bounds helpers', () => {
  it('scales relative depth by the painted frame width', () => {
    const cover = computeVideoDisplayTransform(geometry());
    const contain = computeVideoDisplayTransform(geometry({ objectFit: 'contain' }));

    // widthInScreenUnits = paintedWidth / displayHeight.
    expect(imageDepthToScreenDepth(0.05, cover)).toBeCloseTo(0.05 * ((640 * 1.25) / 400), 12);
    expect(imageDepthToScreenDepth(0.05, contain)).toBeCloseTo(
      0.05 * ((640 * (400 / 480)) / 400),
      12,
    );
    // The cover crop paints the frame wider, so the same z reads as more depth.
    expect(imageDepthToScreenDepth(0.05, cover)).toBeGreaterThan(
      imageDepthToScreenDepth(0.05, contain),
    );
    expect(imageDepthToScreenDepth(0, cover)).toBe(0);
    expect(imageDepthToScreenDepth(-0.05, cover)).toBeLessThan(0);
  });

  it('treats slack as an outward margin on the display box', () => {
    expect(isWithinDisplay(0.5, 0.5)).toBe(true);
    expect(isWithinDisplay(0, 1)).toBe(true);
    expect(isWithinDisplay(-0.01, 0.5)).toBe(false);
    expect(isWithinDisplay(-0.01, 0.5, 0.02)).toBe(true);
    expect(isWithinDisplay(1.05, 0.5, 0.02)).toBe(false);
    expect(isWithinDisplay(1.05, 0.5, 0.1)).toBe(true);
  });
});
