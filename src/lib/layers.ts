import type { CropRect, Point } from '../types';

// Shared asset layers: images composited into EVERY exported piece (a
// background, a frame, a signature). The BACKMOST layer defines the placement
// FRAME: a background asset frames at its own native resolution — never
// cropped to the scan — with the artwork (and everything else) placed onto
// it. With no asset behind the artwork, the frame is the artwork's crop, as
// before.
//
// Placement is relative to that frame so one setup fits every scan size:
// (cx, cy) is a layer's center as a fraction of the frame, and scale = 1
// makes it as large as fits fully inside (contain, aspect preserved) — which
// for the frame-defining background means exactly its native size.
//
// The canvas itself is INFINITE: the exported PNG covers the union bounding
// box of every visible layer (see unionBounds), so nothing is ever cut off
// however far a layer is dragged; uncovered area is transparent. With nothing
// dragged outside the frame, that union IS the frame.

// The artwork's own placement in the stack (its order lives in localStorage
// alongside; assets live in idb).
export const ART_ID = '__artwork__';

export interface Placement {
  cx: number;
  cy: number;
  scale: number;
  rotation: number; // clockwise degrees
}

// An asset ready to draw: its placement plus the decoded bitmap.
export interface PlacedAsset extends Placement {
  id: string;
  img: CanvasImageSource;
  w: number; // intrinsic px
  h: number;
}

// One image's full composition: the placement frame, the asset runs on either
// side of the artwork (each back → front), and the rect the (cropped) artwork
// occupies in frame coordinates.
export interface Composition {
  FW: number; // placement frame = backmost layer's native size
  FH: number;
  below: PlacedAsset[];
  above: PlacedAsset[];
  artRect: CropRect;
  artRotation: number;
}

export function normalizeRotation(degrees: number): number {
  const d = ((degrees + 180) % 360 + 360) % 360 - 180;
  return Math.abs(d) < 0.0001 ? 0 : d;
}

export function rotationFromDrag(start: number, dx: number, dy: number, snap = false): number {
  const raw = start + (dx - dy) * 0.35;
  return normalizeRotation(snap ? Math.round(raw / 15) * 15 : raw);
}

export function rectCorners(r: CropRect, rotation = 0): Point[] {
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const a = (rotation * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  return [
    { x: -r.w / 2, y: -r.h / 2 },
    { x: r.w / 2, y: -r.h / 2 },
    { x: r.w / 2, y: r.h / 2 },
    { x: -r.w / 2, y: r.h / 2 },
  ].map((p) => ({ x: cx + p.x * cos - p.y * sin, y: cy + p.x * sin + p.y * cos }));
}

export function rotatedBounds(r: CropRect, rotation = 0): CropRect {
  const pts = rectCorners(r, rotation);
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

export function pointInLayer(p: Point, r: CropRect, rotation = 0): boolean {
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const a = (-rotation * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const dx = p.x - cx;
  const dy = p.y - cy;
  const x = dx * cos - dy * sin;
  const y = dx * sin + dy * cos;
  return Math.abs(x) <= r.w / 2 && Math.abs(y) <= r.h / 2;
}

// The rect (canvas px) a placed layer occupies over region r: contain-fit
// times its scale, centered on (cx, cy).
export function assetRect(a: Placement, aw: number, ah: number, r: CropRect): CropRect {
  const s = Math.min(r.w / aw, r.h / ah) * a.scale;
  const w = aw * s;
  const h = ah * s;
  return { x: r.x + a.cx * r.w - w / 2, y: r.y + a.cy * r.h - h / 2, w, h };
}

// Compose one image: cw×ch is its cropped-artwork size. A composition exists
// even without shared assets so the artwork itself can be transformed live.
export function compose(below: PlacedAsset[], above: PlacedAsset[], art: Placement, cw: number, ch: number): Composition {
  const back = below[0] ?? null; // backmost asset behind the artwork, if any
  const FW = back ? back.w : cw;
  const FH = back ? back.h : ch;
  return { FW, FH, below, above, artRect: assetRect(art, cw, ch, { x: 0, y: 0, w: FW, h: FH }), artRotation: art.rotation };
}

// A layer's in-flight drag placement (move and/or corner-resize), substituted
// for the persisted one while previewing.
export interface LiveOverride {
  id: string;
  cx: number;
  cy: number;
  scale?: number;
  rotation?: number;
}

// The canvas: the integer-aligned union bbox of every layer, in frame
// coordinates. `liveArt`/`override` substitute in-flight drag positions so a
// mid-drag preview never clips either.
export function unionBounds(comp: Composition, liveArt?: CropRect, override?: LiveOverride, liveArtRotation?: number): CropRect {
  const full = { x: 0, y: 0, w: comp.FW, h: comp.FH };
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  const add = (r: CropRect) => {
    x0 = Math.min(x0, r.x);
    y0 = Math.min(y0, r.y);
    x1 = Math.max(x1, r.x + r.w);
    y1 = Math.max(y1, r.y + r.h);
  };
  add(rotatedBounds(liveArt ?? comp.artRect, liveArtRotation ?? comp.artRotation));
  for (const l of [...comp.below, ...comp.above]) {
    const p = override && override.id === l.id
      ? { ...l, cx: override.cx, cy: override.cy, scale: override.scale ?? l.scale, rotation: override.rotation ?? l.rotation }
      : l;
    add(rotatedBounds(assetRect(p, l.w, l.h, full), p.rotation));
  }
  const X = Math.floor(x0);
  const Y = Math.floor(y0);
  return { x: X, y: Y, w: Math.max(1, Math.ceil(x1) - X), h: Math.max(1, Math.ceil(y1) - Y) };
}

// Draw a back-to-front run of asset layers over region r. `override`
// substitutes a live drag position for one asset without touching persisted
// state.
export function drawAssetLayers(
  ctx: CanvasRenderingContext2D,
  layers: PlacedAsset[],
  r: CropRect,
  override?: LiveOverride,
): void {
  for (const l of layers) {
    const p = override && override.id === l.id
      ? { ...l, cx: override.cx, cy: override.cy, scale: override.scale ?? l.scale, rotation: override.rotation ?? l.rotation }
      : l;
    const rr = assetRect(p, l.w, l.h, r);
    drawPlacedImage(ctx, l.img, rr, p.rotation);
  }
}

export function drawPlacedImage(ctx: CanvasRenderingContext2D, img: CanvasImageSource, r: CropRect, rotation = 0): void {
  ctx.save();
  ctx.translate(r.x + r.w / 2, r.y + r.h / 2);
  ctx.rotate((rotation * Math.PI) / 180);
  ctx.drawImage(img, -r.w / 2, -r.h / 2, r.w, r.h);
  ctx.restore();
}
