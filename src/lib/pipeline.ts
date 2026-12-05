import type { CropRect, Edits, Graft, Point, Stroke } from '../types';
import { ByteBudgetPool } from './byteBudgetPool';

// All processing operates on flat typed arrays of length w*h.
// Masks are Uint8Array with values 0/1.

export interface Source {
  imageData: ImageData;
  gray: Uint8ClampedArray;
  w: number;
  h: number;
}

export interface Masks {
  ink: Uint8Array; // 1 = ink/linework (or user stroke)
  fill: Uint8Array; // 1 = orange fill region (paper enclosed by ink), minus reopened pockets
}

type BlobDrawable = {
  image: CanvasImageSource;
  width: number;
  height: number;
  release: () => void;
};

// WebKit can start rejecting otherwise-valid saved PNG/JPEG blobs after a
// long createImageBitmap-heavy batch. Once the browser proves that its normal
// <img> decoder can read a blob that createImageBitmap rejected, keep using
// that path for the rest of the session instead of repeatedly hitting the
// broken decoder.
let preferImageElementForBlobDecode = false;

function imageElementFromBlob(blob: Blob): Promise<BlobDrawable> {
  const url = URL.createObjectURL(blob);
  const image = document.createElement('img');
  image.decoding = 'async';
  return new Promise((resolve, reject) => {
    const clearHandlers = () => {
      image.onload = null;
      image.onerror = null;
    };
    image.onload = () => {
      const width = image.naturalWidth || image.width;
      const height = image.naturalHeight || image.height;
      clearHandlers();
      if (!width || !height) {
        URL.revokeObjectURL(url);
        reject(new Error('Saved image decoded without dimensions'));
        return;
      }
      resolve({
        image,
        width,
        height,
        release: () => {
          image.removeAttribute('src');
          URL.revokeObjectURL(url);
        },
      });
    };
    image.onerror = () => {
      clearHandlers();
      URL.revokeObjectURL(url);
      reject(new Error('Saved image data could not be decoded'));
    };
    image.src = url;
  });
}

async function drawableFromBlob(blob: Blob): Promise<BlobDrawable> {
  if (!preferImageElementForBlobDecode && typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob);
      return {
        image: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => bitmap.close?.(),
      };
    } catch (bitmapError) {
      try {
        const fallback = await imageElementFromBlob(blob);
        preferImageElementForBlobDecode = true;
        return fallback;
      } catch {
        throw bitmapError;
      }
    }
  }
  return imageElementFromBlob(blob);
}

// --- Scratch-buffer pool ----------------------------------------------------
// The floods and component labelings below run on every edit; allocating (and
// GC'ing) multi-MB scratch arrays per call dominated their runtime on large
// scans. Exact-length buffers share one hard byte budget, so slightly different
// page dimensions cannot grow the pool without bound. Buffers handed out as
// flood STACKS are deliberately left dirty — every slot is written before read.
const scratchPool = new ByteBudgetPool(24 << 20, 2);

function acquireU8(n: number, zeroed = true): Uint8Array {
  const buf = scratchPool.take<Uint8Array>(`u8:${n}`);
  if (!buf) return new Uint8Array(n);
  if (zeroed) buf.fill(0);
  return buf;
}
function releaseU8(buf: Uint8Array): void {
  scratchPool.put(`u8:${buf.length}`, buf);
}
function acquireI32(n: number, zeroed = false): Int32Array {
  const buf = scratchPool.take<Int32Array>(`i32:${n}`);
  if (!buf) return new Int32Array(n);
  if (zeroed) buf.fill(0);
  return buf;
}
function releaseI32(buf: Int32Array): void {
  scratchPool.put(`i32:${buf.length}`, buf);
}

export async function decodeImageData(blob: Blob): Promise<ImageData> {
  const decoded = await drawableFromBlob(blob);
  const canvas = document.createElement('canvas');
  canvas.width = decoded.width;
  canvas.height = decoded.height;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D is unavailable');
    ctx.drawImage(decoded.image, 0, 0);
    return ctx.getImageData(0, 0, canvas.width, canvas.height);
  } finally {
    decoded.release();
    // Release the full-resolution native backing store now. Waiting for GC in
    // a tight 40+ image export loop can exhaust the browser image decoder.
    canvas.width = 0;
    canvas.height = 0;
  }
}

export async function decode(blob: Blob): Promise<Source> {
  const imageData = await decodeImageData(blob);
  return {
    imageData,
    gray: toGray(imageData),
    w: imageData.width,
    h: imageData.height,
  };
}

export async function thumbnailPNGFromBlob(blob: Blob, maxEdge = 192): Promise<Blob> {
  return thumbnailPNG(await decodeImageData(blob), maxEdge);
}

export function toGray(img: ImageData): Uint8ClampedArray {
  const { data, width, height } = img;
  const gray = new Uint8ClampedArray(width * height);
  for (let i = 0, j = 0; i < gray.length; i++, j += 4) {
    // Rec. 601 luma
    gray[i] = (data[j] * 0.299 + data[j + 1] * 0.587 + data[j + 2] * 0.114) | 0;
  }
  return gray;
}

// Nearest member cell to a component's centroid, as a flat index. Used to place
// a marker on a component (all four detectors want the same thing).
function nearestToCentroid(members: number[], cx: number, cy: number, w: number): number {
  let best = members[0];
  let bd = Infinity;
  for (const c of members) {
    const x = c % w;
    const y = (c - x) / w;
    const d = (x - cx) * (x - cx) + (y - cy) * (y - cy);
    if (d < bd) { bd = d; best = c; }
  }
  return best;
}

export function otsu(gray: Uint8ClampedArray): number {
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i++) hist[gray[i]]++;
  const total = gray.length;
  let sum = 0;
  for (let t = 0; t < 256; t++) sum += t * hist[t];
  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let threshold = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > maxVar) {
      maxVar = between;
      threshold = t;
    }
  }
  return threshold;
}

export function binarize(gray: Uint8ClampedArray, threshold: number): Uint8Array {
  const ink = new Uint8Array(gray.length);
  for (let i = 0; i < gray.length; i++) ink[i] = gray[i] < threshold ? 1 : 0;
  return ink;
}

// Same pixels as the naive dx²+dy²≤r² double loop, but filled row-span by
// row-span with typed-array fill() instead of a per-pixel distance check.
function stampDisc(mask: Uint8Array, w: number, h: number, cx: number, cy: number, r: number) {
  const r2 = r * r;
  for (let dy = -r; dy <= r; dy++) {
    const y = cy + dy;
    if (y < 0 || y >= h) continue;
    const xr = Math.floor(Math.sqrt(r2 - dy * dy));
    const x0 = cx - xr < 0 ? 0 : cx - xr;
    const x1 = cx + xr >= w ? w - 1 : cx + xr;
    if (x1 < x0) continue;
    mask.fill(1, y * w + x0, y * w + x1 + 1);
  }
}

// `into` lets callers OR new strokes onto an existing mask (incremental
// re-rasterization of an append-only stroke history) instead of starting over.
export function rasterizeStrokes(w: number, h: number, strokes: Stroke[], into?: Uint8Array): Uint8Array {
  const mask = into ?? new Uint8Array(w * h);
  for (const stroke of strokes) {
    const r = Math.max(0, Math.round(stroke.size / 2));
    const pts = stroke.points;
    if (pts.length === 0) continue;
    if (pts.length === 1) {
      stampDisc(mask, w, h, pts[0].x | 0, pts[0].y | 0, r);
      continue;
    }
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      const dist = Math.hypot(b.x - a.x, b.y - a.y);
      const steps = Math.max(1, Math.ceil(dist));
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        stampDisc(mask, w, h, (a.x + (b.x - a.x) * t) | 0, (a.y + (b.y - a.y) * t) | 0, r);
      }
    }
  }
  return mask;
}

// Separable binary morphology. mode 1 = dilate (any-in-window), 0 = erode
// (all-in-window). Out-of-bounds samples are neutral for both modes (dilate:
// no ink out there; erode: treat as foreground so close() stays extensive at
// the image borders instead of eating everything within r of the edge).
// Sliding-window counts make each pass O(w*h) regardless of r — essential:
// callers use radii up to ~10% of the image side, where the naive per-pixel
// window scan (O(w*h*r)) took tens of seconds on a phone-photo-sized scan.
function morph(mask: Uint8Array, w: number, h: number, r: number, mode: 1 | 0): Uint8Array {
  if (r <= 0) return mask;
  const tmp = acquireU8(w * h, false); // fully overwritten below
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    const init = Math.min(r, w - 1);
    for (let xx = 0; xx <= init; xx++) sum += mask[row + xx];
    for (let x = 0; x < w; x++) {
      const lo = x - r;
      const hi = x + r;
      if (mode === 1) {
        tmp[row + x] = sum > 0 ? 1 : 0;
      } else {
        const valid = (hi >= w ? w - 1 : hi) - (lo < 0 ? 0 : lo) + 1;
        tmp[row + x] = sum === valid ? 1 : 0;
      }
      if (lo >= 0) sum -= mask[row + lo];
      if (hi + 1 < w) sum += mask[row + hi + 1];
    }
  }
  const out = new Uint8Array(w * h);
  for (let x = 0; x < w; x++) {
    let sum = 0;
    const init = Math.min(r, h - 1);
    for (let yy = 0; yy <= init; yy++) sum += tmp[yy * w + x];
    for (let y = 0; y < h; y++) {
      const lo = y - r;
      const hi = y + r;
      if (mode === 1) {
        out[y * w + x] = sum > 0 ? 1 : 0;
      } else {
        const valid = (hi >= h ? h - 1 : hi) - (lo < 0 ? 0 : lo) + 1;
        out[y * w + x] = sum === valid ? 1 : 0;
      }
      if (lo >= 0) sum -= tmp[lo * w + x];
      if (hi + 1 < h) sum += tmp[(hi + 1) * w + x];
    }
  }
  releaseU8(tmp);
  return out;
}

export function close(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const dilated = morph(mask, w, h, r, 1);
  const out = morph(dilated, w, h, r, 0);
  if (dilated !== mask && dilated !== out) releaseU8(dilated);
  return out;
}

// Flood-fill the background inward from every border pixel, through paper (ink === 0).
// Returns bg: 1 = reachable from outside = true background.
export function computeBackground(ink: Uint8Array, w: number, h: number): Uint8Array {
  const bg = new Uint8Array(w * h);
  const stack = acquireI32(w * h); // each index enters at most once (bg guard)
  let sp = 0;
  const push = (i: number) => {
    if (ink[i] === 0 && bg[i] === 0) {
      bg[i] = 1;
      stack[sp++] = i;
    }
  };
  for (let x = 0; x < w; x++) {
    push(x);
    push((h - 1) * w + x);
  }
  for (let y = 0; y < h; y++) {
    push(y * w);
    push(y * w + w - 1);
  }
  while (sp) {
    const i = stack[--sp];
    const x = i % w;
    const y = (i - x) / w;
    if (x > 0) push(i - 1);
    if (x < w - 1) push(i + 1);
    if (y > 0) push(i - w);
    if (y < h - 1) push(i + w);
  }
  releaseI32(stack);
  return bg;
}

// Fill region = everything not reachable from outside (ink + enclosed pockets),
// then subtract the enclosed pockets the user clicked to reopen.
export function computeFill(
  ink: Uint8Array,
  bg: Uint8Array,
  reopens: { x: number; y: number }[],
  w: number,
  h: number,
): Uint8Array {
  const fill = new Uint8Array(w * h);
  for (let i = 0; i < fill.length; i++) fill[i] = bg[i] === 0 ? 1 : 0;
  applyReopens(ink, fill, reopens, w, h);
  return fill;
}

// The reopen half of computeFill, applied to an existing fill mask IN PLACE.
// Split out so the staged pipeline can cache the pre-reopen fill and re-run
// only this (a local pocket flood) when the user taps Reopen.
export function applyReopens(
  ink: Uint8Array,
  fill: Uint8Array,
  reopens: { x: number; y: number }[],
  w: number,
  h: number,
): void {
  if (!reopens.length) return;
  const stack = acquireI32(w * h); // each pixel enters at most once (fill cleared on push)
  for (const p of reopens) {
    const px = p.x | 0;
    const py = p.y | 0;
    if (px < 0 || px >= w || py < 0 || py >= h) continue;
    const start = py * w + px;
    if (fill[start] !== 1 || ink[start] !== 0) continue; // only reopen filled paper
    let sp = 0;
    stack[sp++] = start;
    fill[start] = 0;
    while (sp) {
      const c = stack[--sp];
      const x = c % w;
      const y = (c - x) / w;
      if (x > 0 && fill[c - 1] === 1 && ink[c - 1] === 0) {
        fill[c - 1] = 0;
        stack[sp++] = c - 1;
      }
      if (x < w - 1 && fill[c + 1] === 1 && ink[c + 1] === 0) {
        fill[c + 1] = 0;
        stack[sp++] = c + 1;
      }
      if (y > 0 && fill[c - w] === 1 && ink[c - w] === 0) {
        fill[c - w] = 0;
        stack[sp++] = c - w;
      }
      if (y < h - 1 && fill[c + w] === 1 && ink[c + w] === 0) {
        fill[c + w] = 0;
        stack[sp++] = c + w;
      }
    }
  }
  releaseI32(stack);
}

// Strip scanner-shadow bands hugging the image edges: walk inward from each
// edge while that scanline is overwhelmingly ink, clearing it to paper. A real
// drawing never produces a near-solid line spanning a whole edge, so the
// artwork is safe; this also stops a full black frame from breaking the flood.
export function trimDarkEdges(ink: Uint8Array, w: number, h: number, frac = 0.6, maxDepthFrac = 0.1): void {
  const maxRows = Math.max(1, Math.floor(h * maxDepthFrac));
  const maxCols = Math.max(1, Math.floor(w * maxDepthFrac));
  const rowInk = (y: number) => {
    let c = 0;
    for (let x = 0; x < w; x++) c += ink[y * w + x];
    return c;
  };
  const colInk = (x: number) => {
    let c = 0;
    for (let y = 0; y < h; y++) c += ink[y * w + x];
    return c;
  };
  const clearRow = (y: number) => {
    for (let x = 0; x < w; x++) ink[y * w + x] = 0;
  };
  const clearCol = (x: number) => {
    for (let y = 0; y < h; y++) ink[y * w + x] = 0;
  };
  for (let k = 0; k < maxRows; k++) {
    if (rowInk(k) < frac * w) break;
    clearRow(k);
  }
  for (let k = 0; k < maxRows; k++) {
    if (rowInk(h - 1 - k) < frac * w) break;
    clearRow(h - 1 - k);
  }
  for (let k = 0; k < maxCols; k++) {
    if (colInk(k) < frac * h) break;
    clearCol(k);
  }
  for (let k = 0; k < maxCols; k++) {
    if (colInk(w - 1 - k) < frac * h) break;
    clearCol(w - 1 - k);
  }
}

// Detect the horizontal rule line near the top of a scan (the two-per-page
// divider) and return a crop that drops everything above it. Conservative:
// only fires for a thin, wide-spanning dark band that is isolated from the
// figure by whitespace below it. Returns null when nothing convincing is found.
export function detectTopRuleCrop(
  gray: Uint8ClampedArray,
  w: number,
  h: number,
  threshold: number,
): { x: number; y: number; w: number; h: number } | null {
  const T = threshold; // same "ink" cutoff the pipeline uses
  const noise = w * 0.01;
  const search = Math.floor(h * 0.35);
  const rowDark = (y: number) => {
    let c = 0;
    const base = y * w;
    for (let x = 0; x < w; x++) if (gray[base + x] < T) c++;
    return c;
  };

  let y = 0;
  while (y < search && rowDark(y) <= noise) y++;
  if (y >= search) return null;
  const start = y;
  let end = y;
  let gap = 0;
  for (let yy = y; yy < search; yy++) {
    if (yy - start > h * 0.06) break;
    if (rowDark(yy) > noise) {
      end = yy;
      gap = 0;
    } else if (++gap > 2) break;
  }
  if (end - start + 1 > h * 0.05) return null; // too thick to be a rule

  // Union horizontal extent across the whole band (dashed/slanted rules only
  // span the width when taken together, not row by row).
  let l = w;
  let r = -1;
  for (let yy = start; yy <= end; yy++) {
    const base = yy * w;
    for (let x = 0; x < w; x++) if (gray[base + x] < T) { if (x < l) l = x; if (x > r) r = x; }
  }
  if (r < 0 || r - l + 1 < w * 0.5) return null; // not wide-spanning

  let gapRows = 0;
  for (let yy = end + 1; yy < h && rowDark(yy) <= noise; yy++) gapRows++;
  if (gapRows < 2) return null; // must be isolated from the figure below

  const cropTop = Math.min(h - 1, end + 1);
  return { x: 0, y: cropTop, w, h: h - cropTop };
}

