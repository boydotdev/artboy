import type { Edits, Point, Stroke } from '../types';

const pointCW = (p: Point, oldH: number): Point => ({ x: oldH - 1 - p.y, y: p.x });
const strokeCW = (s: Stroke, oldH: number): Stroke => ({ ...s, points: s.points.map((p) => pointCW(p, oldH)) });

/** Rotate raw scan pixels 90 degrees clockwise. */
export function rotateImageDataCW(src: ImageData): ImageData {
  const out = new ImageData(src.height, src.width);
  for (let y = 0; y < src.height; y++) {
    for (let x = 0; x < src.width; x++) {
      const from = (y * src.width + x) * 4;
      const to = (x * src.height + (src.height - 1 - y)) * 4;
      out.data[to] = src.data[from];
      out.data[to + 1] = src.data[from + 1];
      out.data[to + 2] = src.data[from + 2];
      out.data[to + 3] = src.data[from + 3];
    }
  }
  return out;
}

/** Keep every image-space edit aligned with a clockwise-rotated source. */
export function rotateEditsCW(e: Edits, oldH: number): Edits {
  const crop = e.cropRect;
  return {
    ...e,
    strokes: e.strokes.map((s) => strokeCW(s, oldH)),
    seals: (e.seals ?? []).map((s) => strokeCW(s, oldH)),
    reopens: e.reopens.map((p) => pointCW(p, oldH)),
    erases: (e.erases ?? []).map((poly) => poly.map((p) => pointCW(p, oldH))),
    cutouts: (e.cutouts ?? []).map((poly) => poly.map((p) => pointCW(p, oldH))),
    paints: (e.paints ?? []).map((s) => strokeCW(s, oldH)),
    unpaints: (e.unpaints ?? []).map((s) => strokeCW(s, oldH)),
    grafts: (e.grafts ?? []).map((g) => ({
      ...g,
      src: g.src.map((p) => pointCW(p, oldH)),
      dx: -g.dy,
      dy: g.dx,
    })),
    cropRect: crop ? { x: oldH - crop.y - crop.h, y: crop.x, w: crop.h, h: crop.w } : null,
    edgeCrop: {
      top: e.edgeCrop.left,
      right: e.edgeCrop.top,
      bottom: e.edgeCrop.right,
      left: e.edgeCrop.bottom,
    },
  };
}
