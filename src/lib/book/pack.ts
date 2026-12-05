// The page packer: arrange a page's runners around its building so that no two
// drawings touch, using the drawings' real shapes (not their rectangles) so
// arms, legs and signs can interlock.
//
// Everything happens on a coarse occupancy grid over the page's live area
// (inside the margins) at G cells per inch. Masks are rasterized
// conservatively (a cell is "inked" if any part of the drawing touches it), so
// clearances on paper are never smaller than the grid says.
//
// 1. First fit: runners are dropped in A–Z order at the first free spot in
//    reading order (top-left → bottom-right). The mirrored strategy fills from
//    the bottom-right in reverse order, which keeps the same reading order but
//    produces a different arrangement.
// 2. Relax: each runner in turn moves to the nearby spot that maximizes its
//    clearance from everything else (other runners, the building, the page
//    edges), which spreads the parade over the page instead of leaving it
//    crammed into one corner.
//
// Crowds: when runners may overlap each other, each one collides with its
// neighbours through a squeezed copy of its shape (its "footprint", shrunk
// toward the middle horizontally and/or vertically), while the building and
// page edges still see the whole drawing. Crowd pages are then gathered
// towards the middle of the free space instead of spread out, so the allowed
// overlap actually happens.
import type { BookAsset } from './types';

export const G = 16; // grid cells per inch

export interface Mask {
  w: number;
  h: number;
  m: Uint8Array; // w*h, 1 = inked
}

/** Rasterize a drawing's coverage grid at `scale` inches per source pixel. */
export function rasterize(a: Pick<BookAsset, 'trim' | 'cov' | 'covW' | 'covH'>, scale: number, threshold = 40): Mask {
  const w = Math.max(1, Math.ceil(a.trim.w * scale * G - 1e-9));
  const h = Math.max(1, Math.ceil(a.trim.h * scale * G - 1e-9));
  const m = new Uint8Array(w * h);
  const fx = w / a.covW;
  const fy = h / a.covH;
  for (let cy = 0; cy < a.covH; cy++) {
    const y0 = Math.floor(cy * fy);
    const y1 = Math.min(h - 1, Math.ceil((cy + 1) * fy) - 1);
    for (let cx = 0; cx < a.covW; cx++) {
      if (a.cov[cy * a.covW + cx] <= threshold) continue;
      const x0 = Math.floor(cx * fx);
      const x1 = Math.min(w - 1, Math.ceil((cx + 1) * fx) - 1);
      for (let y = y0; y <= Math.max(y0, y1); y++) for (let x = x0; x <= Math.max(x0, x1); x++) m[y * w + x] = 1;
    }
  }
  return { w, h, m };
}

const discOffsets = (r: number): [number, number][] => {
  const out: [number, number][] = [];
  for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) if (dx * dx + dy * dy <= r * r + r) out.push([dx, dy]);
  return out;
};

/** Grow a mask by r cells in every direction (the result is r cells larger on each side). */
export function dilate(mask: Mask, r: number): Mask {
  if (r <= 0) return mask;
  const w = mask.w + 2 * r;
  const h = mask.h + 2 * r;
  const m = new Uint8Array(w * h);
  const offs = discOffsets(r);
  for (let y = 0; y < mask.h; y++)
    for (let x = 0; x < mask.w; x++) {
      if (!mask.m[y * mask.w + x]) continue;
      for (const [dx, dy] of offs) m[(y + r + dy) * w + (x + r + dx)] = 1;
    }
  return { w, h, m };
}

/** Shrink a mask by r cells (same size; cells near the outline are cleared). */
export function erode(mask: Mask, r: number): Mask {
  if (r <= 0) return mask;
  const m = new Uint8Array(mask.w * mask.h);
  const offs = discOffsets(r);
  for (let y = 0; y < mask.h; y++)
    for (let x = 0; x < mask.w; x++) {
      if (!mask.m[y * mask.w + x]) continue;
      let keep = 1;
      for (const [dx, dy] of offs) {
        const xx = x + dx;
        const yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= mask.w || yy >= mask.h || !mask.m[yy * mask.w + xx]) {
          keep = 0;
          break;
        }
      }
      m[y * mask.w + x] = keep;
    }
  return { w: mask.w, h: mask.h, m };
}