// Remove small disconnected ink specks/fragments (and dashed-line remnants):
// clear any 8-connected ink component with fewer than minArea pixels.
// "Clear stray bits": remove small disconnected specks — but only ISOLATED
// ones. A speck sitting close to larger ink is usually meaningful (the dot of
// an i, punctuation, a dash of hand-lettering), and the bottom-left band is
// the artist's hand-written date/signature: both are kept. This keeps the
// checkbox safe to leave on instead of eating wanted marks.
export function despeckleInk(ink: Uint8Array, w: number, h: number, minArea: number): void {
  const seen = acquireU8(w * h);
  const stack = acquireI32(w * h); // seen-guarded: total pushes ≤ w*h
  let sp = 0;
  type C = { x0: number; y0: number; x1: number; y1: number; area: number; members: number[] | null };
  const comps: C[] = [];
  for (let i = 0; i < ink.length; i++) {
    if (ink[i] !== 1 || seen[i]) continue;
    sp = 0;
    stack[sp++] = i;
    seen[i] = 1;
    let x0 = w, y0 = h, x1 = -1, y1 = -1, areaC = 0;
    let members: number[] | null = [];
    while (sp) {
      const c = stack[--sp];
      areaC++;
      if (members) {
        if (areaC <= minArea) members.push(c);
        else members = null; // big component: pixels not needed
      }
      const x = c % w;
      const y = (c - x) / w;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const n = ny * w + nx;
          if (ink[n] === 1 && !seen[n]) {
            seen[n] = 1;
            stack[sp++] = n;
          }
        }
      }
    }
    comps.push({ x0, y0, x1, y1, area: areaC, members });
  }
  releaseU8(seen);
  releaseI32(stack);
  const prox = Math.max(8, Math.round(Math.min(w, h) * 0.008));
  for (const c of comps) {
    if (c.area >= minArea || !c.members) continue;
    const cx = (c.x0 + c.x1) / 2;
    const cy = (c.y0 + c.y1) / 2;
    // Handwriting band: the date/signature lives bottom-left — never despeckle.
    if (cy > 0.75 * h && cx < 0.48 * w) continue;
    // Near bigger ink → part of lettering/detail, keep it.
    let anchored = false;
    for (const o of comps) {
      if (o === c || o.area < Math.max(minArea, c.area * 4)) continue;
      const gx = Math.max(0, Math.max(c.x0 - o.x1, o.x0 - c.x1));
      const gy = Math.max(0, Math.max(c.y0 - o.y1, o.y0 - c.y1));
      if (Math.max(gx, gy) <= prox) { anchored = true; break; }
    }
    if (!anchored) for (const i of c.members) ink[i] = 0;
  }
}

// Remove ruled/divider lines hugging the top or bottom margin. Scanning inward
// from the edge, rows are grouped into bands (separated by whitespace); a band
// is cleared when its *union* horizontal extent spans most of the width but its
// ink is sparse — i.e. a thin line, whether solid, dashed, or slanted — and it's
// short. Scanning stops at the first band that looks like real content, so the
// figure is never touched.
export function trimRuledBands(ink: Uint8Array, w: number, h: number, level: number): void {
  const spanFrac = 0.55 - 0.06 * level; // required extent as a fraction of width
  const maxDensity = 1.0 + 0.6 * level; // max avg ink px per column-of-extent (thin)
  const maxBandFrac = 0.05 + 0.02 * level; // band height cap
  const searchFrac = 0.2 + 0.06 * level; // how deep from the edge to look
  const inkThresh = 1;

  const cnt = new Int32Array(h);
  const left = new Int32Array(h);
  const right = new Int32Array(h);
  for (let y = 0; y < h; y++) {
    let c = 0;
    let l = w;
    let r = -1;
    const base = y * w;
    for (let x = 0; x < w; x++) {
      if (ink[base + x]) {
        c++;
        if (x < l) l = x;
        r = x;
      }
    }
    cnt[y] = c;
    left[y] = l;
    right[y] = r;
  }

  const search = Math.floor(h * searchFrac);
  const maxBand = h * maxBandFrac;
  const clearRow = (y: number) => {
    const b = y * w;
    for (let x = 0; x < w; x++) ink[b + x] = 0;
  };
  const bandStats = (lo: number, hi: number) => {
    let l = w;
    let r = -1;
    let tot = 0;
    for (let y = lo; y <= hi; y++) {
      if (cnt[y] > 0) {
        if (left[y] < l) l = left[y];
        if (right[y] > r) r = right[y];
        tot += cnt[y];
      }
    }
    return { extent: r - l + 1, tot };
  };
  const isLine = (lo: number, hi: number) => {
    const { extent, tot } = bandStats(lo, hi);
    return extent >= spanFrac * w && tot <= maxDensity * extent && hi - lo + 1 <= maxBand;
  };

  // From the top edge inward.
  for (let y = 0; y < search; ) {
    if (cnt[y] <= inkThresh) {
      y++;
      continue;
    }
    let end = y;
    let gap = 0;
    for (let yy = y; yy < h; yy++) {
      if (yy - y > maxBand) break; // too tall to be a thin line
      if (cnt[yy] > inkThresh) {
        end = yy;
        gap = 0;
      } else if (++gap > 1) break; // whitespace ends the band
    }
    if (isLine(y, end)) {
      for (let k = y; k <= end; k++) clearRow(k);
      y = end + 1;
    } else break; // real content
  }
  // From the bottom edge inward.
  for (let y = h - 1; y > h - 1 - search; ) {
    if (cnt[y] <= inkThresh) {
      y--;
      continue;
    }
    let start = y;
    let gap = 0;
    for (let yy = y; yy >= 0; yy--) {
      if (y - yy > maxBand) break;
      if (cnt[yy] > inkThresh) {
        start = yy;
        gap = 0;
      } else if (++gap > 1) break;
    }
    if (isLine(start, y)) {
      for (let k = start; k <= y; k++) clearRow(k);
      y = start - 1;
    } else break;
  }
}

// Edge cleanup at a given strength (0 = off). Solid shadow bands hugging the
// edges plus thin ruled/divider lines near the top and bottom margins; higher
// levels reach deeper and trigger more easily.
export function cleanEdges(ink: Uint8Array, w: number, h: number, level: number): void {
  if (level <= 0) return;
  trimDarkEdges(ink, w, h, 0.6, 0.06 + 0.03 * level);
  trimRuledBands(ink, w, h, level);
}

// Scanline-fill a polygon (image-space points), calling clear(i) for each pixel
// inside it. Used by the Erase tool to wipe everything within a drawn shape.
export function fillPolygon(
  w: number,
  h: number,
  pts: { x: number; y: number }[],
  clear: (i: number) => void,
): void {
  const n = pts.length;
  if (n < 3) return;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const y0 = Math.max(0, Math.ceil(minY));
  const y1 = Math.min(h - 1, Math.floor(maxY));
  const xs: number[] = [];
  for (let y = y0; y <= y1; y++) {
    xs.length = 0;
    for (let i = 0; i < n; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % n];
      if ((a.y <= y && b.y > y) || (b.y <= y && a.y > y)) {
        xs.push(a.x + ((y - a.y) / (b.y - a.y)) * (b.x - a.x));
      }
    }
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      let xa = Math.ceil(xs[k]);
      let xb = Math.floor(xs[k + 1]);
      if (xa < 0) xa = 0;
      if (xb > w - 1) xb = w - 1;
      const base = y * w;
      for (let x = xa; x <= xb; x++) clear(base + x);
    }
  }
}

// Suspicious enclosed orange "pockets" — 4-connected components of filled paper
// (fill && !ink) whose area is in [minArea, maxArea] AND which are CONCAVITIES of
// the figure: background trapped by a limb thinner than ~2*bridge. We detect that
// by morphologically closing the true background — a concavity gets absorbed into
// the closed background, while deep interior regions (torso fragments split by
// hatching) do not. This is what distinguishes the akimbo triangle / limb gaps
// (errors) from legitimate interior fill. Returns a representative interior point
// per pocket, largest-first — numbered targets for the agent (no coordinates).
export function enclosedPockets(
  masks: Masks,
  w: number,
  h: number,
  minArea: number,
  maxArea: number,
  bridge: number,
): { x: number; y: number; area: number }[] {
  const { ink, fill } = masks;
  const bg = computeBackground(ink, w, h);
  const bgClosed = close(bg, w, h, bridge); // background + bridged concavities
  if (bgClosed !== bg) releaseU8(bg);
  const isP = (i: number) => fill[i] === 1 && ink[i] === 0;
  const seen = acquireU8(w * h);
  const stack: number[] = [];
  const res: { x: number; y: number; area: number }[] = [];
  for (let i = 0; i < fill.length; i++) {
    if (!isP(i) || seen[i]) continue;
    stack.length = 0;
    stack.push(i);
    seen[i] = 1;
    let area = 0;
    let sx = 0;
    let sy = 0;
    let inClosed = 0;
    const members: number[] = [];
    while (stack.length) {
      const c = stack.pop()!;
      area++;
      const x = c % w;
      const y = (c - x) / w;
      sx += x;
      sy += y;
      if (bgClosed[c]) inClosed++;
      if (area <= maxArea) members.push(c);
      if (x > 0 && !seen[c - 1] && isP(c - 1)) { seen[c - 1] = 1; stack.push(c - 1); }
      if (x < w - 1 && !seen[c + 1] && isP(c + 1)) { seen[c + 1] = 1; stack.push(c + 1); }
      if (y > 0 && !seen[c - w] && isP(c - w)) { seen[c - w] = 1; stack.push(c - w); }
      if (y < h - 1 && !seen[c + w] && isP(c + w)) { seen[c + w] = 1; stack.push(c + w); }
    }
    if (area < minArea || area > maxArea) continue;
    if (inClosed < area * 0.6) continue; // not a background concavity → keep filled
    const cx = sx / area;
    const cy = sy / area;
    const best = nearestToCentroid(members, cx, cy, w);
    res.push({ x: best % w, y: Math.floor(best / w), area });
  }
  releaseU8(seen);
  releaseU8(bgClosed);
  res.sort((a, b) => b.area - a.area);
  return res;
}

// Floating ink blobs — candidate stray marks / crossed-out labels / detached
// scribbles offered to the agent as numbered "erase" targets (Set-of-Mark)
// instead of raw coordinates. We take 8-connected components of ink === 1, drop
// the single LARGEST one (the main figure: its outline + hatching), and return
// the rest whose area is in [minArea, maxArea] — small enough to skip the huge
// figure/label-box, large enough to skip speckle noise. Each result carries a
// representative interior pixel near the centroid, the pixel area, and the
// inclusive bounding box. Largest-area first.
export function floatingInkComponents(
  masks: Masks,
  w: number,
  h: number,
  minArea: number,
  maxArea: number,
): { x: number; y: number; area: number; x0: number; y0: number; x1: number; y1: number }[] {
  const { ink } = masks;
  const seen = new Uint8Array(w * h);
  const stack: number[] = [];
  type Comp = {
    area: number;
    sx: number;
    sy: number;
    x0: number;
    y0: number;
    x1: number;
    y1: number;
    members: number[];
  };
  const comps: Comp[] = [];
  let maxAreaComp = -1; // index of the single largest component (the figure)
  let maxAreaVal = -1;
  for (let i = 0; i < ink.length; i++) {
    if (ink[i] !== 1 || seen[i]) continue;
    stack.length = 0;
    stack.push(i);
    seen[i] = 1;
    let area = 0;
    let sx = 0;
    let sy = 0;
    let bx0 = w;
    let by0 = h;
    let bx1 = -1;
    let by1 = -1;
    const members: number[] = [];
    while (stack.length) {
      const c = stack.pop()!;
      area++;
      const x = c % w;
      const y = (c - x) / w;
      sx += x;
      sy += y;
      if (x < bx0) bx0 = x;
      if (x > bx1) bx1 = x;
      if (y < by0) by0 = y;
      if (y > by1) by1 = y;
      if (area <= maxArea) members.push(c); // cap stored members for memory
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const n = ny * w + nx;
          if (ink[n] === 1 && !seen[n]) {
            seen[n] = 1;
            stack.push(n);
          }
        }
      }
    }
    if (area > maxAreaVal) {
      maxAreaVal = area;
      maxAreaComp = comps.length;
    }
    comps.push({ area, sx, sy, x0: bx0, y0: by0, x1: bx1, y1: by1, members });
  }

  const res: { x: number; y: number; area: number; x0: number; y0: number; x1: number; y1: number }[] = [];
  for (let k = 0; k < comps.length; k++) {
    if (k === maxAreaComp) continue; // exclude the main figure
    const cp = comps[k];
    if (cp.area < minArea || cp.area > maxArea) continue;
    const cx = cp.sx / cp.area;
    const cy = cp.sy / cp.area;
    const best = nearestToCentroid(cp.members, cx, cy, w);
    res.push({
      x: best % w,
      y: Math.floor(best / w),
      area: cp.area,
      x0: cp.x0,
      y0: cp.y0,
      x1: cp.x1,
      y1: cp.y1,
    });
  }
  res.sort((a, b) => b.area - a.area);
  return res;
}

// A candidate line-gap: a region of paper that leaks to the background through
// a narrow opening in the linework. Found by close-and-diff (see gapCandidates).
export interface GapRegion {
  x: number; // representative pixel inside the newly-enclosed region (near centroid)
  y: number;
  area: number; // px of the newly-enclosed region
  rSeal: number; // smallest close radius that seals it (confidence: small = hairline gap)
  strokes: Stroke[]; // ready-to-apply closing strokes, one per gap mouth
  tip?: boolean; // found by tip-bridging (see tipSealCandidates): tap-to-apply
  // only — excluded from blind bulk-apply until trace-verified like the rest
}

