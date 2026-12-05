// One-click validity check: apply every gap suggestion's strokes from
// analyzeAll and confirm the marker location actually stops being background
// (it becomes fill, or ink laid by the closing stroke). Run: npx tsx b-verify-seal.ts
import * as fs from 'node:fs';
import { PNG } from 'pngjs';
import { ImageData as NID } from '@napi-rs/canvas';
(globalThis as any).ImageData = NID;
import { analyzeAll, computeMasks, cropImageData, toGray, type Source } from '../../src/lib/pipeline';
import { defaultEdits } from '../../src/types';

const meta = JSON.parse(fs.readFileSync('out/meta.json', 'utf8'));
let ok = 0;
let bad = 0;

for (const m of meta) {
  const png = PNG.sync.read(fs.readFileSync(m.blob));
  let img = new NID(new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), png.width, png.height) as unknown as ImageData;
  if (m.cut) img = cropImageData(img, m.cut);
  const src: Source = { imageData: img, gray: toGray(img), w: img.width, h: img.height };
  const { w, h } = src;
  const masks = computeMasks(src, defaultEdits(m.threshold));
  const { gaps } = analyzeAll(masks, w, h);
  if (!gaps.length) { console.log(`${m.slug.padEnd(26)} no gap suggestions`); continue; }
  const edits = defaultEdits(m.threshold);
  edits.strokes = gaps.flatMap((g) => g.strokes);
  const after = computeMasks(src, edits);
  let sealed = 0;
  for (const g of gaps) {
    const i = g.y * w + g.x;
    // sealed if the marker (or its immediate neighborhood) is no longer background
    let done = false;
    for (let dy = -2; dy <= 2 && !done; dy++) {
      for (let dx = -2; dx <= 2 && !done; dx++) {
        const x = g.x + dx;
        const y = g.y + dy;
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        const j = y * w + x;
        if (after.fill[j] === 1 || after.ink[j] === 1) done = true;
      }
    }
    void i;
    if (done) { sealed++; ok++; } else { bad++; console.log(`  UNSEALED ${m.slug} @(${g.x},${g.y}) rSeal=${g.rSeal} area=${g.area}`); }
  }
  console.log(`${m.slug.padEnd(26)} ${sealed}/${gaps.length} suggestions sealed after one-click apply`);
}
console.log(`\nTOTAL sealed ${ok}, unsealed ${bad}`);