/** Bit-packed occupancy grid of the live area. */
export class Grid {
  readonly ww: number;
  readonly bits: Uint32Array;
  constructor(
    readonly w: number,
    readonly h: number,
  ) {
    this.ww = (w + 31) >>> 5;
    this.bits = new Uint32Array(this.ww * h);
  }
  clone(): Grid {
    const g = new Grid(this.w, this.h);
    g.bits.set(this.bits);
    return g;
  }
  /** OR a mask in at (x, y); anything outside the grid is ignored. */
  stamp(mask: Mask, x: number, y: number): void {
    for (let my = 0; my < mask.h; my++) {
      const gy = y + my;
      if (gy < 0 || gy >= this.h) continue;
      for (let mx = 0; mx < mask.w; mx++) {
        if (!mask.m[my * mask.w + mx]) continue;
        const gx = x + mx;
        if (gx < 0 || gx >= this.w) continue;
        this.bits[gy * this.ww + (gx >>> 5)] |= 1 << (gx & 31);
      }
    }
  }
  get(x: number, y: number): boolean {
    return x >= 0 && y >= 0 && x < this.w && y < this.h && (this.bits[y * this.ww + (x >>> 5)] & (1 << (x & 31))) !== 0;
  }
}

/** A mask prepared for fast collision tests: its rows pre-shifted for every bit offset. */
export class Sprite {
  private shifted: (Uint32Array | undefined)[] = new Array(32);
  readonly boundary: Int32Array; // [x0, y0, x1, y1, …] outline cells
  constructor(readonly mask: Mask) {
    const b: number[] = [];
    const { w, h, m } = mask;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        if (!m[y * w + x]) continue;
        if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || !m[y * w + x - 1] || !m[y * w + x + 1] || !m[(y - 1) * w + x] || !m[(y + 1) * w + x])
          b.push(x, y);
      }
    this.boundary = Int32Array.from(b);
  }
  wordsFor(s: number): number {
    return (this.mask.w + s + 31) >>> 5;
  }
  rows(s: number): Uint32Array {
    let r = this.shifted[s];
    if (!r) {
      const words = this.wordsFor(s);
      r = new Uint32Array(words * this.mask.h);
      const { w, h, m } = this.mask;
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) if (m[y * w + x]) r[y * words + ((x + s) >>> 5)] |= 1 << ((x + s) & 31);
      this.shifted[s] = r;
    }
    return r;
  }
  /** True if the sprite at (x, y) overlaps anything set in `g`. Caller guarantees it is inside the grid. */
  hits(g: Grid, x: number, y: number): boolean {
    const s = x & 31;
    const w0 = x >>> 5;
    const words = this.wordsFor(s);
    const rows = this.rows(s);
    const { h } = this.mask;
    const bits = g.bits;
    const ww = g.ww;
    for (let r = 0; r < h; r++) {
      const base = (y + r) * ww + w0;
      const mr = r * words;
      for (let j = 0; j < words; j++) if (bits[base + j] & rows[mr + j]) return true;
    }
    return false;
  }
}

export interface PackRunner {
  id: string;
  sprite: Sprite; // raw mask at the page's scale (checked against the building and page edges)
  /** Shape other runners collide with: the same sprite, or a squeezed footprint when runners may overlap. */
  foot: Sprite;
  halo: Mask; // footprint dilated by the runner gap (what others must avoid)
  haloR: number;
}

/** How much runners may overlap their neighbours, as fractions of their own width and height (0 = not at all). */
export interface Overlap {
  x: number;
  y: number;
}

/**
 * Squeeze a mask toward its middle: the shape is resampled (conservatively)
 * into a box (1 - fx) × (1 - fy) the size, centred in the original frame.
 * Two runners whose footprints just touch overlap by about fx of their width
 * side by side, or fy of their height one above the other.
 */