// Synthesize one closing stroke per gap mouth of a newly-enclosed region.
// The "bridge" is the close-added ink (inkR && !ink) 8-adjacent to the region:
// exactly the material the morphological close laid across each opening. Each
// 8-connected bridge cluster is one mouth; we anchor its stroke on the
// original-ink pixels flanking it (Chebyshev distance <= 2) and span the
// farthest-apart anchor pair, so the stroke rides from lip to lip of the gap.
// `mark` is an all-zero scratch buffer, restored to zero before returning.
function gapStrokes(
  ink: Uint8Array,
  inkR: Uint8Array,
  members: number[],
  mark: Uint8Array,
  w: number,
  h: number,
  r: number,
): Stroke[] {
  // mark values: 2 = region member, 3 = bridge, 4 = anchor, 5 = clustered bridge
  for (const c of members) mark[c] = 2;
  const bridge: number[] = [];
  for (const c of members) {
    const x = c % w;
    const y = (c - x) / w;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = y + dy;
      if (ny < 0 || ny >= h) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx;
        if (nx < 0 || nx >= w) continue;
        const n = ny * w + nx;
        if (mark[n] === 0 && inkR[n] === 1 && ink[n] === 0) {
          mark[n] = 3;
          bridge.push(n);
        }
      }
    }
  }
  const size = Math.max(3, 2 * r + 2);
  const strokes: Stroke[] = [];
  const stack: number[] = [];
  const cluster: number[] = [];
  const anchors: number[] = [];
  for (const b0 of bridge) {
    if (mark[b0] !== 3) continue; // already claimed by an earlier cluster
    cluster.length = 0;
    stack.length = 0;
    stack.push(b0);
    mark[b0] = 5;
    while (stack.length) {
      const c = stack.pop()!;
      cluster.push(c);
      const x = c % w;
      const y = (c - x) / w;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const n = ny * w + nx;
          if (mark[n] === 3) {
            mark[n] = 5;
            stack.push(n);
          }
        }
      }
    }
    // Anchors: original-ink pixels flanking this mouth.
    anchors.length = 0;
    for (const c of cluster) {
      const x = c % w;
      const y = (c - x) / w;
      for (let dy = -2; dy <= 2; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -2; dx <= 2; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const n = ny * w + nx;
          if (ink[n] === 1 && mark[n] !== 4) {
            mark[n] = 4;
            anchors.push(n);
          }
        }
      }
    }
    // Farthest-apart pair among the anchors (fall back to the cluster itself
    // when fewer than two anchors exist). Strided when large to stay O(cap^2).
    const pool = anchors.length >= 2 ? anchors : cluster;
    const step = pool.length > 512 ? Math.ceil(pool.length / 512) : 1;
    let ai = pool[0];
    let bi = pool[0];
    let bestD = -1;
    for (let p = 0; p < pool.length; p += step) {
      const px = pool[p] % w;
      const py = (pool[p] - px) / w;
      for (let q = p + step; q < pool.length; q += step) {
        const qx = pool[q] % w;
        const qy = (pool[q] - qx) / w;
        const d = (px - qx) * (px - qx) + (py - qy) * (py - qy);
        if (d > bestD) {
          bestD = d;
          ai = pool[p];
          bi = pool[q];
        }
      }
    }
    strokes.push({
      points: [
        { x: ai % w, y: Math.floor(ai / w) },
        { x: bi % w, y: Math.floor(bi / w) },
      ],
      size,
    });
    for (const c of anchors) mark[c] = 0;
  }
  for (const c of members) mark[c] = 0;
  for (const c of bridge) mark[c] = 0;
  return strokes;
}

// Core of gapCandidates: multi-radius close-and-diff over a caller-supplied
// notion of "open before we started" (bg0). Regions newly enclosed at each
// radius are offered to `accept(area, r, members)`; accepted ones get their
// mouth strokes synthesized. Callers: gapCandidates (bg0 = the image's own
// background, plain area-band accept) and analyzeAll (bg0 = the NATIVE-res
// background pooled to half-res — so hairline gaps that the downsample itself
// sealed still register at the first radius — plus a wide-mouth accept).
function gapScan(
  ink: Uint8Array,
  w: number,
  h: number,
  radii: number[],
  bg0: Uint8Array,
  memberCap: number,
  accept: (area: number, r: number, members: number[]) => boolean,
): GapRegion[] {
  const res: GapRegion[] = [];
  const seen = acquireU8(w * h);
  const mark = acquireU8(w * h); // scratch for gapStrokes
  const stack: number[] = [];
  let bgPrev = bg0;
  for (const r of radii) {
    const inkR = close(ink, w, h, r);
    const bgR = computeBackground(inkR, w, h);
    // Newly enclosed at exactly this radius: paper that was background before
    // but is neither background nor close-added ink now.
    const isNew = (i: number) => bgPrev[i] === 1 && bgR[i] === 0 && inkR[i] === 0;
    seen.fill(0);
    for (let i = 0; i < ink.length; i++) {
      if (!isNew(i) || seen[i]) continue;
      stack.length = 0;
      stack.push(i);
      seen[i] = 1;
      let area = 0;
      let sx = 0;
      let sy = 0;
      const members: number[] = [];
      while (stack.length) {
        const c = stack.pop()!;
        area++;
        const x = c % w;
        const y = (c - x) / w;
        sx += x;
        sy += y;
        if (area <= memberCap) members.push(c); // cap stored members for memory
        if (x > 0 && !seen[c - 1] && isNew(c - 1)) { seen[c - 1] = 1; stack.push(c - 1); }
        if (x < w - 1 && !seen[c + 1] && isNew(c + 1)) { seen[c + 1] = 1; stack.push(c + 1); }
        if (y > 0 && !seen[c - w] && isNew(c - w)) { seen[c - w] = 1; stack.push(c - w); }
        if (y < h - 1 && !seen[c + w] && isNew(c + w)) { seen[c + w] = 1; stack.push(c + w); }
      }
      if (!accept(area, r, members)) continue;
      const cx = sx / area;
      const cy = sy / area;
      const best = nearestToCentroid(members, cx, cy, w);
      const strokes = gapStrokes(ink, inkR, members, mark, w, h, r);
      res.push({ x: best % w, y: Math.floor(best / w), area, rSeal: r, strokes });
    }
    // Later radii only report regions the smaller ones didn't capture.
    if (bgPrev !== bg0) releaseU8(bgPrev);
    bgPrev = bgR;
    if (inkR !== ink) releaseU8(inkR);
  }
  if (bgPrev !== bg0) releaseU8(bgPrev);
  releaseU8(seen);
  releaseU8(mark);
  res.sort((a, b) => b.area - a.area);
  return res;
}

// Gap candidates — multi-radius close-and-diff. For each close radius r
// (ascending), a region of paper that was background before closing but is
// enclosed after it leaks to the outside only through an opening narrower than
// ~2r: a candidate unclosed line. The smallest radius that seals a region is
// its rSeal (hairline gaps seal early). Each region carries synthesized
// closing strokes, one per gap mouth, ready to feed back through
// rasterizeStrokes. Largest-area first.
export function gapCandidates(
  ink: Uint8Array,
  w: number,
  h: number,
  minArea: number,
  maxArea: number,
  radii: number[] = [2, 3, 4, 6, 8, 12, 16],
): GapRegion[] {
  return gapScan(
    ink,
    w,
    h,
    radii,
    computeBackground(ink, w, h),
    maxArea,
    (area) => area >= minArea && area <= maxArea,
  );
}

// Bare linework — paper that sits close to ink but nowhere near any fill,
// i.e. drawn-but-unfilled areas. A filled limb contributes nothing (its fill
// is just across the line, within k); an unfilled arm lights up as one big
// region. Returns 4-connected components of that mask with area >= minArea,
// each with a representative pixel near the centroid and the inclusive
// bounding box. Largest-area first.
export function bareInkRegions(
  masks: Masks,
  w: number,
  h: number,
  k: number, // neighborhood radius, caller passes ~12 scaled
  minArea: number,
): { x: number; y: number; area: number; x0: number; y0: number; x1: number; y1: number }[] {
  return bareComponents(bareMask(masks, w, h, k), w, h, minArea);
}

// The "bare" pixel mask itself (paper near ink, nowhere near fill) — shared by
// bareInkRegions and analyzeAll (which also uses the near-fill side as a guard
// for wide-mouth gap candidates).
function bareMask(masks: Masks, w: number, h: number, k: number): Uint8Array {
  const { ink, fill } = masks;
  const nearInk = morph(ink, w, h, k, 1);
  const nearFill = morph(fill, w, h, k, 1);
  const bare = new Uint8Array(w * h);
  for (let i = 0; i < bare.length; i++) {
    bare[i] = nearInk[i] === 1 && nearFill[i] === 0 && ink[i] === 0 ? 1 : 0;
  }
  return bare;
}

function bareComponents(
  bare: Uint8Array,
  w: number,
  h: number,
  minArea: number,
): { x: number; y: number; area: number; x0: number; y0: number; x1: number; y1: number }[] {
  const memberCap = 65536; // cap stored members for memory
  const seen = new Uint8Array(w * h);
  const stack: number[] = [];
  const res: { x: number; y: number; area: number; x0: number; y0: number; x1: number; y1: number }[] = [];
  for (let i = 0; i < bare.length; i++) {
    if (bare[i] !== 1 || seen[i]) continue;
    stack.length = 0;
    stack.push(i);
    seen[i] = 1;
    let area = 0;
    let sx = 0;
    let sy = 0;
    let bx0 = w;
    let by0 = h;
    let bx1 = -1;
    let by1 = -1;
    const members: number[] = [];
    while (stack.length) {
      const c = stack.pop()!;
      area++;
      const x = c % w;
      const y = (c - x) / w;
      sx += x;
      sy += y;
      if (x < bx0) bx0 = x;
      if (x > bx1) bx1 = x;
      if (y < by0) by0 = y;
      if (y > by1) by1 = y;
      if (area <= memberCap) members.push(c);
      if (x > 0 && !seen[c - 1] && bare[c - 1] === 1) { seen[c - 1] = 1; stack.push(c - 1); }
      if (x < w - 1 && !seen[c + 1] && bare[c + 1] === 1) { seen[c + 1] = 1; stack.push(c + 1); }
      if (y > 0 && !seen[c - w] && bare[c - w] === 1) { seen[c - w] = 1; stack.push(c - w); }
      if (y < h - 1 && !seen[c + w] && bare[c + w] === 1) { seen[c + w] = 1; stack.push(c + w); }
    }
    if (area < minArea) continue;
    const cx = sx / area;
    const cy = sy / area;
    const best = nearestToCentroid(members, cx, cy, w);
    res.push({ x: best % w, y: Math.floor(best / w), area, x0: bx0, y0: by0, x1: bx1, y1: by1 });
  }
  res.sort((a, b) => b.area - a.area);
  return res;
}

// Tap-to-erase: the user clicks an unwanted mark (a crossed-out label, a
// divider-line remnant) and we erase its whole 8-connected ink component.
// Guards: snap the tap to ink within a few px; refuse anything big enough to
// plausibly be the figure (area cap); refuse components sitting on the orange
// fill (label text on the sign) — the ring just outside the bbox must be
// mostly background. When the tapped component is LINE-LIKE (a wide, thin,
// sparse band — a dashed/slanted divider), the tap takes the whole band:
// every other small thin fragment within its y-range is erased too (a
// recorded session showed a dash-by-dash tap being undone in favor of a
// lasso). Returns one erase polygon per component, or null.
export function eraseComponentAt(
  masks: Masks,
  w: number,
  h: number,
  px: number,
  py: number,
): { x: number; y: number }[][] | null {
  const { ink, fill } = masks;
  px |= 0;
  py |= 0;
  // Snap to the nearest ink pixel. Scale-aware: 6px was near-invisible on a
  // 3716px scan and made taps on sketchy multi-stroke marks miss entirely.
  const snapR = Math.max(6, Math.round(Math.min(w, h) * 0.01));
  let start = -1;
  outer: for (let r = 0; r <= snapR; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const x = px + dx;
        const y = py + dy;
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        if (ink[y * w + x] === 1) {
          start = y * w + x;
          break outer;
        }
      }
    }
  }
  if (start < 0) return null;
  const maxArea = Math.round(w * h * 0.06);
  const seen = new Uint8Array(w * h);
  type Comp = { area: number; x0: number; y0: number; x1: number; y1: number; members: number[] };
  const grow = (from: number, keepMembers: boolean): Comp => {
    const stack = [from];
    seen[from] = 1;
    let area = 0;
    let x0 = w;
    let y0 = h;
    let x1 = -1;
    let y1 = -1;
    const members: number[] = [];
    while (stack.length) {
      const c = stack.pop()!;
      area++;
      if (keepMembers && area <= maxArea) members.push(c);
      const x = c % w;
      const y = (c - x) / w;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const n = ny * w + nx;
          if (ink[n] === 1 && !seen[n]) {
            seen[n] = 1;
            stack.push(n);
          }
        }
      }
    }
    return { area, x0, y0, x1, y1, members };
  };
  const comp = grow(start, true);
  const { area, x0, y0, x1, y1 } = comp;
  if (area > maxArea) return null; // far too big to be a stray
  // NEVER erase the figure: label the remaining components (keeping the small
  // ones — band candidates) and refuse unless some other component is clearly
  // bigger than the tapped one (the figure dwarfs any real stray). Also
  // catches sign text connected to the figure.
  const others: Comp[] = [];
  let biggestOther = 0;
  for (let i = 0; i < ink.length; i++) {
    if (ink[i] === 1 && !seen[i]) {
      const c = grow(i, true);
      if (c.area > biggestOther) biggestOther = c.area;
      if (c.area <= maxArea) others.push(c);
    }
  }
  if (biggestOther < area * 2) return null; // tapped the (near-)largest thing → refuse
  // Ring check: mostly background around the bbox → a real stray; mostly
  // orange → it's ON the fill (label text) → refuse.
  const ringMostlyBackground = (c: Comp): boolean => {
    let orange = 0;
    let bgN = 0;
    const pad = 3;
    const sample = (x: number, y: number) => {
      if (x < 0 || y < 0 || x >= w || y >= h) return;
      const i = y * w + x;
      if (ink[i]) return;
      if (fill[i]) orange++;
      else bgN++;
    };
    for (let x = c.x0 - pad; x <= c.x1 + pad; x++) {
      sample(x, c.y0 - pad);
      sample(x, c.y1 + pad);
    }
    for (let y = c.y0 - pad; y <= c.y1 + pad; y++) {
      sample(c.x0 - pad, y);
      sample(c.x1 + pad, y);
    }
    return bgN > orange;
  };
  if (!ringMostlyBackground(comp)) return null;
  // Erase the component's PIXELS, not its bounding box: a slanted line's bbox
  // sweeps across the figure (fist tops lost to the rectangle). Decompose into
  // 48px-wide slices, each hugging the component's actual extent, padded 2px.
  const p2 = 2;
  const polyOf = (c: { x0: number; y0: number; x1: number; y1: number }) => [
    { x: c.x0 - p2, y: c.y0 - p2 },
    { x: c.x1 + p2, y: c.y0 - p2 },
    { x: c.x1 + p2, y: c.y1 + p2 },
    { x: c.x0 - p2, y: c.y1 + p2 },
  ];
  const slicePolys = (c: Comp): { x: number; y: number }[][] => {
    if (c.x1 - c.x0 + 1 <= 64 || !c.members.length) return [polyOf(c)];
    const buckets = new Map<number, { x0: number; y0: number; x1: number; y1: number }>();
    for (const m of c.members) {
      const x = m % w;
      const y = (m - x) / w;
      const k = (x / 48) | 0;
      const b = buckets.get(k);
      if (!b) buckets.set(k, { x0: x, y0: y, x1: x, y1: y });
      else {
        if (x < b.x0) b.x0 = x;
        if (x > b.x1) b.x1 = x;
        if (y < b.y0) b.y0 = y;
        if (y > b.y1) b.y1 = y;
      }
    }
    return [...buckets.values()].map(polyOf);
  };
  const polys = slicePolys(comp);
  // Dashed/slanted divider: the tapped component is line-like → sweep the
  // whole band. Fellow fragments must be thin/small, overlap the band's
  // y-range, and pass the same on-fill guard. The figure can cross the band
  // safely: it exceeds maxArea (never in `others`) or fails the checks.
  const bw = x1 - x0 + 1;
  const bh = y1 - y0 + 1;
  const lineLike = bw >= 0.35 * w && bh <= 0.25 * h && area / (bw * bh) < 0.2;
  if (lineLike) {
    const yLo = y0 - Math.round(0.02 * h);
    const yHi = y1 + Math.round(0.02 * h);
    for (const c of others) {
      if (c.y0 < yLo || c.y1 > yHi) continue; // not confined to the band
      const cw = c.x1 - c.x0 + 1;
      const ch = c.y1 - c.y0 + 1;
      if (ch > 0.25 * h) continue;
      if (c.area / (cw * ch) >= 0.5 && c.area > 400) continue; // dense blob, not a line fragment
      if (!ringMostlyBackground(c)) continue;
      polys.push(...slicePolys(c));
    }
  } else {
    // Blob-like tap (a spare head study, a scribble): a sketched mark is MANY
    // detached strokes, and erasing one per tap means tapping the same head
    // three or four times. Grab the whole cluster: iteratively absorb nearby
    // small background-ringed components whose bbox comes within `near` of
    // the growing cluster bbox — strokes of one sketch sit tight together,
    // while a neighbouring head variant or the figure stays out of reach.
    const near = Math.max(16, Math.round(Math.min(w, h) * 0.02));
    let cx0 = x0, cy0 = y0, cx1 = x1, cy1 = y1;
    let total = area;
    const pool = others.filter((c) => c.area <= area * 3); // never absorb something dwarfing the tapped mark
    const used = new Set<Comp>();
    for (let pass = 0; pass < 8; pass++) {
      let grew = false;
      for (const c of pool) {
        if (used.has(c) || total + c.area > maxArea) continue;
        const gapX = Math.max(0, Math.max(cx0 - c.x1, c.x0 - cx1));
        const gapY = Math.max(0, Math.max(cy0 - c.y1, c.y0 - cy1));
        if (Math.max(gapX, gapY) > near) continue;
        if (!ringMostlyBackground(c)) continue;
        used.add(c);
        total += c.area;
        cx0 = Math.min(cx0, c.x0); cy0 = Math.min(cy0, c.y0);
        cx1 = Math.max(cx1, c.x1); cy1 = Math.max(cy1, c.y1);
        polys.push(...slicePolys(c));
        grew = true;
      }
      if (!grew) break;
    }
  }
  return polys;
}

