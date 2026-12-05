// a-measure.ts — per-candidate feature stats for stray/pocket filter design.
// For every detector candidate (pre-suggest-filter) prints features + TP/FP
// status against the human's edits, so thresholds can be picked from data.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PNG } from 'pngjs';
import { ImageData as NID } from '@napi-rs/canvas';
(globalThis as any).ImageData = NID;
import {
  computeMasks, cropImageData, enclosedPockets, floatingInkComponents,
  toGray, computeBackground, type Source,
} from '../../src/lib/pipeline';
import { defaultEdits } from '../../src/types';

const meta = JSON.parse(fs.readFileSync(path.join(__dirname, 'out/meta.json'), 'utf8'));

// coarse-grid (cell = 8px) chebyshev-ish distance from a bbox to the nearest
// marked cell, via ring expansion. Returns px (cell dist * 8), capped.
function gridDist(grid: Uint8Array, gw: number, gh: number, cx0: number, cy0: number, cx1: number, cy1: number, maxR: number): number {
  for (let r = 0; r <= maxR; r++) {
    const x0 = Math.max(0, cx0 - r), y0 = Math.max(0, cy0 - r);
    const x1 = Math.min(gw - 1, cx1 + r), y1 = Math.min(gh - 1, cy1 + r);
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++) {
        if (y > y0 && y < y1 && x > x0 && x < x1) { x = x1 - 1; continue; }
        if (grid[y * gw + x]) return r * 8;
      }
  }
  return maxR * 8;
}