export function squeeze(mask: Mask, fx: number, fy: number): Mask {
  const { w, h } = mask;
  // At complete overlap there is no runner-to-runner exclusion area.
  // Page edges and buildings still collide with the original drawing.
  if (fx >= 1 || fy >= 1) return { w, h, m: new Uint8Array(w * h) };
  const sw = Math.max(1, Math.min(w, Math.round(w * (1 - fx))));
  const sh = Math.max(1, Math.min(h, Math.round(h * (1 - fy))));
  if (sw === w && sh === h) return mask;
  const ox = Math.floor((w - sw) / 2);
  const oy = Math.floor((h - sh) / 2);
  const m = new Uint8Array(w * h);
  for (let v = 0; v < sh; v++) {
    const y0 = Math.floor((v * h) / sh);
    const y1 = Math.max(y0, Math.ceil(((v + 1) * h) / sh) - 1);
    for (let u = 0; u < sw; u++) {
      const x0 = Math.floor((u * w) / sw);
      const x1 = Math.max(x0, Math.ceil(((u + 1) * w) / sw) - 1);
      let ink = 0;
      for (let y = y0; y <= y1 && !ink; y++) for (let x = x0; x <= x1; x++) if (mask.m[y * w + x]) { ink = 1; break; }
      m[(oy + v) * w + ox + u] = ink;
    }
  }
  return { w, h, m };
}

/**
 * Collision state while placing runners. Without overlap, runner halos are
 * stamped straight into the blocked grid (one test per spot). With overlap,
 * the whole drawing is tested against the building and the footprint against
 * the other runners, so they need separate grids.
 */
class Occupancy {
  readonly runners: Grid;
  private readonly split: boolean;
  constructor(
    private readonly blocked: Grid,
    rs: PackRunner[],
  ) {
    this.split = rs.some((r) => r.foot !== r.sprite);
    this.runners = this.split ? new Grid(blocked.w, blocked.h) : blocked.clone();
  }
  hits(r: PackRunner, x: number, y: number): boolean {
    return this.split ? r.sprite.hits(this.blocked, x, y) || r.foot.hits(this.runners, x, y) : r.sprite.hits(this.runners, x, y);
  }
  add(r: PackRunner, x: number, y: number): void {
    this.runners.stamp(r.halo, x - r.haloR, y - r.haloR);
  }
}

export interface PackInput {
  /** Live-area grid size in cells. */
  w: number;
  h: number;
  /** Cells blocked before any runner is placed (building shape, already grown/shrunk as configured). */
  blocked: Grid;
  /** Building cells as drawn, for clearance scoring (may be the same as blocked). */
  building?: Grid;
  runners: PackRunner[];
}

export type Positions = [number, number][]; // per runner, top-left cell

export function makeRunner(id: string, mask: Mask, gapCells: number, overlap?: Overlap): PackRunner {
  const sprite = new Sprite(mask);
  const footMask = overlap && (overlap.x > 0 || overlap.y > 0) ? squeeze(mask, overlap.x, overlap.y) : mask;
  const foot = footMask === mask ? sprite : new Sprite(footMask);
  return { id, sprite, foot, halo: dilate(footMask, gapCells), haloR: gapCells };
}

/** First-fit in reading order. `reverse` fills from the bottom-right with the last runner first. */
export function firstFit(input: PackInput, reverse = false): Positions | null {
  const occ = new Occupancy(input.blocked, input.runners);
  const out: Positions = new Array(input.runners.length);
  const order = input.runners.map((_, i) => i);
  if (reverse) order.reverse();
  for (const i of order) {
    const r = input.runners[i];
    const { w: mw, h: mh } = r.sprite.mask;
    if (mw > input.w || mh > input.h) return null;
    let found: [number, number] | null = null;
    if (!reverse) {
      outer: for (let y = 0; y <= input.h - mh; y++)
        for (let x = 0; x <= input.w - mw; x++)
          if (!occ.hits(r, x, y)) {
            found = [x, y];
            break outer;
          }
    } else {
      outer: for (let y = input.h - mh; y >= 0; y--)
        for (let x = input.w - mw; x >= 0; x--)
          if (!occ.hits(r, x, y)) {
            found = [x, y];
            break outer;
          }
    }
    if (!found) return null;
    out[i] = found;
    occ.add(r, found[0], found[1]);
  }
  return out;
}