// Graft tool: isolate the detached ink component under a tap and return its
// MEMBER PIXELS (not just erase polygons). Reuses the exact snap + flood-grow +
// guards of eraseComponentAt so the same things it refuses to erase, it refuses
// to lift: the figure itself (some other component must be ≥2× bigger) and
// components sitting on the orange fill (label text). Returns null when there's
// no grabbable part under the tap. The caller ghosts these pixels while
// dragging and, on drop, commits a Graft edit with the translation.
export function liftComponentAt(
  masks: Masks,
  w: number,
  h: number,
  px: number,
  py: number,
): { members: Point[]; x: number; y: number; x0: number; y0: number; x1: number; y1: number } | null {
  const { ink, fill } = masks;
  px |= 0;
  py |= 0;
  const snapR = Math.max(6, Math.round(Math.min(w, h) * 0.01));
  let start = -1;
  outer: for (let r = 0; r <= snapR; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const x = px + dx;
        const y = py + dy;
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        if (ink[y * w + x] === 1) {
          start = y * w + x;
          break outer;
        }
      }
    }
  }
  if (start < 0) return null;
  const maxArea = Math.round(w * h * 0.06);
  const seen = new Uint8Array(w * h);
  type Comp = { area: number; x0: number; y0: number; x1: number; y1: number; sx: number; sy: number; members: number[] };
  const grow = (from: number, keepMembers: boolean): Comp => {
    const stack = [from];
    seen[from] = 1;
    let area = 0;
    let x0 = w;
    let y0 = h;
    let x1 = -1;
    let y1 = -1;
    let sx = 0;
    let sy = 0;
    const members: number[] = [];
    while (stack.length) {
      const c = stack.pop()!;
      area++;
      if (keepMembers && area <= maxArea) members.push(c);
      const x = c % w;
      const y = (c - x) / w;
      sx += x;
      sy += y;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const n = ny * w + nx;
          if (ink[n] === 1 && !seen[n]) {
            seen[n] = 1;
            stack.push(n);
          }
        }
      }
    }
    return { area, x0, y0, x1, y1, sx, sy, members };
  };
  const comp = grow(start, true);
  if (comp.area > maxArea) return null; // too big to be a detached part
  // NEVER lift the figure: label the rest and refuse unless some component
  // clearly dwarfs the tapped one (as eraseComponentAt does).
  let biggestOther = 0;
  for (let i = 0; i < ink.length; i++) {
    if (ink[i] === 1 && !seen[i]) {
      const c = grow(i, false);
      if (c.area > biggestOther) biggestOther = c.area;
    }
  }
  if (biggestOther < comp.area * 2) return null;
  // Ring check: mostly background around the bbox → a real detached part;
  // mostly orange → it's ON the fill (label text) → refuse.
  let orange = 0;
  let bgN = 0;
  const pad = 3;
  const sample = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const i = y * w + x;
    if (ink[i]) return;
    if (fill[i]) orange++;
    else bgN++;
  };
  for (let x = comp.x0 - pad; x <= comp.x1 + pad; x++) {
    sample(x, comp.y0 - pad);
    sample(x, comp.y1 + pad);
  }
  for (let y = comp.y0 - pad; y <= comp.y1 + pad; y++) {
    sample(comp.x0 - pad, y);
    sample(comp.x1 + pad, y);
  }
  if (bgN <= orange) return null;
  const cx = comp.sx / comp.area;
  const cy = comp.sy / comp.area;
  const rep = nearestToCentroid(comp.members, cx, cy, w);
  return {
    members: comp.members.map((i) => ({ x: i % w, y: Math.floor(i / w) })),
    x: rep % w,
    y: Math.floor(rep / w),
    x0: comp.x0,
    y0: comp.y0,
    x1: comp.x1,
    y1: comp.y1,
  };
}

// Apply Graft edits to an ink mask IN PLACE: for each graft, clear its source
// pixels (so the fill recomputes as if the part were never drawn there) then
// stamp the same pixels translated by (dx,dy) at the drop location. Seaming &
// re-fill happen afterwards in computeMasks.
export function applyGrafts(ink: Uint8Array, w: number, h: number, grafts: Graft[]): void {
  for (const g of grafts) {
    if (!g.src.length) continue;
    const dx = Math.round(g.dx);
    const dy = Math.round(g.dy);
    for (const p of g.src) {
      const x = p.x | 0;
      const y = p.y | 0;
      if (x >= 0 && y >= 0 && x < w && y < h) ink[y * w + x] = 0;
    }
    for (const p of g.src) {
      const x = (p.x | 0) + dx;
      const y = (p.y | 0) + dy;
      if (x >= 0 && y >= 0 && x < w && y < h) ink[y * w + x] = 1;
    }
  }
}

// After grafts are stamped, try to seal the new seam between each grafted part
// and the figure so the region fills. Probes paper pixels immediately adjacent
// to the stamped ink (spread-sampled, capped) with localSealStrokes: a genuine
// leak through the seam gets a closing stroke; already-enclosed paper returns
// null and is left untouched. Returns the closing strokes to OR into the ink.
export function graftSealStrokes(ink: Uint8Array, w: number, h: number, grafts: Graft[]): Stroke[] {
  const bg = computeBackground(ink, w, h);
  const out: Stroke[] = [];
  for (const g of grafts) {
    if (!g.src.length) continue;
    const dx = Math.round(g.dx);
    const dy = Math.round(g.dy);
    const stamped = new Set<number>();
    for (const p of g.src) {
      const x = (p.x | 0) + dx;
      const y = (p.y | 0) + dy;
      if (x >= 0 && y >= 0 && x < w && y < h) stamped.add(y * w + x);
    }
    // Paper pixels 4-adjacent to the stamped part = candidate seam points.
    const targets: number[] = [];
    const isTarget = new Set<number>();
    for (const idx of stamped) {
      const x = idx % w;
      const y = (idx - x) / w;
      const nbr = [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ];
      for (const [ox, oy] of nbr) {
        const nx = x + ox;
        const ny = y + oy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const n = ny * w + nx;
        if (ink[n] === 0 && !isTarget.has(n)) {
          isTarget.add(n);
          targets.push(n);
        }
      }
    }
    const CAP = 16;
    const step = Math.max(1, Math.floor(targets.length / CAP));
    for (let k = 0; k < targets.length; k += step) {
      const n = targets[k];
      const x = n % w;
      const y = (n - x) / w;
      const s = localSealStrokes(ink, bg, w, h, x, y);
      if (s) out.push(...s);
    }
  }
  return out;
}

// Tap-to-fill: the user points at an unfilled spot (an open-fingered hand, a
// hair leak) and we try to seal it LOCALLY — close the ink inside a window
// around the tap at increasing radii until the tapped pixel stops leaking to
// true background, then synthesize the mouth-closing strokes (gapStrokes).
// Local closing handles what the global detector can't: multi-mouth openings
// like finger webs. Returns null when nothing seals (e.g. the region is open
// to the image border, or the tap is in plain background).
export function localSealStrokes(
  ink: Uint8Array,
  bg: Uint8Array, // true background of the FULL image (computeBackground)
  w: number,
  h: number,
  px: number,
  py: number,
): Stroke[] | null {
  px |= 0;
  py |= 0;
  if (px < 0 || py < 0 || px >= w || py >= h) return null;
  const scale = Math.max(1, Math.round(Math.min(w, h) / 800));
  const W = 90 * scale; // half-window
  const x0 = Math.max(0, px - W);
  const y0 = Math.max(0, py - W);
  const x1 = Math.min(w - 1, px + W);
  const y1 = Math.min(h - 1, py + W);
  const sw = x1 - x0 + 1;
  const sh = y1 - y0 + 1;
  const sub = new Uint8Array(sw * sh);
  for (let y = 0; y < sh; y++) {
    const srcRow = (y0 + y) * w + x0;
    sub.set(ink.subarray(srcRow, srcRow + sw), y * sw);
  }
  const ti = (py - y0) * sw + (px - x0);
  const mark = new Uint8Array(sw * sh);
  const stack: number[] = [];

  for (const r of [1, 2, 3, 4, 6, 8, 12, 16].map((v) => v * scale)) {
    const closed = close(sub, sw, sh, r);
    if (closed[ti]) return null; // the close swallowed the tap point itself
    // Flood from window-border pixels that are TRUE background in the full
    // image (so a border crossing the figure's interior doesn't leak in).
    const reach = new Uint8Array(sw * sh);
    stack.length = 0;
    const seed = (sx: number, sy: number) => {
      const i = sy * sw + sx;
      if (closed[i] === 0 && reach[i] === 0 && bg[(y0 + sy) * w + (x0 + sx)] === 1) {
        reach[i] = 1;
        stack.push(i);
      }
    };
    for (let x = 0; x < sw; x++) {
      seed(x, 0);
      seed(x, sh - 1);
    }
    for (let y = 0; y < sh; y++) {
      seed(0, y);
      seed(sw - 1, y);
    }
    while (stack.length) {
      const c = stack.pop()!;
      const x = c % sw;
      const y = (c - x) / sw;
      const go = (i: number) => {
        if (closed[i] === 0 && reach[i] === 0) {
          reach[i] = 1;
          stack.push(i);
        }
      };
      if (x > 0) go(c - 1);
      if (x < sw - 1) go(c + 1);
      if (y > 0) go(c - sw);
      if (y < sh - 1) go(c + sw);
    }
    if (reach[ti]) continue; // still leaks at this radius — try a bigger close

    // Sealed: collect the enclosed paper region containing the tap.
    const members: number[] = [];
    mark.fill(0);
    stack.length = 0;
    stack.push(ti);
    mark[ti] = 1;
    while (stack.length) {
      const c = stack.pop()!;
      members.push(c);
      const x = c % sw;
      const y = (c - x) / sw;
      const go = (i: number) => {
        if (closed[i] === 0 && reach[i] === 0 && mark[i] === 0) {
          mark[i] = 1;
          stack.push(i);
        }
      };
      if (x > 0) go(c - 1);
      if (x < sw - 1) go(c + 1);
      if (y > 0) go(c - sw);
      if (y < sh - 1) go(c + sw);
    }
    mark.fill(0);
    const strokes = gapStrokes(sub, closed, members, mark, sw, sh, r);
    if (!strokes.length) return null;
    // A stroke anchored at the window edge means the "mouth" is an artifact
    // of the window, not real geometry — don't trust it.
    for (const s of strokes) {
      for (const q of s.points) {
        if (q.x <= 2 || q.y <= 2 || q.x >= sw - 3 || q.y >= sh - 3) return null;
      }
    }
    return strokes.map((s) => ({ size: s.size, points: s.points.map((q) => ({ x: q.x + x0, y: q.y + y0 })) }));
  }
  return null;
}

