// Split a multi-per-page scan into its individual figures. Cuts land on the
// "whitest" row/column within a central band, so they fall in the gap between
// figures even when the figures aren't exactly centered on the sheet.
import { cropImageData, decodeImageData, exportPNG } from './pipeline';

async function loadPixels(blob: Blob) {
  const imageData = await decodeImageData(blob);
  return { imageData, data: imageData.data, w: imageData.width, h: imageData.height };
}

function cropBlob(imageData: ImageData, sx: number, sy: number, sw: number, sh: number): Promise<Blob> {
  return exportPNG(cropImageData(imageData, { x: sx, y: sy, w: sw, h: sh }));
}

// Row with the least ink, searched only in the central band [yLo, yHi) and
// counting ink across the columns [x0, x1). Every 3rd column is sampled.
function whitestRow(data: Uint8ClampedArray, w: number, x0: number, x1: number, yLo: number, yHi: number): number {
  let bestY = Math.floor((yLo + yHi) / 2);
  let bestInk = Infinity;
  for (let y = yLo; y < yHi; y++) {
    let ink = 0;
    for (let x = x0; x < x1; x += 3) {
      const j = (y * w + x) * 4;
      const lum = (data[j] + data[j + 1] + data[j + 2]) / 3;
      if (lum < 128) ink++;
    }
    if (ink < bestInk) {
      bestInk = ink;
      bestY = y;
    }
  }
  return bestY;
}

// Column with the least ink — the vertical mirror of whitestRow.
function whitestCol(data: Uint8ClampedArray, w: number, xLo: number, xHi: number, y0: number, y1: number): number {
  let bestX = Math.floor((xLo + xHi) / 2);
  let bestInk = Infinity;
  for (let x = xLo; x < xHi; x++) {
    let ink = 0;
    for (let y = y0; y < y1; y += 3) {
      const j = (y * w + x) * 4;
      const lum = (data[j] + data[j + 1] + data[j + 2]) / 3;
      if (lum < 128) ink++;
    }
    if (ink < bestInk) {
      bestInk = ink;
      bestX = x;
    }
  }
  return bestX;
}

// Split a two-per-page scan into two images (top, bottom).
export async function splitTwoPerPage(blob: Blob): Promise<Blob[]> {
  const { imageData, data, w, h } = await loadPixels(blob);
  const cy = whitestRow(data, w, 0, w, Math.floor(h * 0.35), Math.floor(h * 0.65));
  return [await cropBlob(imageData, 0, 0, w, cy), await cropBlob(imageData, 0, cy, w, h - cy)];
}

// Split a four-per-page (2×2 grid) scan into four images, ordered
// top-left, top-right, bottom-left, bottom-right. First the horizontal cut,
// then a vertical cut found independently within each half so a slightly
// skewed sheet still splits cleanly.
export async function splitFourPerPage(blob: Blob): Promise<Blob[]> {
  const { imageData, data, w, h } = await loadPixels(blob);
  const cy = whitestRow(data, w, 0, w, Math.floor(h * 0.35), Math.floor(h * 0.65));
  const xLo = Math.floor(w * 0.35);
  const xHi = Math.floor(w * 0.65);
  const cxTop = whitestCol(data, w, xLo, xHi, 0, cy);
  const cxBot = whitestCol(data, w, xLo, xHi, cy, h);
  return [
    await cropBlob(imageData, 0, 0, cxTop, cy),
    await cropBlob(imageData, cxTop, 0, w - cxTop, cy),
    await cropBlob(imageData, 0, cy, cxBot, h - cy),
    await cropBlob(imageData, cxBot, cy, w - cxBot, h - cy),
  ];
}
