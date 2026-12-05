import type { CropRect, Edits, Point, Stroke } from '../types';

const offsetPoint = (p: Point, dx: number, dy: number): Point => ({ x: p.x - dx, y: p.y - dy });
const offsetStroke = (s: Stroke, dx: number, dy: number): Stroke => ({
  ...s,
  points: s.points.map((p) => offsetPoint(p, dx, dy)),
});

/** Keep every image-space edit aligned after a crop is baked into the source. */
export function offsetEditsForCrop(e: Edits, dx: number, dy: number): Edits {
  return {
    ...e,
    strokes: e.strokes.map((s) => offsetStroke(s, dx, dy)),
    seals: (e.seals ?? []).map((s) => offsetStroke(s, dx, dy)),
    reopens: e.reopens.map((p) => offsetPoint(p, dx, dy)),
    erases: (e.erases ?? []).map((poly) => poly.map((p) => offsetPoint(p, dx, dy))),
    cutouts: (e.cutouts ?? []).map((poly) => poly.map((p) => offsetPoint(p, dx, dy))),
    paints: (e.paints ?? []).map((s) => offsetStroke(s, dx, dy)),
    unpaints: (e.unpaints ?? []).map((s) => offsetStroke(s, dx, dy)),
    // Graft translation is relative, so only its captured source pixels shift.
    grafts: (e.grafts ?? []).map((g) => ({ ...g, src: g.src.map((p) => offsetPoint(p, dx, dy)) })),
  };
}

/**
 * Fit a crop around the processed artwork.
 *
 * Orange fill defines the horizontal extent when present, which keeps isolated
 * scan-edge linework from pulling the crop out to the paper edge. Vertical
 * extent still follows every visible pixel so real linework above or below the
 * fill is retained. Ink supplies the horizontal extent only when there is no
 * fill to use.
 */
export function fitArtworkCrop(
  ink: Uint8Array,
  fill: Uint8Array,
  w: number,
  h: number,
  sidePad: number,
  verticalPad: number,
): CropRect | null {
  if (w <= 0 || h <= 0) return null;

  let visibleX0 = w;
  let visibleX1 = -1;
  let visibleY0 = h;
  let visibleY1 = -1;
  let fillX0 = w;
  let fillX1 = -1;

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      const hasInk = ink[i] !== 0;
      const hasFill = fill[i] !== 0;
      // Pipeline fill masks may also be set beneath black ink; only pixels that
      // actually render orange should define the horizontal artwork body.
      const isOrange = hasFill && !hasInk;
      const visible = hasInk || hasFill;

      if (visible) {
        if (x < visibleX0) visibleX0 = x;
        if (x > visibleX1) visibleX1 = x;
        if (y < visibleY0) visibleY0 = y;
        if (y > visibleY1) visibleY1 = y;
      }
      if (isOrange) {
        if (x < fillX0) fillX0 = x;
        if (x > fillX1) fillX1 = x;
      }
    }
  }

  if (visibleX1 < 0) return null;

  const x0 = fillX1 >= 0 ? fillX0 : visibleX0;
  const x1 = fillX1 >= 0 ? fillX1 : visibleX1;
  const padX = Math.max(0, Math.round(sidePad));
  const padY = Math.max(0, Math.round(verticalPad));
  const left = Math.max(0, x0 - padX);
  const top = Math.max(0, visibleY0 - padY);
  const right = Math.min(w, x1 + 1 + padX);
  const bottom = Math.min(h, visibleY1 + 1 + padY);

  return { x: left, y: top, w: right - left, h: bottom - top };
}