for (const m of meta) {
  const png = PNG.sync.read(fs.readFileSync(m.blob));
  let img = new NID(new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), png.width, png.height) as unknown as ImageData;
  if (m.cut) img = cropImageData(img, m.cut);
  const src: Source = { imageData: img, gray: toGray(img), w: img.width, h: img.height };
  const { w, h } = src;
  const area = w * h;
  const masks = computeMasks(src, defaultEdits(m.threshold));
  const bridge = Math.max(16, Math.round(Math.min(w, h) * 0.08));
  const pockets = enclosedPockets(masks, w, h, Math.max(120, Math.round(area * 0.0003)), Math.round(area * 0.1), bridge);
  const strays = floatingInkComponents(masks, w, h, Math.max(50, Math.round(area * 0.00012)), Math.round(area * 0.05));

  // ---- largest ink component -> coarse presence grid ----
  const cell = 8, gw = Math.ceil(w / cell), gh = Math.ceil(h / cell);
  const seen = new Uint8Array(w * h);
  let bestPix: number[] = [];
  {
    const stack: number[] = [];
    let cur: number[] = [];
    for (let i = 0; i < masks.ink.length; i++) {
      if (masks.ink[i] !== 1 || seen[i]) continue;
      cur = []; stack.length = 0; stack.push(i); seen[i] = 1;
      while (stack.length) {
        const c = stack.pop()!; cur.push(c);
        const x = c % w, y = (c - x) / w;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const n = ny * w + nx;
          if (masks.ink[n] === 1 && !seen[n]) { seen[n] = 1; stack.push(n); }
        }
      }
      if (cur.length > bestPix.length) bestPix = cur;
    }
  }
  const figGrid = new Uint8Array(gw * gh);
  let fx0 = w, fy0 = h, fx1 = 0, fy1 = 0;
  for (const c of bestPix) {
    const x = c % w, y = (c - x) / w;
    figGrid[Math.floor(y / cell) * gw + Math.floor(x / cell)] = 1;
    if (x < fx0) fx0 = x; if (x > fx1) fx1 = x; if (y < fy0) fy0 = y; if (y > fy1) fy1 = y;
  }

  // ---- true background presence grid ----
  const bg = computeBackground(masks.ink, w, h);
  const bgGrid = new Uint8Array(gw * gh);
  for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2)
    if (bg[y * w + x]) bgGrid[Math.floor(y / cell) * gw + Math.floor(x / cell)] = 1;

  // ---- fill components for pocket TP matching ----
  const comp = new Int32Array(w * h); let nc = 0;
  { const stack: number[] = [];
    for (let i = 0; i < masks.fill.length; i++) {
      if (masks.fill[i] !== 1 || comp[i]) continue;
      const id = ++nc; comp[i] = id; stack.length = 0; stack.push(i);
      while (stack.length) {
        const c = stack.pop()!; const x = c % w;
        for (const n of [c - 1, c + 1, c - w, c + w]) {
          if (n < 0 || n >= comp.length) continue;
          if ((n === c - 1 && x === 0) || (n === c + 1 && x === w - 1)) continue;
          if (masks.fill[n] === 1 && !comp[n]) { comp[n] = id; stack.push(n); }
        }
      }
    }
  }
  const compAt = (x: number, y: number) => (x >= 0 && y >= 0 && x < w && y < h ? comp[y * w + x] : 0);
  const reopenComps = new Set((m.finalEdits.reopens ?? []).map((p: any) => compAt(Math.round(p.x), Math.round(p.y))).filter((c: number) => c > 0));

  let fillPx = 0; for (let i = 0; i < masks.fill.length; i++) fillPx += masks.fill[i];

  console.log(`\n=== ${m.slug}  w=${w} h=${h} fillFrac=${(fillPx / area).toFixed(4)} figBox=[${fx0},${fy0},${fx1},${fy1}] nStrayCand=${strays.length} nPocketCand=${pockets.length}`);

  // ---- pockets ----
  for (const p of pockets.slice(0, 40)) {
    const cx = Math.floor(p.x / cell), cy = Math.floor(p.y / cell);
    const dBg = gridDist(bgGrid, gw, gh, cx, cy, cx, cy, 40);
    const tp = reopenComps.has(compAt(p.x, p.y));
    console.log(`  P ${tp ? 'TP' : 'FP'} area=${p.area} areaFrac=${(p.area / area).toFixed(5)} xy=(${p.x},${p.y}) yN=${(p.y / h).toFixed(2)} dBg=${dBg}`);
  }

  // ---- strays: features + text-row clustering over candidates ----
  const eb = (m.finalEdits.erases ?? []).map((poly: any) => ({
    x0: Math.min(...poly.map((p: any) => p.x)), y0: Math.min(...poly.map((p: any) => p.y)),
    x1: Math.max(...poly.map((p: any) => p.x)), y1: Math.max(...poly.map((p: any) => p.y)) }));
  const ov = (a: any, b: any) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) > 0 && Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0)) > 0;

  // union-find text-row clusters
  const par = strays.map((_: any, i: number) => i);
  const find = (i: number): number => (par[i] === i ? i : (par[i] = find(par[i])));
  for (let i = 0; i < strays.length; i++) for (let j = i + 1; j < strays.length; j++) {
    const a = strays[i], b = strays[j];
    const ah = a.y1 - a.y0 + 1, bh_ = b.y1 - b.y0 + 1;
    const vo = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) + 1;
    if (vo < 0.4 * Math.min(ah, bh_)) continue;
    const hg = Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1);
    if (hg > 1.6 * Math.max(ah, bh_)) continue;
    par[find(i)] = find(j);
  }
  const csize = new Map<number, number>();
  for (let i = 0; i < strays.length; i++) csize.set(find(i), (csize.get(find(i)) ?? 0) + 1);

  strays.forEach((s: any, i: number) => {
    const bw = s.x1 - s.x0 + 1, bh_ = s.y1 - s.y0 + 1;
    const cx0 = Math.floor(s.x0 / cell), cy0 = Math.floor(s.y0 / cell);
    const cx1 = Math.floor(s.x1 / cell), cy1 = Math.floor(s.y1 / cell);
    const dFig = gridDist(figGrid, gw, gh, cx0, cy0, cx1, cy1, 60);
    const tp = eb.some((b: any) => ov(s, b));
    const cxN = ((s.x0 + s.x1) / 2 / w).toFixed(2), cyN = ((s.y0 + s.y1) / 2 / h).toFixed(2);
    console.log(`  S ${tp ? 'TP' : 'FP'} area=${s.area} bw=${bw} bh=${bh_} c=(${cxN},${cyN}) dFig=${dFig} clust=${csize.get(find(i))} fillRatio=${(s.area / (bw * bh_)).toFixed(2)}`);
  });
}