// Tap-to-fill, the way a human plugs a gap (tuned on trace 2026-07-08: the
// brother's fixes are ONE thin stroke, lip-to-lip across the actual leak;
// localSealStrokes was laying a fat stroke over EVERY mouth the close
// bridged — 16-199 at once — which is what made him abandon the feature).
// Same escalating-close SEARCH as localSealStrokes, but the synthesis:
//   1. prunes mouths to the load-bearing set — drop a mouth's bridge and
//      re-flood; if the region stays sealed without it, it wasn't a leak
//      (on every real site measured, exactly ONE mouth survives);
//   2. plugs each kept mouth with the SHORTEST ink-to-ink segment across it
//      at `brush` width; when one segment can't dam a wide mouth, a thin
//      polyline along the bridge blob's medial axis — the missing outline
//      segment a human would draw;
//   3. verifies the plugs seal together; falls back to localSealStrokes'
//      output only if they don't.
// Callers apply the result as Edits.seals (invisible flood dams), so the
// widths here are functional, not cosmetic.
export function minimalPlugStrokes(
  ink: Uint8Array,
  bg: Uint8Array, // true background of the FULL image (computeBackground)
  w: number,
  h: number,
  px: number,
  py: number,
  brush = 6,
): Stroke[] | null {
  px |= 0;
  py |= 0;
  if (px < 0 || py < 0 || px >= w || py >= h) return null;
  const scale = Math.max(1, Math.round(Math.min(w, h) / 800));
  const W = 90 * scale; // half-window
  const x0 = Math.max(0, px - W);
  const y0 = Math.max(0, py - W);
  const x1 = Math.min(w - 1, px + W);
  const y1 = Math.min(h - 1, py + W);
  const sw = x1 - x0 + 1;
  const sh = y1 - y0 + 1;
  const sub = new Uint8Array(sw * sh);
  for (let y = 0; y < sh; y++) {
    const row = (y0 + y) * w + x0;
    sub.set(ink.subarray(row, row + sw), y * sw);
  }
  const ti = (py - y0) * sw + (px - x0);

  // Window-border seeds that are TRUE background in the full image (so a
  // border crossing the figure's interior doesn't leak in).
  const borderSeeds: number[] = [];
  for (let x = 0; x < sw; x++) {
    if (bg[y0 * w + (x0 + x)] === 1) borderSeeds.push(x);
    if (bg[(y0 + sh - 1) * w + (x0 + x)] === 1) borderSeeds.push((sh - 1) * sw + x);
  }
  for (let y = 0; y < sh; y++) {
    if (bg[(y0 + y) * w + x0] === 1) borderSeeds.push(y * sw);
    if (bg[(y0 + y) * w + (x0 + sw - 1)] === 1) borderSeeds.push(y * sw + sw - 1);
  }

  // Flood paper (blocked=0) from the border seeds; true iff `target` reached.
  const scratch = new Uint8Array(sw * sh);
  const leaks = (blocked: Uint8Array, target: number): boolean => {
    scratch.fill(0);
    const stack: number[] = [];
    for (const s of borderSeeds) {
      if (blocked[s] === 0 && !scratch[s]) {
        scratch[s] = 1;
        stack.push(s);
      }
    }
    while (stack.length) {
      const c = stack.pop()!;
      if (c === target) return true;
      const x = c % sw;
      if (x > 0 && blocked[c - 1] === 0 && !scratch[c - 1]) { scratch[c - 1] = 1; stack.push(c - 1); }
      if (x < sw - 1 && blocked[c + 1] === 0 && !scratch[c + 1]) { scratch[c + 1] = 1; stack.push(c + 1); }
      if (c >= sw && blocked[c - sw] === 0 && !scratch[c - sw]) { scratch[c - sw] = 1; stack.push(c - sw); }
      if (c < sw * (sh - 1) && blocked[c + sw] === 0 && !scratch[c + sw]) { scratch[c + sw] = 1; stack.push(c + sw); }
    }
    return scratch[target] === 1;
  };

  for (const r of [1, 2, 3, 4, 6, 8, 12, 16].map((v) => v * scale)) {
    const closed = close(sub, sw, sh, r);
    if (closed[ti]) return null; // the close swallowed the tap point itself
    if (leaks(closed, ti)) continue; // still open at this radius — go bigger

    // Region members at this radius: paper not reachable from the border
    // (scratch still holds the bg-reach of `closed` from the leaks() call).
    const members: number[] = [];
    const mark = new Uint8Array(sw * sh);
    {
      const stack = [ti];
      mark[ti] = 1;
      while (stack.length) {
        const c = stack.pop()!;
        members.push(c);
        const x = c % sw;
        const go = (i: number) => {
          if (closed[i] === 0 && !scratch[i] && !mark[i]) {
            mark[i] = 1;
            stack.push(i);
          }
        };
        if (x > 0) go(c - 1);
        if (x < sw - 1) go(c + 1);
        if (c >= sw) go(c - sw);
        if (c < sw * (sh - 1)) go(c + sw);
      }
    }

    // Bridge px (close-added ink 8-adjacent to the region), clustered = mouths.
    const bmark = new Uint8Array(sw * sh);
    const bridge: number[] = [];
    for (const c of members) {
      const x = c % sw;
      const y = (c - x) / sw;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= sh) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= sw) continue;
          const n = ny * sw + nx;
          if (bmark[n] === 0 && closed[n] === 1 && sub[n] === 0) {
            bmark[n] = 3;
            bridge.push(n);
          }
        }
      }
    }
    const clusters: number[][] = [];
    for (const b0 of bridge) {
      if (bmark[b0] !== 3) continue;
      const cl: number[] = [];
      const stack = [b0];
      bmark[b0] = 5;
      while (stack.length) {
        const c = stack.pop()!;
        cl.push(c);
        const x = c % sw;
        const y = (c - x) / sw;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= sh) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= sw) continue;
            const n = ny * sw + nx;
            if (bmark[n] === 3) {
              bmark[n] = 5;
              stack.push(n);
            }
          }
        }
      }
      clusters.push(cl);
    }
    if (!clusters.length) return null;
    // A mouth at the window edge is a window artifact, not real geometry.
    for (const cl of clusters) {
      for (const c of cl) {
        const x = c % sw;
        const y = (c - x) / sw;
        if (x <= 2 || y <= 2 || x >= sw - 3 || y >= sh - 3) return null;
      }
    }

    // Prune to the load-bearing set (drop the fattest bridges first — they
    // are the wide-concavity artifacts of the big close radius).
    const test = new Uint8Array(sw * sh);
    const buildTest = (keep: boolean[], skip = -1) => {
      test.set(sub);
      clusters.forEach((cl, i) => {
        if (keep[i] && i !== skip) for (const c of cl) test[c] = 1;
      });
    };
    const keep = clusters.map(() => true);
    const order = clusters.map((_, i) => i).sort((a, b) => clusters[b].length - clusters[a].length);
    for (const i of order) {
      keep[i] = false;
      buildTest(keep);
      if (leaks(test, ti)) keep[i] = true; // it was holding back the flood
    }

    // Ink components of the window (8-connected), to tell the gap's two lips
    // apart when picking plug endpoints.
    const comp = new Int32Array(sw * sh);
    let nc = 0;
    {
      const stack: number[] = [];
      for (let i = 0; i < sub.length; i++) {
        if (sub[i] !== 1 || comp[i]) continue;
        const id = ++nc;
        comp[i] = id;
        stack.length = 0;
        stack.push(i);
        while (stack.length) {
          const c = stack.pop()!;
          const x = c % sw;
          const y = (c - x) / sw;
          for (let dy = -1; dy <= 1; dy++) {
            const ny = y + dy;
            if (ny < 0 || ny >= sh) continue;
            for (let dx = -1; dx <= 1; dx++) {
              const nx = x + dx;
              if (nx < 0 || nx >= sw) continue;
              const n = ny * sw + nx;
              if (sub[n] === 1 && !comp[n]) {
                comp[n] = id;
                stack.push(n);
              }
            }
          }
        }
      }
    }

    const mouthSealed = (i: number, plug: Stroke): boolean => {
      buildTest(keep, i); // sub + the OTHER kept mouths' bridge material
      const ras = rasterizeStrokes(sw, sh, [
        { size: plug.size, points: plug.points.map((q) => ({ x: q.x - x0, y: q.y - y0 })) },
      ]);
      for (let j = 0; j < test.length; j++) if (ras[j]) test[j] = 1;
      return !leaks(test, ti) && !test[ti];
    };

    // Thin polyline along the bridge blob's medial axis: bin the blob's px by
    // projection on its principal axis, run through the bin means, extend to
    // the farthest-apart flanking-ink anchors so it lands ON the lips.
    const medialPolyline = (cl: number[], aFar: number, bFar: number, width: number): Stroke => {
      let mx = 0;
      let my = 0;
      for (const c of cl) {
        mx += c % sw;
        my += (c / sw) | 0;
      }
      mx /= cl.length;
      my /= cl.length;
      let sxx = 0;
      let sxy = 0;
      let syy = 0;
      for (const c of cl) {
        const dx = (c % sw) - mx;
        const dy = ((c / sw) | 0) - my;
        sxx += dx * dx;
        sxy += dx * dy;
        syy += dy * dy;
      }
      const half = (sxx + syy) / 2;
      const d = Math.sqrt(Math.max(0, ((sxx - syy) / 2) ** 2 + sxy * sxy));
      let ex = sxy;
      let ey = half + d - sxx;
      if (Math.abs(ex) + Math.abs(ey) < 1e-6) {
        ex = 1;
        ey = 0;
      }
      const el = Math.hypot(ex, ey);
      ex /= el;
      ey /= el;
      const BINS = 9;
      let pmin = Infinity;
      let pmax = -Infinity;
      for (const c of cl) {
        const p = ((c % sw) - mx) * ex + (((c / sw) | 0) - my) * ey;
        if (p < pmin) pmin = p;
        if (p > pmax) pmax = p;
      }
      const spanP = Math.max(1e-6, pmax - pmin);
      const acc = Array.from({ length: BINS }, () => ({ x: 0, y: 0, n: 0 }));
      for (const c of cl) {
        const cx = c % sw;
        const cy = (c / sw) | 0;
        const p = ((cx - mx) * ex + (cy - my) * ey - pmin) / spanP;
        const b = Math.min(BINS - 1, Math.max(0, Math.floor(p * BINS)));
        acc[b].x += cx;
        acc[b].y += cy;
        acc[b].n++;
      }
      const mids = acc.filter((a) => a.n > 0).map((a) => ({ x: a.x / a.n, y: a.y / a.n }));
      const aP = ((aFar % sw) - mx) * ex + (((aFar / sw) | 0) - my) * ey;
      const bP = ((bFar % sw) - mx) * ex + (((bFar / sw) | 0) - my) * ey;
      const ends = aP <= bP ? [aFar, bFar] : [bFar, aFar];
      const pts = [
        { x: ends[0] % sw, y: (ends[0] / sw) | 0 },
        ...mids,
        { x: ends[1] % sw, y: (ends[1] / sw) | 0 },
      ];
      return { size: width, points: pts.map((q) => ({ x: q.x + x0, y: q.y + y0 })) };
    };

    const segDist2 = (qx: number, qy: number, ax: number, ay: number, bx: number, by: number) => {
      const vx = bx - ax;
      const vy = by - ay;
      const L2 = vx * vx + vy * vy || 1;
      let t = ((qx - ax) * vx + (qy - ay) * vy) / L2;
      t = Math.max(0, Math.min(1, t));
      const dx = qx - (ax + vx * t);
      const dy = qy - (ay + vy * t);
      return dx * dx + dy * dy;
    };

    const plugs: Stroke[] = [];
    for (let i = 0; i < clusters.length; i++) {
      if (!keep[i]) continue;
      const cl = clusters[i];
      let ccx = 0;
      let ccy = 0;
      for (const c of cl) {
        ccx += c % sw;
        ccy += (c / sw) | 0;
      }
      ccx /= cl.length;
      ccy /= cl.length;
      // Anchors: original ink flanking the mouth (Chebyshev ≤ 2).
      const anchors: number[] = [];
      const seen = new Uint8Array(sw * sh);
      for (const c of cl) {
        const x = c % sw;
        const y = (c - x) / sw;
        for (let dy = -2; dy <= 2; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= sh) continue;
          for (let dx = -2; dx <= 2; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= sw) continue;
            const n = ny * sw + nx;
            if (sub[n] === 1 && !seen[n]) {
              seen[n] = 1;
              anchors.push(n);
            }
          }
        }
      }
      if (anchors.length < 2) {
        plugs.length = 0;
        break;
      }
      // Shortest crossing pair + farthest-apart pair, in one strided sweep.
      const step = anchors.length > 400 ? Math.ceil(anchors.length / 400) : 1;
      let best: [number, number] | null = null;
      let bestD = Infinity;
      let farA = anchors[0];
      let farB = anchors[0];
      let farD = -1;
      for (let p = 0; p < anchors.length; p += step) {
        const pxx = anchors[p] % sw;
        const pyy = (anchors[p] / sw) | 0;
        for (let q = p + step; q < anchors.length; q += step) {
          const qxx = anchors[q] % sw;
          const qyy = (anchors[q] / sw) | 0;
          const dd = (pxx - qxx) ** 2 + (pyy - qyy) ** 2;
          if (dd > farD) {
            farD = dd;
            farA = anchors[p];
            farB = anchors[q];
          }
          if (dd >= bestD) continue;
          // Must actually cross the mouth: the segment passes near its
          // centroid, and the ends sit on opposite lips (different ink
          // components, or — when the outline loops around — separated by
          // paper along the straight line).
          if (comp[anchors[p]] === comp[anchors[q]] && dd < 9) continue;
          if (segDist2(ccx, ccy, pxx, pyy, qxx, qyy) > Math.max(9, r * r)) continue;
          if (comp[anchors[p]] === comp[anchors[q]]) {
            let paper = 0;
            const steps = Math.ceil(Math.sqrt(dd));
            for (let s = 1; s < steps; s++) {
              const t = s / steps;
              const ix = Math.round(pxx + (qxx - pxx) * t);
              const iy = Math.round(pyy + (qyy - pyy) * t);
              if (sub[iy * sw + ix] === 0) paper++;
            }
            if (paper < 2) continue;
          }
          bestD = dd;
          best = [anchors[p], anchors[q]];
        }
      }
      const candidates: Stroke[] = [];
      if (best) {
        candidates.push({
          size: brush,
          points: [
            { x: (best[0] % sw) + x0, y: ((best[0] / sw) | 0) + y0 },
            { x: (best[1] % sw) + x0, y: ((best[1] / sw) | 0) + y0 },
          ],
        });
      }
      candidates.push(medialPolyline(cl, farA, farB, brush));
      candidates.push(medialPolyline(cl, farA, farB, Math.max(3, 2 * r + 2)));
      let placed = false;
      for (const cand of candidates) {
        if (mouthSealed(i, cand)) {
          plugs.push(cand);
          placed = true;
          break;
        }
      }
      if (!placed) {
        plugs.length = 0;
        break;
      }
    }
    if (plugs.length) {
      // Final check with ALL plugs together at their own widths (the
      // per-mouth checks leaned on the other mouths' close-bridge material).
      for (const mul of [1, 2]) {
        const local = plugs.map((s) => ({
          size: s.size * mul,
          points: s.points.map((q) => ({ x: q.x - x0, y: q.y - y0 })),
        }));
        const ras = rasterizeStrokes(sw, sh, local);
        test.set(sub);
        for (let i = 0; i < test.length; i++) if (ras[i]) test[i] = 1;
        if (!leaks(test, ti) && !test[ti]) {
          return plugs.map((s) => ({ ...s, size: s.size * mul }));
        }
      }
    }
    break; // synthesis failed at the sealing radius — fall back
  }
  return localSealStrokes(ink, bg, w, h, px, py);
}

// "Unfilled region" candidates: large drawn areas (the label sign, a limb, a
// knee sliver) that failed to fill only because their sketchy outline has
// hairline micro-gaps. Tuned against two recorded real sessions (2026-07-04):
// true fixes (sign, arm, knee) seal at radius 1–2 units with area/rSeal² of
// 271+, while deliberate negative space (between-legs wedges, akimbo
// concavities) stays under ~190. Threshold 250 splits the observed sets.
// Known limits (measured, not fixable by closing): unfilled HANDS — wrist
// openings wider than these radii, or regions cut open at the image border.
export function sealCandidates(ink: Uint8Array, w: number, h: number): GapRegion[] {
  const scale = Math.max(1, Math.round(Math.min(w, h) / 800));
  const radii = [1, 2, 3, 4].map((r) => r * scale);
  const regions = gapCandidates(ink, w, h, Math.round(w * h * 0.0008), Math.round(w * h * 0.15), radii);
  return regions.filter((g) => g.area / (g.rSeal * g.rSeal) >= 250);
}

// Half-res sealCandidates, mirroring analyzeAll's detection-scale discipline:
// the multi-radius close-and-diff sweep (~25 full-res passes) runs on a 2x2
// max-pooled ink instead (~4x faster) — this is the always-on suggestion pass
// when autoSuggest is off, re-run after every edit. The sweep is seeded with
// the NATIVE background pooled down (so hairline gaps the pooling itself fused
// still register at the first radius), the area/rSeal² >= 250 discipline is
// scale-invariant under the pool (both shrink 4x), and hairline results are
// re-derived at native res via localSealStrokes.
export function sealCandidatesHalfRes(ink: Uint8Array, w: number, h: number, bgN: Uint8Array): GapRegion[] {
  const hw = (w + 1) >> 1;
  const hh = (h + 1) >> 1;
  const inkH = maxPool2(ink, w, h);
  const openH = maxPool2(bgN, w, h);
  const area = w * h;
  const scale = Math.max(1, Math.round(Math.min(w, h) / 800));
  const scaleH = Math.max(1, Math.round(scale / 2));
  const radii = [1, 2, 3, 4].map((r) => r * scaleH);
  const minAreaH = Math.max(1, Math.round((area * 0.0008) / 4));
  const maxAreaH = Math.round((area * 0.15) / 4);
  const regionsH = gapScan(inkH, hw, hh, radii, openH, maxAreaH, (a) => a >= minAreaH && a <= maxAreaH);
  // Clamp a half-res point to a native PAPER pixel in its 2x2 block (the rep
  // point seeds localSealStrokes and anchors the marker).
  const snap = (hx: number, hy: number) => {
    for (let dy = 0; dy < 2; dy++) {
      for (let dx = 0; dx < 2; dx++) {
        const x = hx * 2 + dx;
        const y = hy * 2 + dy;
        if (x < w && y < h && ink[y * w + x] === 0) return { x, y };
      }
    }
    return { x: Math.min(w - 1, hx * 2), y: Math.min(h - 1, hy * 2) };
  };
  const out: GapRegion[] = [];
  for (const g of regionsH) {
    if (g.area / (g.rSeal * g.rSeal) < 250) continue;
    const rep = snap(g.x, g.y);
    let strokes: Stroke[] = g.strokes.map((s) => ({
      size: s.size * 2,
      points: s.points.map((p) => ({ x: Math.min(w - 1, p.x * 2), y: Math.min(h - 1, p.y * 2) })),
    }));
    if (g.rSeal <= 2) {
      // Hairline gap: pooled geometry is too coarse to trust — native re-derive.
      const nat = localSealStrokes(ink, bgN, w, h, rep.x, rep.y);
      if (nat && nat.length) strokes = nat;
    }
    if (!strokes.length) continue;
    out.push({ x: rep.x, y: rep.y, area: g.area * 4, rSeal: g.rSeal * 2, strokes });
  }
  out.sort((a, b) => b.area - a.area);
  return out;
}

