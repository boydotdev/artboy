// Inspect analyzeAll gap candidates for a few images: rSeal, area, mouths,
// marker positions, and distance to nearest human stroke point.
import * as fs from 'node:fs';
import { PNG } from 'pngjs';
import { ImageData as NID } from '@napi-rs/canvas';
(globalThis as any).ImageData = NID;
import { analyzeAll, computeMasks, cropImageData, toGray, type Source } from '../../src/lib/pipeline';
import { defaultEdits } from '../../src/types';

const meta = JSON.parse(fs.readFileSync('out/meta.json', 'utf8'));
const want = new Set(process.argv.slice(2));

for (const m of meta) {
  if (want.size && !want.has(m.slug)) continue;
  const png = PNG.sync.read(fs.readFileSync(m.blob));
  let img = new NID(new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), png.width, png.height) as unknown as ImageData;
  if (m.cut) img = cropImageData(img, m.cut);
  const src: Source = { imageData: img, gray: toGray(img), w: img.width, h: img.height };
  const masks = computeMasks(src, defaultEdits(m.threshold));
  const a = analyzeAll(masks, src.w, src.h);
  const spts: { x: number; y: number }[] = [];
  for (const st of m.finalEdits.strokes ?? []) for (const p of st.points) spts.push(p);
  console.log(`\n=== ${m.slug} ${src.w}x${src.h} (${a.gaps.length} gap entries, ${spts.length} human stroke pts)`);
  for (const g of a.gaps.slice(0, 20)) {
    let dmin = Infinity;
    for (const p of spts) dmin = Math.min(dmin, Math.hypot(p.x - g.x, p.y - g.y));
    console.log(`  gap @(${g.x},${g.y}) area=${g.area} rSeal=${g.rSeal} strokes=${g.strokes.length} a/r2=${Math.round(g.area / (g.rSeal * g.rSeal))} nff=${(g as any).nff?.toFixed(2)} depth=${(g as any).depth} dHuman=${dmin === Infinity ? '-' : Math.round(dmin)}`);
  }
}