/**
 * Crowd placement: runners go one at a time to the free spot nearest the
 * middle of the page's open space, so they bunch up as far as their
 * footprints allow. The seed shuffles who goes first and nudges the middle.
 */
export function gather(input: PackInput, seed = 0): Positions | null {
  const { w, h } = input;
  const n = input.runners.length;
  if (!n) return [];
  // Middle of the open space (not covered by the building).
  let sx = 0;
  let sy = 0;
  let cnt = 0;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (!input.blocked.get(x, y)) {
        sx += x;
        sy += y;
        cnt++;
      }
  if (!cnt) return null;
  const rand = rng(seed * 104729 + 17);
  const jitter = seed ? 0.06 : 0;
  const tx = sx / cnt + (rand() - 0.5) * jitter * w;
  const ty = sy / cnt + (rand() - 0.5) * jitter * h;
  // Every cell, nearest the middle first.
  const cells = new Int32Array(w * h);
  const d2 = new Float64Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      cells[i] = i;
      d2[i] = (x - tx) ** 2 + (y - ty) ** 2;
    }
  cells.sort((a, b) => d2[a] - d2[b] || a - b);
  const order = Array.from({ length: n }, (_, i) => i);
  if (seed)
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
  const occ = new Occupancy(input.blocked, input.runners);
  const out: Positions = new Array(n);
  for (const i of order) {
    const r = input.runners[i];
    const { w: mw, h: mh } = r.sprite.mask;
    if (mw > w || mh > h) return null;
    const hx = mw >> 1;
    const hy = mh >> 1;
    let found: [number, number] | null = null;
    for (let k = 0; k < cells.length; k++) {
      const c = cells[k];
      const x = (c % w) - hx;
      const y = ((c / w) | 0) - hy;
      if (x < 0 || y < 0 || x > w - mw || y > h - mh) continue;
      if (!occ.hits(r, x, y)) {
        found = [x, y];
        break;
      }
    }
    if (!found) return null;
    out[i] = found;
    occ.add(r, found[0], found[1]);
  }
  return out;
}

// --- Relaxation -------------------------------------------------------------

/** Chamfer (3-4) distance to the nearest set cell; result in cells ×3. */
function distanceField(g: Grid): Uint16Array {
  const { w, h } = g;
  const INF = 60000;
  const d = new Uint16Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d[y * w + x] = g.get(x, y) ? 0 : INF;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      let v = d[i];
      if (x > 0) v = Math.min(v, d[i - 1] + 3);
      if (y > 0) {
        v = Math.min(v, d[i - w] + 3);
        if (x > 0) v = Math.min(v, d[i - w - 1] + 4);
        if (x < w - 1) v = Math.min(v, d[i - w + 1] + 4);
      }
      d[i] = v;
    }
  for (let y = h - 1; y >= 0; y--)
    for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      let v = d[i];
      if (x < w - 1) v = Math.min(v, d[i + 1] + 3);
      if (y < h - 1) {
        v = Math.min(v, d[i + w] + 3);
        if (x < w - 1) v = Math.min(v, d[i + w + 1] + 4);
        if (x > 0) v = Math.min(v, d[i + w - 1] + 4);
      }
      d[i] = v;
    }
  return d;
}

/** Small deterministic PRNG so a page's re-roll number always gives the same layout. */
export function rng(seed: number): () => number {
  let s = (seed * 2654435761 + 0x9e3779b9) >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}

export interface RelaxOptions {
  rounds?: number;
  radius?: number;
  /** Page edges count as this many times "farther" than a neighbour (2 = edges repel half as much). */
  edgeWeight?: number;
  seed?: number;
  /** Runners that must not move (manual placements). */
  pinned?: boolean[];
}

