// One text-box removal job: PNG blob in → cleaned PNG blob + preview out.
// Shared by the worker and the main-thread fallback.
import { removeTextBoxes } from './textBoxes';

export interface TextBoxJobResult {
  w: number;
  h: number;
  boxes: number; // label boxes found & removed
  removedPx: number;
  rects: { x0: number; y0: number; x1: number; y1: number }[];
  out: Blob | null; // null = nothing removed; keep the original bytes
  thumb: Blob; // ≤ THUMB_EDGE preview of the result
}

export const THUMB_EDGE = 240;

type Canvas2D = {
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
  toBlob: () => Promise<Blob>;
  release: () => void;
};

function canvas2d(w: number, h: number): Canvas2D {
  if (typeof OffscreenCanvas !== 'undefined') {
    const c = new OffscreenCanvas(w, h);
    const ctx = c.getContext('2d');
    if (ctx) {
      return {
        ctx,
        toBlob: () => c.convertToBlob({ type: 'image/png' }),
        release: () => {
          c.width = 0;
          c.height = 0;
        },
      };
    }
  }
  if (typeof document === 'undefined') throw new Error('No 2D canvas available');
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D is unavailable');
  return {
    ctx,
    toBlob: () =>
      new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encode failed'))), 'image/png')),
    release: () => {
      c.width = 0;
      c.height = 0;
    },
  };
}

export function offscreenSupported(): boolean {
  try {
    return typeof OffscreenCanvas !== 'undefined' && !!new OffscreenCanvas(1, 1).getContext('2d');
  } catch {
    return false;
  }
}

async function decodeRGBA(blob: Blob): Promise<ImageData> {
  const bmp = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  const cv = canvas2d(bmp.width, bmp.height);
  try {
    cv.ctx.drawImage(bmp, 0, 0);
    return cv.ctx.getImageData(0, 0, bmp.width, bmp.height);
  } finally {
    bmp.close();
    cv.release();
  }
}

async function thumbOf(img: ImageData): Promise<Blob> {
  const s = Math.min(1, THUMB_EDGE / Math.max(img.width, img.height));
  const full = canvas2d(img.width, img.height);
  const tw = Math.max(1, Math.round(img.width * s));
  const th = Math.max(1, Math.round(img.height * s));
  const small = canvas2d(tw, th);
  try {
    full.ctx.putImageData(img, 0, 0);
    small.ctx.imageSmoothingQuality = 'high';
    small.ctx.drawImage(full.ctx.canvas, 0, 0, tw, th);
    return await small.toBlob();
  } finally {
    full.release();
    small.release();
  }
}

export async function processTextBoxImage(blob: Blob, decode: (b: Blob) => Promise<ImageData> = decodeRGBA): Promise<TextBoxJobResult> {
  const img = await decode(blob);
  const { width: w, height: h } = img;
  const { data, result } = removeTextBoxes(img.data, w, h);
  const rects = result.boxes.map(({ x0, y0, x1, y1 }) => ({ x0, y0, x1, y1 }));
  if (!result.removedPx) {
    return { w, h, boxes: 0, removedPx: 0, rects, out: null, thumb: await thumbOf(img) };
  }
  const outImg = new ImageData(data, w, h);
  const cv = canvas2d(w, h);
  let out: Blob;
  try {
    cv.ctx.putImageData(outImg, 0, 0);
    out = await cv.toBlob();
  } finally {
    cv.release();
  }
  return { w, h, boxes: result.boxes.length, removedPx: result.removedPx, rects, out, thumb: await thumbOf(outImg) };
}
