// a-pockets.ts — which fill component does each pocket candidate live in?
// Tests the dedup hypothesis: many markers per image share one reopenable
// fill component, so one marker per component is enough.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PNG } from 'pngjs';
import { ImageData as NID } from '@napi-rs/canvas';
(globalThis as any).ImageData = NID;
import {
  computeMasks, cropImageData, enclosedPockets, floatingInkComponents, toGray, type Source,
} from '../../src/lib/pipeline';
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
  const strays = floatingInkComponents(masks, w, h, Math.max(50, Math.round(area * 0.00012)), Math.round(area * 0.05));

  // fill comps, 4-connected over masks.fill (same as eval)
  const comp = new Int32Array(w * h); let nc = 0; const compSize = new Map<number, number>();
  { const stack: number[] = [];
    for (let i = 0; i < masks.fill.length; i++) {
      if (masks.fill[i] !== 1 || comp[i]) continue;
      const id = ++nc; comp[i] = id; stack.length = 0; stack.push(i); let sz = 0;
      while (stack.length) {
        const c = stack.pop()!; sz++;
        const x = c % w;
        for (const n of [c - 1, c + 1, c - w, c + w]) {
          if (n < 0 || n >= comp.length) continue;
          if ((n === c - 1 && x === 0) || (n === c + 1 && x === w - 1)) continue;
          if (masks.fill[n] === 1 && !comp[n]) { comp[n] = id; stack.push(n); }
        }
      }
      compSize.set(id, sz);
    }
  }
  const compAt = (x: number, y: number) => (x >= 0 && y >= 0 && x < w && y < h ? comp[y * w + x] : 0);
  const reopenComps = new Set((m.finalEdits.reopens ?? []).map((p: any) => compAt(Math.round(p.x), Math.round(p.y))).filter((c: number) => c > 0));

  const lines: string[] = [];
  const perComp = new Map<number, number>();
  for (const p of pockets) {
    const c = compAt(p.x, p.y);
    perComp.set(c, (perComp.get(c) ?? 0) + 1);
    const inStray = strays.some((s: any) => p.x >= s.x0 && p.x <= s.x1 && p.y >= s.y0 && p.y <= s.y1);
    lines.push(`  P ${reopenComps.has(c) ? 'TP' : 'FP'} area=${p.area} comp=${c} compSize=${compSize.get(c)} inStrayBbox=${inStray}`);
  }
  console.log(`\n=== ${m.slug} pockets=${pockets.length} distinctComps=${perComp.size} reopens=${(m.finalEdits.reopens ?? []).length}`);
  console.log(lines.join('\n'));
}