/** Spread runners out: each moves to the nearby legal spot with the most clearance. */
export function relax(input: PackInput, start: Positions, opts: RelaxOptions = {}): Positions {
  const rounds = opts.rounds ?? 16;
  const R0 = opts.radius ?? 12;
  const edgeWeight = opts.edgeWeight ?? 2;
  const rand = rng(opts.seed ?? 0);
  const pos = start.map((p) => [p[0], p[1]] as [number, number]);
  const n = input.runners.length;
  const { w, h } = input;
  for (let round = 0; round < rounds; round++) {
    const R = Math.max(2, Math.round(R0 * (1 - round / (rounds + 2))));
    const order = Array.from({ length: n }, (_, i) => i);
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    for (const i of order) {
      if (opts.pinned?.[i]) continue;
      const me = input.runners[i];
      // Legal-placement grid: everything except me, with gaps.
      const occ = new Occupancy(input.blocked, input.runners);
      // Clearance grid: everything except me, as drawn (footprints, on crowd pages).
      const raw = input.building ? input.building.clone() : new Grid(w, h);
      for (let k = 0; k < n; k++) {
        if (k === i) continue;
        const o = input.runners[k];
        occ.add(o, pos[k][0], pos[k][1]);
        raw.stamp(o.foot.mask, pos[k][0], pos[k][1]);
      }
      const dist = distanceField(raw);
      const b = me.foot.boundary;
      const { w: mw, h: mh } = me.sprite.mask;
      // Soft clearance: every outline cell is pushed away from whatever is
      // nearest to it (inverse-square), so runners drift into empty space
      // instead of stopping as soon as their single closest gap is "enough".
      const score = (x: number, y: number): number => {
        let pen = 0;
        for (let t = 0; t < b.length; t += 2) {
          const cx = x + b[t];
          const cy = y + b[t + 1];
          const edge = Math.min(cx + 1, cy + 1, w - cx, h - cy) * 3 * edgeWeight;
          const v = Math.min(dist[cy * w + cx], edge) / 3 + 1;
          pen += 1 / (v * v);
        }
        return -pen / Math.max(1, b.length / 2);
      };
      let [bx, by] = pos[i];
      let bestScore = occ.hits(me, bx, by) ? -1 : score(bx, by);
      let bestMove = 0;
      for (let dy = -R; dy <= R; dy++)
        for (let dx = -R; dx <= R; dx++) {
          const x = pos[i][0] + dx;
          const y = pos[i][1] + dy;
          if (x < 0 || y < 0 || x > w - mw || y > h - mh) continue;
          const move = dx * dx + dy * dy;
          if (move === 0) continue;
          if (occ.hits(me, x, y)) continue;
          const s = score(x, y) * (1 + rand() * 0.02); // jitter breaks ties differently per seed
          if (s > bestScore || (s === bestScore && move < bestMove)) {
            bestScore = s;
            bestMove = move;
            bx = x;
            by = y;
          }
        }
      pos[i] = [bx, by];
    }
  }
  return pos;
}

/** Check that runners don't touch each other (with gaps; footprints on crowd pages) or the blocked area. */
export function isLegal(input: PackInput, pos: Positions): boolean {
  const occ = new Occupancy(input.blocked, input.runners);
  for (let i = 0; i < input.runners.length; i++) {
    const r = input.runners[i];
    const [x, y] = pos[i];
    const { w: mw, h: mh } = r.sprite.mask;
    if (x < 0 || y < 0 || x > input.w - mw || y > input.h - mh) return false;
    if (occ.hits(r, x, y)) return false;
    // Also check against later runners' raw masks via symmetric halo stamping.
    occ.add(r, x, y);
  }
  return true;
}

/** Try both fill strategies; strategy order depends on the seed so re-rolls vary. */
export function pack(input: PackInput, seed = 0): Positions | null {
  const first = seed % 2 === 1;
  return firstFit(input, first) ?? firstFit(input, !first);
}