// --- Tip-bridging seal detector ----------------------------------------------
// A different strategy from the morphological close ("thicken all lines by r
// until the gap seals"): find the TIPS of drawn strokes — endpoints of the
// ink skeleton — and look for the SMALLEST line between two nearby tips that
// closes a region. This catches what no close radius can: wide-mouthed
// openings (an open wrist, a hand) whose two line-ends sit near each other
// even though the gap between the region and open background is broad.

// Zhang-Suen thinning to a 1px skeleton (on a copy; borders left untouched).
// maxIter caps work: iterations ≈ half the max stroke width, and detection
// runs at half res where strokes are a few px wide.
function thinSkeleton(src: Uint8Array, w: number, h: number, maxIter = 24): Uint8Array {
  const sk = src.slice();
  const toClear: number[] = [];
  for (let iter = 0; iter < maxIter; iter++) {
    let changed = false;
    for (const phase of [0, 1] as const) {
      toClear.length = 0;
      for (let y = 1; y < h - 1; y++) {
        const row = y * w;
        for (let x = 1; x < w - 1; x++) {
          const i = row + x;
          if (!sk[i]) continue;
          const p2 = sk[i - w], p3 = sk[i - w + 1], p4 = sk[i + 1], p5 = sk[i + w + 1];
          const p6 = sk[i + w], p7 = sk[i + w - 1], p8 = sk[i - 1], p9 = sk[i - w - 1];
          const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
          if (B < 2 || B > 6) continue;
          const A =
            (p2 === 0 && p3 === 1 ? 1 : 0) + (p3 === 0 && p4 === 1 ? 1 : 0) +
            (p4 === 0 && p5 === 1 ? 1 : 0) + (p5 === 0 && p6 === 1 ? 1 : 0) +
            (p6 === 0 && p7 === 1 ? 1 : 0) + (p7 === 0 && p8 === 1 ? 1 : 0) +
            (p8 === 0 && p9 === 1 ? 1 : 0) + (p9 === 0 && p2 === 1 ? 1 : 0);
          if (A !== 1) continue;
          if (phase === 0) {
            if (p2 * p4 * p6 !== 0 || p4 * p6 * p8 !== 0) continue;
          } else {
            if (p2 * p4 * p8 !== 0 || p2 * p6 * p8 !== 0) continue;
          }
          toClear.push(i);
        }
      }
      if (toClear.length) {
        changed = true;
        for (const i of toClear) sk[i] = 0;
      }
    }
    if (!changed) break;
  }
  return sk;
}

export function tipSealCandidates(ink: Uint8Array, w: number, h: number, bgN: Uint8Array): GapRegion[] {
  const hw = (w + 1) >> 1;
  const hh = (h + 1) >> 1;
  const inkH = maxPool2(ink, w, h);
  const bgH = maxPool2(bgN, w, h);

  // Stroke tips: skeleton pixels with exactly one 8-neighbor, sitting next to
  // OPEN background (a tip buried in interior hatching isn't a gap mouth).
  const sk = thinSkeleton(inkH, hw, hh);
  const tips: number[] = [];
  const TIP_CAP = 400; // a speckle-storm of tips means noise, not gap mouths
  outer: for (let y = 1; y < hh - 1 && tips.length < TIP_CAP; y++) {
    const row = y * hw;
    for (let x = 1; x < hw - 1; x++) {
      const i = row + x;
      if (!sk[i]) continue;
      const nb =
        sk[i - hw - 1] + sk[i - hw] + sk[i - hw + 1] + sk[i - 1] + sk[i + 1] + sk[i + hw - 1] + sk[i + hw] + sk[i + hw + 1];
      if (nb !== 1) continue;
      // The endpoint is the stroke CENTER, so open background sits up to half
      // a stroke-width away — search a stroke-width-scale neighborhood.
      let nearBg = false;
      for (let dy = -5; dy <= 5 && !nearBg; dy++) {
        for (let dx = -5; dx <= 5; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= hw || ny >= hh) continue;
          if (bgH[ny * hw + nx]) {
            nearBg = true;
            break;
          }
        }
      }
      if (!nearBg) continue;
      tips.push(i);
      if (tips.length >= TIP_CAP) break outer;
    }
  }
  if (tips.length < 2) return [];

  // Candidate pairs, SMALLEST line first; greedy — an accepted bridge joins
  // the working ink so later pairs are judged against it, and each tip closes
  // at most one gap.
  const maxLen = Math.max(32, Math.round(Math.min(hw, hh) * 0.16));
  const maxLen2 = maxLen * maxLen;
  type Pair = { a: number; b: number; d2: number };
  const pairs: Pair[] = [];
  for (let i = 0; i < tips.length; i++) {
    const ax = tips[i] % hw;
    const ay = (tips[i] - ax) / hw;
    for (let j = i + 1; j < tips.length; j++) {
      const bx = tips[j] % hw;
      const by = (tips[j] - bx) / hw;
      const d2 = (ax - bx) * (ax - bx) + (ay - by) * (ay - by);
      if (d2 >= 9 && d2 <= maxLen2) pairs.push({ a: i, b: j, d2 });
    }
  }
  pairs.sort((p, q) => p.d2 - q.d2);
  const EVAL_CAP = 120;

  const work = inkH.slice();
  const used = new Uint8Array(tips.length);
  const minAreaH = Math.max(24, Math.round((w * h * 0.0008) / 4));
  const maxAreaH = Math.round((w * h * 0.2) / 4);
  const res: GapRegion[] = [];

  // Does bridging (a -> b) newly enclose a region? Windowed before/after
  // background flood, seeded (like localSealStrokes) only from window-border
  // pixels that are TRUE background, so a window crossing the figure's
  // interior doesn't leak. Returns the enclosed area + a representative point.
  const evalBridge = (ai: number, bi: number): { area: number; x: number; y: number } | null => {
    const ax = ai % hw, ay = (ai - ax) / hw;
    const bx = bi % hw, by = (bi - bx) / hw;
    // A leak path must pass near the segment's midpoint — cheap pre-filter.
    const mx = (ax + bx) >> 1;
    const my = (ay + by) >> 1;
    let openMid = false;
    for (let dy = -2; dy <= 2 && !openMid; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const nx = mx + dx;
        const ny = my + dy;
        if (nx < 0 || ny < 0 || nx >= hw || ny >= hh) continue;
        if (bgH[ny * hw + nx]) {
          openMid = true;
          break;
        }
      }
    }
    if (!openMid) return null;
    // The window must CONTAIN the whole would-be region: its border seeds the
    // "after" flood from pre-bridge background, so a region spilling past the
    // window edge reads as still-open and gets rejected.
    const len = Math.ceil(Math.sqrt((ax - bx) ** 2 + (ay - by) ** 2));
    const M = Math.min(200, Math.max(80, 4 * len));
    const x0 = Math.max(0, Math.min(ax, bx) - M);
    const y0 = Math.max(0, Math.min(ay, by) - M);
    const x1 = Math.min(hw - 1, Math.max(ax, bx) + M);
    const y1 = Math.min(hh - 1, Math.max(ay, by) + M);
    const sw = x1 - x0 + 1;
    const sh = y1 - y0 + 1;
    const sub = new Uint8Array(sw * sh);
    for (let y = 0; y < sh; y++) {
      const srcRow = (y0 + y) * hw + x0;
      sub.set(work.subarray(srcRow, srcRow + sw), y * sw);
    }
    const flood = (mask: Uint8Array): Uint8Array => {
      const reach = new Uint8Array(sw * sh);
      const stack: number[] = [];
      const seed = (sx: number, sy: number) => {
        const i = sy * sw + sx;
        if (mask[i] === 0 && reach[i] === 0 && bgH[(y0 + sy) * hw + (x0 + sx)] === 1) {
          reach[i] = 1;
          stack.push(i);
        }
      };
      for (let x = 0; x < sw; x++) {
        seed(x, 0);
        seed(x, sh - 1);
      }
      for (let y = 0; y < sh; y++) {
        seed(0, y);
        seed(sw - 1, y);
      }
      while (stack.length) {
        const c = stack.pop()!;
        const x = c % sw;
        const y = (c - x) / sw;
        const go = (i: number) => {
          if (mask[i] === 0 && reach[i] === 0) {
            reach[i] = 1;
            stack.push(i);
          }
        };
        if (x > 0) go(c - 1);
        if (x < sw - 1) go(c + 1);
        if (y > 0) go(c - sw);
        if (y < sh - 1) go(c + sw);
      }
      return reach;
    };
    const before = flood(sub);
    const bridged = sub.slice();
    rasterizeStrokes(sw, sh, [{ points: [{ x: ax - x0, y: ay - y0 }, { x: bx - x0, y: by - y0 }], size: 3 }], bridged);
    const after = flood(bridged);
    let area = 0;
    let sx = 0;
    let sy = 0;
    for (let i = 0; i < before.length; i++) {
      if (before[i] === 1 && after[i] === 0 && bridged[i] === 0) {
        area++;
        sx += i % sw;
        sy += (i - (i % sw)) / sw;
      }
    }
    if (area < minAreaH || area > maxAreaH) return null;
    // Regions hugging the window edge are window artifacts, not geometry.
    const cx = x0 + sx / area;
    const cy = y0 + sy / area;
    if (cx <= x0 + 2 || cy <= y0 + 2 || cx >= x1 - 2 || cy >= y1 - 2) return null;
    return { area, x: Math.round(cx), y: Math.round(cy) };
  };

  let evals = 0;
  for (const p of pairs) {
    if (evals >= EVAL_CAP) break;
    if (used[p.a] || used[p.b]) continue;
    evals++;
    const hit = evalBridge(tips[p.a], tips[p.b]);
    if (!hit) continue;
    used[p.a] = 1;
    used[p.b] = 1;
    const ax = tips[p.a] % hw, ay = (tips[p.a] - ax) / hw;
    const bx = tips[p.b] % hw, by = (tips[p.b] - bx) / hw;
    rasterizeStrokes(hw, hh, [{ points: [{ x: ax, y: ay }, { x: bx, y: by }], size: 3 }], work);
    const len = Math.sqrt(p.d2) * 2; // native px
    res.push({
      tip: true,
      x: Math.min(w - 1, hit.x * 2),
      y: Math.min(h - 1, hit.y * 2),
      area: hit.area * 4,
      rSeal: Math.max(1, Math.round(len / 2)),
      strokes: [
        {
          size: Math.max(4, Math.round(Math.min(w, h) / 800) * 4),
          points: [
            { x: Math.min(w - 1, ax * 2), y: Math.min(h - 1, ay * 2) },
            { x: Math.min(w - 1, bx * 2), y: Math.min(h - 1, by * 2) },
          ],
        },
      ],
    });
  }
  res.sort((a, b) => b.area - a.area);
  return res;
}

// 2x2 max-pool of a binary mask: half-res ink stays connected (lines never
// break), paper gaps ≥3px survive. Detection-scale work runs on this.
function maxPool2(m: Uint8Array, w: number, h: number): Uint8Array {
  const hw = (w + 1) >> 1;
  const hh = (h + 1) >> 1;
  const out = new Uint8Array(hw * hh);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    const orow = (y >> 1) * hw;
    for (let x = 0; x < w; x++) {
      if (m[row + x]) out[orow + (x >> 1)] = 1;
    }
  }
  return out;
}

export interface AnalyzeAllResult {
  pockets: { x: number; y: number; area: number }[];
  bare: { x: number; y: number; area: number; x0: number; y0: number; x1: number; y1: number }[];
  gaps: GapRegion[];
  strays: { x: number; y: number; area: number; x0: number; y0: number; x1: number; y1: number }[];
  timings: Record<string, number>; // ms per stage, for perf reporting
}

