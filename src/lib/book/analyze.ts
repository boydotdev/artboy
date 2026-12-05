// Analyze one drawing for Book mode: real size, the box around the visible
// drawing (stray specks ignored), a coarse coverage grid of its shape for the
// packer, and a small preview. Runs in a worker (OffscreenCanvas) or on the
// main thread as a fallback.

export interface AnalyzedAsset {
  srcW: number;
  srcH: number;
  trim: { x: number; y: number; w: number; h: number };
  cov: Uint8Array;
  covW: number;
  covH: number;
  /** No transparency: white was treated as empty, but InDesign will show a white box. */
  opaque: boolean;
  /** Nothing visible was found in the image. */
  empty: boolean;
  thumb: Blob;
}

const ANALYSIS_EDGE = 768;
export const COV_EDGE = 128;

type Ctx = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

function makeCanvas(w: number, h: number): { ctx: Ctx; toBlob: (type: string, q?: number) => Promise<Blob> } {
  if (typeof OffscreenCanvas !== 'undefined') {
    const c = new OffscreenCanvas(w, h);
    const ctx = c.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D | null;
    if (ctx) return { ctx, toBlob: (type, quality) => c.convertToBlob({ type, quality }) };
  }
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D is unavailable');
  return {
    ctx,
    toBlob: (type, quality) =>
      new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('Image encode failed'))), type, quality)),
  };
}

/** Pure part: alpha (or ink) mask → kept-component trim box + coverage grid. Exported for tests. */
export function maskToShape(
  mask: Uint8Array,
  w: number,
  h: number,
): { box: { x0: number; y0: number; x1: number; y1: number } | null; keep: Uint8Array } {
  // Label 8-connected components; drop specks (tiny isolated marks).
  const label = new Int32Array(w * h);
  const sizes: number[] = [0];
  let total = 0;
  const stack: number[] = [];
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || label[i]) continue;
    const id = sizes.length;
    let size = 0;
    label[i] = id;
    stack.push(i);
    while (stack.length) {
      const p = stack.pop()!;
      size++;
      const x = p % w;
      const y = (p - x) / w;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const q = yy * w + xx;
          if (mask[q] && !label[q]) {
            label[q] = id;
            stack.push(q);
          }
        }
      }
    }
    sizes.push(size);
    total += size;
  }
  const minSize = Math.max(6, total * 0.0015);
  const keep = new Uint8Array(w * h);
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  for (let i = 0; i < w * h; i++) {
    const id = label[i];
    if (!id || sizes[id] < minSize) continue;
    keep[i] = 1;
    const x = i % w;
    const y = (i - x) / w;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  return { box: x1 < 0 ? null : { x0, y0, x1: x1 + 1, y1: y1 + 1 }, keep };
}

/** Box-average a 0/1 mask region down to at most COV_EDGE cells on its long side. */
export function coverageGrid(keep: Uint8Array, w: number, box: { x0: number; y0: number; x1: number; y1: number }) {
  const bw = box.x1 - box.x0;
  const bh = box.y1 - box.y0;
  const k = Math.min(1, COV_EDGE / Math.max(bw, bh));
  const covW = Math.max(1, Math.round(bw * k));
  const covH = Math.max(1, Math.round(bh * k));
  const sum = new Float32Array(covW * covH);
  const cnt = new Float32Array(covW * covH);
  for (let y = box.y0; y < box.y1; y++) {
    const cy = Math.min(covH - 1, Math.floor(((y - box.y0) * covH) / bh));
    for (let x = box.x0; x < box.x1; x++) {
      const cx = Math.min(covW - 1, Math.floor(((x - box.x0) * covW) / bw));
      const c = cy * covW + cx;
      cnt[c]++;
      if (keep[y * w + x]) sum[c]++;
    }
  }
  const cov = new Uint8Array(covW * covH);
  for (let i = 0; i < cov.length; i++) cov[i] = cnt[i] ? Math.round((255 * sum[i]) / cnt[i]) : 0;
  return { cov, covW, covH };
}

export async function analyzeImage(blob: Blob, thumbEdge: number): Promise<AnalyzedAsset> {
  const bmp = await createImageBitmap(blob);
  try {
    const srcW = bmp.width;
    const srcH = bmp.height;
    const a = Math.min(1, ANALYSIS_EDGE / Math.max(srcW, srcH));
    const aw = Math.max(1, Math.round(srcW * a));
    const ah = Math.max(1, Math.round(srcH * a));
    const { ctx } = makeCanvas(aw, ah);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bmp, 0, 0, aw, ah);
    const px = ctx.getImageData(0, 0, aw, ah).data;
    let opaquePx = 0;
    for (let i = 3; i < px.length; i += 4) if (px[i] > 250) opaquePx++;
    const opaque = opaquePx > aw * ah * 0.98;
    const mask = new Uint8Array(aw * ah);
    for (let i = 0, p = 0; p < mask.length; i += 4, p++) {
      if (opaque) {
        // No transparency: treat near-white paper as empty.
        mask[p] = px[i] < 225 || px[i + 1] < 225 || px[i + 2] < 225 ? 1 : 0;
      } else mask[p] = px[i + 3] > 40 ? 1 : 0;
    }
    const { box, keep } = maskToShape(mask, aw, ah);
    const empty = !box;
    const b = box ?? { x0: 0, y0: 0, x1: aw, y1: ah };
    // Pad by one analysis pixel and map back to source pixels.
    const pad = 1;
    const tx0 = Math.max(0, Math.floor((b.x0 - pad) / a));
    const ty0 = Math.max(0, Math.floor((b.y0 - pad) / a));
    const tx1 = Math.min(srcW, Math.ceil((b.x1 + pad) / a));
    const ty1 = Math.min(srcH, Math.ceil((b.y1 + pad) / a));
    const trim = { x: tx0, y: ty0, w: Math.max(1, tx1 - tx0), h: Math.max(1, ty1 - ty0) };
    const padded = {
      x0: Math.max(0, b.x0 - pad),
      y0: Math.max(0, b.y0 - pad),
      x1: Math.min(aw, b.x1 + pad),
      y1: Math.min(ah, b.y1 + pad),
    };
    const { cov, covW, covH } = coverageGrid(empty ? mask : keep, aw, padded);
    // Preview of the trimmed drawing.
    const t = Math.min(1, thumbEdge / Math.max(trim.w, trim.h));
    const thw = Math.max(1, Math.round(trim.w * t));
    const thh = Math.max(1, Math.round(trim.h * t));
    const th = makeCanvas(thw, thh);
    th.ctx.imageSmoothingQuality = 'high';
    th.ctx.drawImage(bmp, trim.x, trim.y, trim.w, trim.h, 0, 0, thw, thh);
    let thumb = await th.toBlob('image/webp', 0.85);
    if (thumb.type !== 'image/webp') thumb = await th.toBlob('image/png');
    return { srcW, srcH, trim, cov, covW, covH, opaque, empty, thumb };
  } finally {
    bmp.close();
  }
}
