// a-inradius.ts — thickness (max inscribed radius) of each pocket candidate,
// plus distance from the marker to the nearest human reopen click.
// Hypothesis: reopen-worthy pockets are FAT (face blobs, akimbo triangles);
// left-alone pockets are THIN sliver networks between strokes.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PNG } from 'pngjs';
import { ImageData as NID } from '@napi-rs/canvas';
(globalThis as any).ImageData = NID;
import { computeMasks, cropImageData, enclosedPockets, toGray, type Source } from '../../src/lib/pipeline';
import { defaultEdits } from '../../src/types';

const meta = JSON.parse(fs.readFileSync(path.join(__dirname, 'out/meta.json'), 'utf8'));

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
  const isP = (i: number) => masks.fill[i] === 1 && masks.ink[i] === 0;

  console.log(`\n=== ${m.slug}`);
  for (const p of pockets) {
    // flood the pocket component from (x,y), collect bbox + pixels
    const seen = new Set<number>();
    const stack = [p.y * w + p.x];
    seen.add(stack[0]);
    let x0 = w, y0 = h, x1 = 0, y1 = 0;
    while (stack.length) {
      const c = stack.pop()!;
      const x = c % w, y = (c - x) / w;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (const n of [c - 1, c + 1, c - w, c + w]) {
        if (n < 0 || n >= w * h) continue;
        const nx = n % w;
        if ((n === c - 1 && x === 0) || (n === c + 1 && x === w - 1)) continue;
        if (isP(n) && !seen.has(n)) { seen.add(n); stack.push(n); }
      }
    }
    // chamfer distance transform inside bbox window (pocket px only)
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    const d = new Float32Array(bw * bh);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++)
      d[y * bw + x] = seen.has((y + y0) * w + (x + x0)) ? 1e9 : 0;
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      const i = y * bw + x;
      if (d[i] === 0) continue;
      let v = d[i];
      if (x > 0) v = Math.min(v, d[i - 1] + 1);
      if (y > 0) v = Math.min(v, d[i - bw] + 1, (x > 0 ? d[i - bw - 1] : 1e9) + 1.4, (x < bw - 1 ? d[i - bw + 1] : 1e9) + 1.4);
      if (x === 0 || y === 0) v = Math.min(v, 1); // touching window edge counts as boundary? no—bbox edge is pocket border anyway
      d[i] = v;
    }
    let inr = 0;
    for (let y = bh - 1; y >= 0; y--) for (let x = bw - 1; x >= 0; x--) {
      const i = y * bw + x;
      if (d[i] === 0) continue;
      let v = d[i];
      if (x < bw - 1) v = Math.min(v, d[i + 1] + 1);
      if (y < bh - 1) v = Math.min(v, d[i + bw] + 1, (x < bw - 1 ? d[i + bw + 1] : 1e9) + 1.4, (x > 0 ? d[i + bw - 1] : 1e9) + 1.4);
      d[i] = v;
      if (v < 1e8 && v > inr) inr = v;
    }
    let dRe = Infinity;
    for (const r of m.finalEdits.reopens ?? []) {
      const dd = Math.hypot(r.x - p.x, r.y - p.y);
      if (dd < dRe) dRe = dd;
    }
    console.log(`  area=${p.area} bbox=${bw}x${bh} inradius=${inr.toFixed(0)} dReopen=${Number.isFinite(dRe) ? dRe.toFixed(0) : '-'} xy=(${p.x},${p.y})`);
  }
}