// One-stop detector pass for the worker's 'analyze' request. The four
// detectors are region-scale, so they run on a 2x2 max-pooled copy of the
// masks (~4x faster) with every parameter halved/quartered, and results are
// scaled back to native coordinates (points x2, areas x4, radii and stroke
// sizes x2). computeMasks stays exact at full res — only detection moves.
//
// Gap detection gains two things over the plain gapCandidates call this
// replaces:
//  - its initial "open" set is the NATIVE background pooled down, so hairline
//    gaps that the pooling itself fused register at the first radius (their
//    strokes are then re-derived at native res via localSealStrokes);
//  - wider/messier openings (unfilled arms, sketchy label boxes — the fixes
//    humans actually make) are admitted at larger close radii and above the
//    normal area cap, but ONLY when the newly-enclosed region is drawn-but-
//    unfilled territory: regions flanked by existing fill (between-legs
//    wedges, akimbo triangles — deliberate negative space) are rejected by a
//    near-fill overlap guard. Multi-mouth regions are split into one
//    GapRegion per mouth so each marker sits on its opening and stays a
//    one-click fix.
export function analyzeAll(masks: Masks, w: number, h: number, bg?: Uint8Array): AnalyzeAllResult {
  const now = typeof performance !== 'undefined' ? () => performance.now() : () => Date.now();
  const timings: Record<string, number> = {};
  const { ink, fill } = masks;
  const area = w * h;
  const hw = (w + 1) >> 1;
  const hh = (h + 1) >> 1;

  let t0 = now();
  // Native background (also feeds stroke refinement) — reused from the caller
  // (the worker's staged pipeline already has it) when provided.
  const bgN = bg ?? computeBackground(ink, w, h);
  const inkH = maxPool2(ink, w, h);
  const fillH = maxPool2(fill, w, h);
  const openH = maxPool2(bgN, w, h);
  const mH: Masks = { ink: inkH, fill: fillH };
  timings.down = now() - t0;

  // Clamp a half-res representative point to a native pixel satisfying pred
  // within its 2x2 block (falls back to the block origin).
  const snap = (hx: number, hy: number, pred: ((i: number) => boolean) | null) => {
    const bx = Math.min(w - 1, hx * 2);
    const by = Math.min(h - 1, hy * 2);
    if (pred) {
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const x = hx * 2 + dx;
          const y = hy * 2 + dy;
          if (x < w && y < h && pred(y * w + x)) return { x, y };
        }
      }
    }
    return { x: bx, y: by };
  };
  const upBox = (b: { x0: number; y0: number; x1: number; y1: number }) => ({
    x0: b.x0 * 2,
    y0: b.y0 * 2,
    x1: Math.min(w - 1, b.x1 * 2 + 1),
    y1: Math.min(h - 1, b.y1 * 2 + 1),
  });

  // --- pockets (same magic numbers as the native call, scaled) ---
  t0 = now();
  const bridge = Math.max(16, Math.round(Math.min(w, h) * 0.08));
  const pockets = enclosedPockets(
    mH,
    hw,
    hh,
    Math.max(30, Math.round((area * 0.0003) / 4)),
    Math.round((area * 0.1) / 4),
    Math.max(1, Math.round(bridge / 2)),
  ).map((p) => {
    const q = snap(p.x, p.y, (i) => fill[i] === 1 && ink[i] === 0);
    return { x: q.x, y: q.y, area: p.area * 4 };
  });
  timings.pockets = now() - t0;

  // --- bare linework (keep the near-fill mask: it also guards wide gaps) ---
  t0 = now();
  const kH = Math.max(4, Math.round(Math.max(8, Math.round(Math.min(w, h) * 0.015)) / 2));
  const nearInkH = morph(inkH, hw, hh, kH, 1);
  const nearFillH = morph(fillH, hw, hh, kH, 1);
  const bareH = new Uint8Array(hw * hh);
  for (let i = 0; i < bareH.length; i++) {
    bareH[i] = nearInkH[i] === 1 && nearFillH[i] === 0 && inkH[i] === 0 ? 1 : 0;
  }
  const bare = bareComponents(bareH, hw, hh, Math.max(100, Math.round((area * 0.001) / 4))).map((b) => ({
    ...upBox(b),
    x: Math.min(w - 1, b.x * 2),
    y: Math.min(h - 1, b.y * 2),
    area: b.area * 4,
  }));
  timings.bare = now() - t0;

  // --- strays: NATIVE res. It's the cheapest detector (~26ms/image), and the
  // 2x2 pool merges small detached blobs (e.g. spare face studies) into the
  // figure — measured stray recall drop 0.89→0.67 on the expert-session eval.
  t0 = now();
  const strays = floatingInkComponents(masks, w, h, Math.max(50, Math.round(area * 0.00012)), Math.round(area * 0.05));
  timings.strays = now() - t0;

  // --- gaps ---
  t0 = now();
  const gapMinH = Math.max(38, Math.round((area * 0.0004) / 4));
  const gapMaxH = Math.round((area * 0.08) / 4);
  const wideMaxH = Math.round((area * 0.2) / 4);
  const R_PARITY = 8; // half-res radii ≤ this mirror the old native [2..16] sweep
  const radii = [1, 2, 3, 4, 6, 8, 12, 20];
  // Fraction of a region within kH of existing fill. Low = drawn-but-unfilled
  // territory (the fixes humans make); high = negative space flanked by fill
  // (between-legs wedges, akimbo triangles, hatching corridors — leave alone).
  const nearFillFrac = (members: number[]) => {
    let nf = 0;
    for (const c of members) if (nearFillH[c]) nf++;
    return nf / Math.max(1, members.length);
  };
  const gapsH = gapScan(inkH, hw, hh, radii, openH, wideMaxH, (a, r, members) => {
    if (a < gapMinH) return false;
    if (r <= R_PARITY && a <= gapMaxH) return true; // the classic band
    if (a > wideMaxH) return false;
    // Wide mouth and/or huge region: only when it is unfilled territory.
    return nearFillFrac(members) < 0.35;
  });
  const gaps: GapRegion[] = [];
  // Cap markers per region so one many-mouthed region can't crowd every other
  // region out of the suggestion list (which caps totals downstream).
  const MOUTH_CAP = 6;
  for (const g of gapsH) {
    // The sealCandidates discipline, which is scale-invariant under the 2x
    // pool (area and rSeal² both shrink 4x): real fixes have area/rSeal² well
    // above 250, deliberate negative space (between-legs slivers, akimbo
    // wedges) sits below it.
    if (g.area / (g.rSeal * g.rSeal) < 250) continue;
    let strokes: Stroke[] = g.strokes.map((s) => ({
      size: s.size * 2,
      points: s.points.map((p) => ({ x: Math.min(w - 1, p.x * 2), y: Math.min(h - 1, p.y * 2) })),
    }));
    const rep = snap(g.x, g.y, (i) => ink[i] === 0);
    if (g.rSeal <= 2) {
      // Hairline gap: the pooled geometry is too coarse to trust (the pool may
      // even have fused the mouth shut) — re-derive the strokes at native res.
      const nat = localSealStrokes(ink, bgN, w, h, rep.x, rep.y);
      if (nat && nat.length) strokes = nat;
    }
    if (!strokes.length) continue; // nothing applicable — not a one-click fix
    if (strokes.length === 1) {
      gaps.push({ x: rep.x, y: rep.y, area: g.area * 4, rSeal: g.rSeal * 2, strokes });
    } else {
      // One marker per mouth, each carrying just its own closing stroke. When
      // there are more mouths than the cap, keep a spread-out subset
      // (greedy farthest-point over mouth midpoints) so the markers cover the
      // region's whole perimeter instead of one corner of it.
      let picked = strokes;
      if (strokes.length > MOUTH_CAP) {
        const mids = strokes.map((s) => {
          const p0 = s.points[0];
          const p1 = s.points[s.points.length - 1];
          return { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 };
        });
        const chosen = [0];
        const minD = mids.map((m) => (m.x - mids[0].x) ** 2 + (m.y - mids[0].y) ** 2);
        while (chosen.length < MOUTH_CAP) {
          let bi = -1;
          let bd = -1;
          for (let i = 0; i < mids.length; i++) {
            if (minD[i] > bd) { bd = minD[i]; bi = i; }
          }
          if (bi < 0 || bd <= 0) break;
          chosen.push(bi);
          for (let i = 0; i < mids.length; i++) {
            const d = (mids[i].x - mids[bi].x) ** 2 + (mids[i].y - mids[bi].y) ** 2;
            if (d < minD[i]) minD[i] = d;
          }
        }
        picked = chosen.map((i) => strokes[i]);
      }
      for (const s of picked) {
        const p0 = s.points[0];
        const p1 = s.points[s.points.length - 1];
        gaps.push({
          x: Math.round((p0.x + p1.x) / 2),
          y: Math.round((p0.y + p1.y) / 2),
          area: g.area * 4,
          rSeal: g.rSeal * 2,
          strokes: [s],
        });
      }
    }
  }
  gaps.sort((a, b) => b.area - a.area);
  timings.gaps = now() - t0;

  return { pockets, bare, gaps, strays, timings };
}

// Hand-written dates/signatures are tiny DETACHED ink: the counters of their
// digits (0, 6, 2…) get enclosed and fill orange, which reads as a mistake.
// Clear any fill region whose adjacent ink belongs only to tiny components
// that sit ON the background — a date or signature floats on white, while
// hand-lettered label text is embedded in the filled label box (its ink never
// touches background), so letter counters and inter-letter slivers keep their
// fill. The figure and the sign dwarf the cap, so their fills stay either
// way. The Color brush can re-add fill if a tiny loop was wanted orange.
export function suppressTinyLoopFill(ink: Uint8Array, fill: Uint8Array, bg: Uint8Array, w: number, h: number): void {
  const cap = Math.max(500, Math.round(w * h * 0.0004));
  const n = w * h;
  // label ink components (8-connected); record each one's area and whether it
  // touches true background anywhere. Members are kept for the TINY (< cap)
  // background-floating components only — they seed pass 2 below.
  const label = acquireI32(n, true);
  const stack = acquireI32(n); // guarded pushes: total ≤ w*h per flood
  const areas: number[] = [0];
  const touchesBg: boolean[] = [false];
  const tinyMembers: number[][] = [];
  for (let i = 0; i < ink.length; i++) {
    if (ink[i] !== 1 || label[i]) continue;
    const id = areas.length;
    let area = 0;
    let onBg = false;
    let members: number[] | null = [];
    let sp = 0;
    stack[sp++] = i;
    label[i] = id;
    while (sp) {
      const c = stack[--sp];
      area++;
      if (members) {
        if (area <= cap) members.push(c);
        else members = null; // big component: never a pass-2 seed
      }
      const x = c % w;
      const y = (c - x) / w;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const m = ny * w + nx;
          if (ink[m] === 1) {
            if (!label[m]) {
              label[m] = id;
              stack[sp++] = m;
            }
          } else if (bg[m] === 1) {
            onBg = true;
          }
        }
      }
    }
    areas.push(area);
    touchesBg.push(onBg);
    if (members && area < cap && onBg) tinyMembers.push(members);
  }
  if (!tinyMembers.length) {
    // No tiny background-floating ink at all → nothing can be cleared (a
    // clearable region's adjacent ink is exclusively such components).
    releaseI32(label);
    releaseI32(stack);
    return;
  }
  // fill regions (4-connected over filled paper): clear those whose bordering
  // ink is exclusively tiny, background-floating components. Only regions
  // adjacent to a tiny component can qualify, so flood outward from the tiny
  // components' fill-neighbors instead of scanning every fill region.
  const seen = acquireU8(n);
  const members: number[] = [];
  const floodRegion = (start: number) => {
    members.length = 0;
    let sp = 0;
    stack[sp++] = start;
    seen[start] = 1;
    let maxAdj = 0;
    let embedded = false; // bordered by ink that never touches background
    while (sp) {
      const c = stack[--sp];
      members.push(c);
      const x = c % w;
      const y = (c - x) / w;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const m = ny * w + nx;
          if (ink[m] === 1) {
            const id = label[m];
            const a = areas[id];
            if (a > maxAdj) maxAdj = a;
            if (!touchesBg[id]) embedded = true;
          } else if (fill[m] === 1 && !seen[m] && (dx === 0 || dy === 0)) {
            seen[m] = 1;
            stack[sp++] = m;
          }
        }
      }
    }
    if (maxAdj < cap && !embedded) for (const c of members) fill[c] = 0;
  };
  for (const tm of tinyMembers) {
    for (const c of tm) {
      const x = c % w;
      const y = (c - x) / w;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const m = ny * w + nx;
          if (ink[m] === 0 && fill[m] === 1 && !seen[m]) floodRegion(m);
        }
      }
    }
  }
  releaseI32(label);
  releaseI32(stack);
  releaseU8(seen);
}

// Apply Cut-tool polygons to the source ink, component-aware: a smallish ink
// component MOSTLY (≥60%) inside a polygon is removed WHOLE — a stroke that
// crosses the boundary would otherwise leave an orphan stub outside, which a
// recorded session showed the user chasing with erases and despeckle toggles.
// Big components (the figure) still get the exact geometric cut, so cutting
// close to the figure never nibbles more of it than the polygon covers.
export function applyCutouts(ink: Uint8Array, w: number, h: number, cutouts: Point[][]): void {
  if (!cutouts.length) return;
  const n = w * h;
  const inside = acquireU8(n);
  // Union bbox of all polygons: components entirely outside it can never have
  // inside pixels, so both the seed scan and the final geometric clear are
  // confined to it (the floods themselves still roam wherever a touched
  // component does).
  let bx0 = w, by0 = h, bx1 = -1, by1 = -1;
  for (const poly of cutouts) {
    fillPolygon(w, h, poly, (i) => { inside[i] = 1; });
    for (const p of poly) {
      if (p.x < bx0) bx0 = p.x;
      if (p.x > bx1) bx1 = p.x;
      if (p.y < by0) by0 = p.y;
      if (p.y > by1) by1 = p.y;
    }
  }
  bx0 = Math.max(0, Math.floor(bx0));
  by0 = Math.max(0, Math.floor(by0));
  bx1 = Math.min(w - 1, Math.ceil(bx1));
  by1 = Math.min(h - 1, Math.ceil(by1));
  if (bx1 < bx0 || by1 < by0) {
    releaseU8(inside);
    return;
  }
  const cap = Math.round(w * h * 0.02); // whole-removal only for stray-scale components
  const seen = acquireU8(n);
  const stack = acquireI32(n); // seen-guarded pushes
  const members: number[] = [];
  for (let sy = by0; sy <= by1; sy++) {
    const row = sy * w;
    for (let sx = bx0; sx <= bx1; sx++) {
      const i = row + sx;
      if (!inside[i] || ink[i] !== 1 || seen[i]) continue;
      let sp = 0;
      members.length = 0;
      stack[sp++] = i;
      seen[i] = 1;
      let inCount = 0;
      let area = 0;
      let keepMembers = true;
      while (sp) {
        const c = stack[--sp];
        area++;
        if (inside[c]) inCount++;
        if (keepMembers) {
          if (area <= cap) members.push(c);
          else keepMembers = false;
        }
        const x = c % w;
        const y = (c - x) / w;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= w) continue;
            const m = ny * w + nx;
            if (ink[m] === 1 && !seen[m]) {
              seen[m] = 1;
              stack[sp++] = m;
            }
          }
        }
      }
      if (keepMembers && inCount >= area * 0.6) for (const c of members) ink[c] = 0;
      // else: fall through — the geometric cut below clears just the inside px
    }
  }
  for (let y = by0; y <= by1; y++) {
    const row = y * w;
    for (let x = bx0; x <= bx1; x++) if (inside[row + x]) ink[row + x] = 0;
  }
  releaseU8(inside);
  releaseU8(seen);
  releaseI32(stack);
}

// Staged, cached mask computation. One instance per source; each compute()
// re-runs only the stages whose inputs changed since the last call:
//
//   binarize(threshold)                          — keyed by threshold
//   + cutouts (source-level exclusions)          — keyed by cutouts
//   + strokes OR'd in                            — incremental over an
//                                                  append-only stroke history
//   + close/cleanEdges/despeckle/grafts → ink,bg — keyed by all of the above
//   + flood fill + tiny-loop suppression → fill  — same key (deterministic)
//   + reopens/erases/paints/unpaints (tail)      — applied to copies
//
// The payoff: a Reopen tap or Color-brush stroke re-runs ONLY the cheap tail
// (one local flood / one stroke raster) instead of the ~10 full-image passes
// above it; a Border stroke rasterizes just itself; the worker's tap/analyze
// requests reuse the masks it already computed for display.
//
// Stage order matches the original single-shot pipeline exactly. One
// deliberate reorder: suppressTinyLoopFill runs BEFORE reopens instead of
// after. Equivalent by construction — both only remove fill, a reopen clears
// an entire 4-connected paper region (the same region unit the suppressor
// judges), and neither changes the ink the suppressor keys on, so each
// region's final state is identical either way.
//
// Returned masks are the pipeline's cached buffers: callers must treat them
// as read-only and copy before transferring or mutating.
export class MaskPipeline {
  private gray: Uint8ClampedArray;
  private w: number;
  private h: number;
  private binKey = '';
  private bin: Uint8Array | null = null;
  private cutKey = '';
  private cutInk: Uint8Array | null = null;
  private strokeKeys: string[] = [];
  private strokeMask: Uint8Array | null = null;
  private inkKey = '';
  private ink: Uint8Array | null = null;
  private bg: Uint8Array | null = null;
  private fill: Uint8Array | null = null;
  private finalKey = '';
  private final: Masks | null = null;
  private finalHasErases = false;
  private finalBg: Uint8Array | null = null;
  private sealStrokes: Stroke[] | null = null;

  constructor(src: { gray: Uint8ClampedArray; w: number; h: number }) {
    this.gray = src.gray;
    this.w = src.w;
    this.h = src.h;
  }

  // Worker-side eviction is an explicit lifetime boundary: every response has
  // already copied the returned masks before another source can evict this
  // pipeline. Recycle its retained stages immediately instead of waiting for
  // worker GC between large scans.
  dispose(): void {
    const buffers = new Set<Uint8Array>();
    for (const value of [
      this.bin,
      this.cutInk,
      this.strokeMask,
      this.ink,
      this.bg,
      this.fill,
      this.final?.ink,
      this.final?.fill,
      this.finalBg,
    ]) {
      if (value) buffers.add(value);
    }
    for (const value of buffers) releaseU8(value);
    this.bin = this.cutInk = this.strokeMask = this.ink = this.bg = this.fill = this.finalBg = null;
    this.final = null;
    this.strokeKeys = [];
    this.sealStrokes = null;
    this.binKey = this.cutKey = this.inkKey = this.finalKey = '';
  }

  compute(edits: Edits): Masks {
    const { w, h } = this;
    const kBin = String(edits.threshold);
    const kCut = kBin + ' ' + JSON.stringify(edits.cutouts ?? []);
    const strokeKeys = edits.strokes.map((s) => JSON.stringify(s));
    const kInk = [
      kCut,
      strokeKeys.join(''),
      edits.closeRadius,
      typeof edits.edgeClean === 'number' ? edits.edgeClean : 2,
      edits.despeckle ? 1 : 0,
      JSON.stringify(edits.grafts ?? []),
      JSON.stringify(edits.seals ?? []),
    ].join(' ');

    if (this.inkKey !== kInk) {
      // Recycle the superseded stage buffers (the final masks stay untouched —
      // a caller may still hold them).
      if (this.ink) releaseU8(this.ink);
      if (this.bg) releaseU8(this.bg);
      if (this.fill) releaseU8(this.fill);
      if (this.finalBg) releaseU8(this.finalBg);
      this.ink = this.bg = this.fill = this.finalBg = null;
      if (this.binKey !== kBin) {
        this.bin = binarize(this.gray, edits.threshold);
        this.binKey = kBin;
        this.cutKey = '';
      }
      if (this.cutKey !== kCut) {
        // Cut-tool exclusions act on the SOURCE: remove their ink before
        // strokes and the flood, so the fill recomputes as if the marks were
        // never drawn. Applied before the stroke OR so user strokes survive.
        if (edits.cutouts?.length) {
          const c = this.bin!.slice();
          applyCutouts(c, w, h, edits.cutouts);
          this.cutInk = c;
        } else {
          this.cutInk = this.bin!;
        }
        this.cutKey = kCut;
      }
      if (!strokeKeys.length) {
        this.strokeMask = null;
      } else {
        const prev = this.strokeKeys;
        const appended =
          this.strokeMask !== null &&
          prev.length <= strokeKeys.length &&
          prev.every((k, i) => k === strokeKeys[i]);
        if (appended) {
          if (prev.length < strokeKeys.length) rasterizeStrokes(w, h, edits.strokes.slice(prev.length), this.strokeMask!);
        } else {
          this.strokeMask = rasterizeStrokes(w, h, edits.strokes);
        }
      }
      this.strokeKeys = strokeKeys;

      let ink: Uint8Array = this.cutInk!.slice();
      const sm = this.strokeMask;
      if (sm) for (let i = 0; i < ink.length; i++) if (sm[i]) ink[i] = 1;
      if (edits.closeRadius > 0) {
        const closed = close(ink, w, h, edits.closeRadius);
        releaseU8(ink);
        ink = closed;
      }
      cleanEdges(ink, w, h, typeof edits.edgeClean === 'number' ? edits.edgeClean : 2);
      if (edits.despeckle) despeckleInk(ink, w, h, Math.max(20, Math.round(w * h * 0.00006)));
      // Graft ("Move part"): remove each grafted part's source ink and
      // re-stamp it at the drop point, then seal the new seam so it fills.
      // Applied after edge/despeckle cleanup so the stamped pixels aren't
      // re-trimmed.
      if (edits.grafts?.length) {
        applyGrafts(ink, w, h, edits.grafts);
        const seal = graftSealStrokes(ink, w, h, edits.grafts);
        if (seal.length) rasterizeStrokes(w, h, seal, ink);
      }
      this.ink = ink;
      // Seals: invisible flood dams (tap-to-fill / seal-marker applies). They
      // join the background flood's blocker — so dammed regions read as
      // enclosed and fill — but never the ink mask: they render as fill and
      // the linework is untouched.
      this.sealStrokes = edits.seals?.length ? edits.seals : null;
      if (this.sealStrokes) {
        const blocked = ink.slice();
        rasterizeStrokes(w, h, this.sealStrokes, blocked);
        this.bg = computeBackground(blocked, w, h);
        releaseU8(blocked);
      } else {
        this.bg = computeBackground(ink, w, h);
      }
      const fill = new Uint8Array(w * h);
      const bg = this.bg;
      for (let i = 0; i < fill.length; i++) fill[i] = bg[i] === 0 ? 1 : 0;
      suppressTinyLoopFill(ink, fill, bg, w, h);
      this.fill = fill;
      this.inkKey = kInk;
      this.finalKey = '';
    }

    const kFinal =
      kInk +
      ' ' +
      JSON.stringify([edits.reopens, edits.erases ?? [], edits.paints ?? [], edits.unpaints ?? []]);
    if (this.finalKey !== kFinal || !this.final) {
      const ink = this.ink!.slice();
      const fill = this.fill!.slice();
      applyReopens(ink, fill, edits.reopens, w, h);
      if (edits.erases?.length) {
        for (const poly of edits.erases) {
          fillPolygon(w, h, poly, (i) => {
            ink[i] = 0;
            fill[i] = 0;
          });
        }
      }
      // Color brush: add fill on paper wherever painted (over dates, loops the
      // suppressor cleared, anything the flood can't be talked into).
      if (edits.paints?.length) {
        const m = rasterizeStrokes(w, h, edits.paints);
        for (let i = 0; i < m.length; i++) if (m[i] === 1 && ink[i] === 0) fill[i] = 1;
      }
      // Color eraser: remove fill (never linework). Applied last, so it also
      // trims over-painted brush strokes.
      if (edits.unpaints?.length) {
        const m = rasterizeStrokes(w, h, edits.unpaints);
        for (let i = 0; i < m.length; i++) if (m[i] === 1) fill[i] = 0;
      }
      this.final = { ink, fill };
      this.finalKey = kFinal;
      this.finalHasErases = !!edits.erases?.length;
      this.finalBg = null;
    }
    return this.final;
  }

  // True background of the most recent compute()'s ink — reuses the cached
  // pre-tail background when no erase has touched the ink since the flood.
  background(): Uint8Array {
    if (!this.final || !this.bg) throw new Error('background() before compute()');
    if (!this.finalHasErases) return this.bg;
    if (!this.finalBg) {
      let blocked = this.final.ink;
      if (this.sealStrokes) {
        blocked = blocked.slice();
        rasterizeStrokes(this.w, this.h, this.sealStrokes, blocked);
      }
      this.finalBg = computeBackground(blocked, this.w, this.h);
      if (blocked !== this.final.ink) releaseU8(blocked);
    }
    return this.finalBg;
  }
}

// One-shot form (kept for the eval/experiment harnesses): identical output to
// the staged pipeline, which is the single source of truth for stage order.
export function computeMasks(src: Source, edits: Edits): Masks {
  return new MaskPipeline(src).compute(edits);
}

export function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(hex.trim());
  if (!m) return [242, 107, 33];
  return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
}

// Render final RGBA: black ink over orange fill, transparent elsewhere.
// Written through a Uint32 view (one word per pixel instead of four byte
// stores); pixel values assume little-endian, which is every shipping target.
export function renderToImageData(masks: Masks, w: number, h: number, color: string): ImageData {
  const [r, g, b] = hexToRgb(color);
  const out = new ImageData(w, h);
  const px = new Uint32Array(out.data.buffer);
  const INK = 0xff000000;
  const FILL = (0xff << 24) | (b << 16) | (g << 8) | r;
  const { ink, fill } = masks;
  for (let i = 0; i < ink.length; i++) {
    px[i] = ink[i] === 1 ? INK : fill[i] === 1 ? FILL : 0;
  }
  return out;
}

// The final export rectangle: the freeform crop (if any) intersected with the
// per-edge pixel insets. Returns null when nothing is cropped (full image).
export function effectiveCrop(edits: Edits, w: number, h: number): CropRect | null {
  const e = edits.edgeCrop ?? { top: 0, right: 0, bottom: 0, left: 0 };
  let x0 = 0;
  let y0 = 0;
  let x1 = w;
  let y1 = h;
  if (edits.cropRect) {
    x0 = edits.cropRect.x;
    y0 = edits.cropRect.y;
    x1 = edits.cropRect.x + edits.cropRect.w;
    y1 = edits.cropRect.y + edits.cropRect.h;
  }
  x0 = Math.max(x0, e.left);
  y0 = Math.max(y0, e.top);
  x1 = Math.min(x1, w - e.right);
  y1 = Math.min(y1, h - e.bottom);
  x0 = Math.max(0, Math.min(x0, w - 1));
  y0 = Math.max(0, Math.min(y0, h - 1));
  x1 = Math.max(x0 + 1, Math.min(x1, w));
  y1 = Math.max(y0 + 1, Math.min(y1, h));
  if (x0 <= 0 && y0 <= 0 && x1 >= w && y1 >= h) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

// Crop an ImageData to a rect (image px), clamped to bounds.
export function cropImageData(
  img: ImageData,
  rect: { x: number; y: number; w: number; h: number },
): ImageData {
  const x0 = Math.max(0, Math.min(img.width, Math.round(rect.x)));
  const y0 = Math.max(0, Math.min(img.height, Math.round(rect.y)));
  const x1 = Math.max(0, Math.min(img.width, Math.round(rect.x + rect.w)));
  const y1 = Math.max(0, Math.min(img.height, Math.round(rect.y + rect.h)));
  const w = Math.max(1, x1 - x0);
  const h = Math.max(1, y1 - y0);
  const out = new ImageData(w, h);
  for (let y = 0; y < h; y++) {
    const src = ((y0 + y) * img.width + x0) * 4;
    out.data.set(img.data.subarray(src, src + w * 4), y * w * 4);
  }
  return out;
}

// Build a filmstrip/result preview without ever allocating another
// full-resolution canvas. The source ImageData is already in memory while an
// image is imported or rendered; bilinear sampling creates only the tiny
// destination buffer.
export function downscaleImageData(imageData: ImageData, maxEdge = 192): ImageData {
  const boundedEdge = Math.max(1, Math.floor(maxEdge));
  const scale = Math.min(1, boundedEdge / Math.max(imageData.width, imageData.height));
  if (scale === 1) return imageData;

  const width = Math.max(1, Math.round(imageData.width * scale));
  const height = Math.max(1, Math.round(imageData.height * scale));
  const out = new ImageData(width, height);
  const src = imageData.data;
  const dst = out.data;

  for (let y = 0; y < height; y++) {
    const sourceY = (y + 0.5) * imageData.height / height - 0.5;
    const y0 = Math.max(0, Math.floor(sourceY));
    const y1 = Math.min(imageData.height - 1, y0 + 1);
    const fy = Math.max(0, sourceY - y0);
    for (let x = 0; x < width; x++) {
      const sourceX = (x + 0.5) * imageData.width / width - 0.5;
      const x0 = Math.max(0, Math.floor(sourceX));
      const x1 = Math.min(imageData.width - 1, x0 + 1);
      const fx = Math.max(0, sourceX - x0);
      const a = (y0 * imageData.width + x0) * 4;
      const b = (y0 * imageData.width + x1) * 4;
      const c = (y1 * imageData.width + x0) * 4;
      const d = (y1 * imageData.width + x1) * 4;
      const to = (y * width + x) * 4;
      for (let channel = 0; channel < 4; channel++) {
        const top = src[a + channel] + (src[b + channel] - src[a + channel]) * fx;
        const bottom = src[c + channel] + (src[d + channel] - src[c + channel]) * fx;
        dst[to + channel] = Math.round(top + (bottom - top) * fy);
      }
    }
  }
  return out;
}

export function thumbnailPNG(imageData: ImageData, maxEdge = 192): Promise<Blob> {
  return exportPNG(downscaleImageData(imageData, maxEdge));
}

export function exportPNG(imageData: ImageData): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  canvas.getContext('2d')!.putImageData(imageData, 0, 0);
  return new Promise((resolve, reject) => {
    const release = () => {
      canvas.width = 0;
      canvas.height = 0;
    };
    try {
      canvas.toBlob((blob) => {
        release();
        if (blob) resolve(blob);
        else reject(new Error('toBlob failed'));
      }, 'image/png');
    } catch (err) {
      release();
      reject(err);
    }
  });
}

// Trim transparent margins: crop to the bbox of visible (alpha > 0) pixels
// plus `pad` px of breathing room, clamped to the image (edges that already
// touch content keep whatever is there — no invented border). Object padding
// can preserve different horizontal and vertical margins. A fully transparent
// image comes back unchanged.
export function trimToContent(img: ImageData, pad: number | { x: number; y: number }): ImageData {
  const { width: w, height: h, data } = img;
  const padX = typeof pad === 'number' ? pad : pad.x;
  const padY = typeof pad === 'number' ? pad : pad.y;
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    for (let x = 0; x < w; x++) {
      if (data[row + x * 4 + 3] !== 0) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        y1 = y;
      }
    }
  }
  if (x1 < 0) return img;
  const rx = Math.max(0, x0 - padX);
  const ry = Math.max(0, y0 - padY);
  const rect = { x: rx, y: ry, w: Math.min(w, x1 + 1 + padX) - rx, h: Math.min(h, y1 + 1 + padY) - ry };
  if (rect.x === 0 && rect.y === 0 && rect.w === w && rect.h === h) return img;
  return cropImageData(img, rect);
}

// Stamp a PNG blob with a pHYs chunk so it carries a physical pixel density
// (canvas.toBlob emits none, which readers treat as 72dpi). Inserted right
// after IHDR; unit is pixels-per-meter, so 300dpi -> 11811.
export async function withDpi(blob: Blob, dpi: number): Promise<Blob> {
  const png = new Uint8Array(await blob.arrayBuffer());
  const ppm = Math.round(dpi / 0.0254);
  const chunk = new Uint8Array(21); // 4 len + 4 "pHYs" + 9 data + 4 crc
  const dv = new DataView(chunk.buffer);
  dv.setUint32(0, 9);
  chunk.set([0x70, 0x48, 0x59, 0x73], 4); // "pHYs"
  dv.setUint32(8, ppm);
  dv.setUint32(12, ppm);
  chunk[16] = 1; // unit: meter
  let crc = 0xffffffff;
  for (let i = 4; i < 17; i++) {
    crc ^= chunk[i];
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  dv.setUint32(17, (crc ^ 0xffffffff) >>> 0);
  const at = 33; // 8 signature + 25 IHDR
  return new Blob([png.subarray(0, at), chunk, png.subarray(at)], { type: 'image/png' });
}

// --- Suggestion-support precomputes ------------------------------------------
// These two used to live in suggest.ts and ran on the MAIN thread inside
// buildSuggestions after every edit — each is a full-image flood. They moved
// here so the analyze worker computes them next to the masks it already owns
// and ships the small results across; suggest.ts keeps a fallback call for
// analyses produced elsewhere.

export interface FigureCells {
  cells: Uint8Array;
  gw: number;
  gh: number;
}

// 8px-cell presence grid of the single largest 8-connected ink component (the
// main figure): cheap distance queries without a full distance transform.
export function figureCellGrid(ink: Uint8Array, w: number, h: number): FigureCells {
  const cell = 8;
  const gw = Math.ceil(w / cell);
  const gh = Math.ceil(h / cell);
  const seen = acquireU8(w * h);
  const stack = acquireI32(w * h); // seen-guarded pushes
  let best: number[] = [];
  let cur: number[] = [];
  for (let i = 0; i < ink.length; i++) {
    if (ink[i] !== 1 || seen[i]) continue;
    cur = [];
    let sp = 0;
    stack[sp++] = i;
    seen[i] = 1;
    while (sp) {
      const c = stack[--sp];
      cur.push(c);
      const x = c % w;
      const y = (c - x) / w;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const n = ny * w + nx;
          if (ink[n] === 1 && !seen[n]) {
            seen[n] = 1;
            stack[sp++] = n;
          }
        }
      }
    }
    if (cur.length > best.length) best = cur;
  }
  releaseU8(seen);
  releaseI32(stack);
  const cells = new Uint8Array(gw * gh);
  for (const c of best) {
    const x = c % w;
    cells[Math.floor((c - x) / w / cell) * gw + Math.floor(x / cell)] = 1;
  }
  return { cells, gw, gh };
}

// Connected fill-region id for each pocket (4-connected over the fill mask,
// lazily labelled from the pocket seeds) — pockets in the same region are
// alternatives, not independent problems: one reopen there recomputes them all.
export function pocketRegionIds(
  fill: Uint8Array,
  w: number,
  h: number,
  pockets: { x: number; y: number }[],
): number[] {
  const label = acquireU8(w * h); // region ids 1..N; N <= pockets.length <= 255
  const stack = acquireI32(w * h); // label-guarded pushes
  let next = 0;
  const ids: number[] = [];
  for (const p of pockets) {
    const seed = p.y * w + p.x;
    if (fill[seed] !== 1) {
      ids.push(++next); // shouldn't happen; treat as its own region
      continue;
    }
    if (label[seed]) {
      ids.push(label[seed]);
      continue;
    }
    const id = ++next;
    ids.push(id);
    label[seed] = id;
    let sp = 0;
    stack[sp++] = seed;
    while (sp) {
      const c = stack[--sp];
      const x = c % w;
      for (const n of [c - 1, c + 1, c - w, c + w]) {
        if (n < 0 || n >= label.length) continue;
        if ((n === c - 1 && x === 0) || (n === c + 1 && x === w - 1)) continue;
        if (fill[n] === 1 && !label[n]) {
          label[n] = id;
          stack[sp++] = n;
        }
      }
    }
  }
  releaseU8(label);
  releaseI32(stack);
  return ids;
}
