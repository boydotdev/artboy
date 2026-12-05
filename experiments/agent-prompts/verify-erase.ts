import * as fs from 'node:fs';
import { PNG } from 'pngjs';
import { ImageData as NID } from '@napi-rs/canvas';
(globalThis as any).ImageData = NID;
import { computeMasks, cropImageData, eraseComponentAt, despeckleInk, floatingInkComponents, toGray, type Source } from '../../src/lib/pipeline';
import { defaultEdits } from '../../src/types';
const meta = JSON.parse(fs.readFileSync('out/meta.json', 'utf8'));
const m = meta.find((x: any) => x.slug.startsWith('wilson'))!;
const png = PNG.sync.read(fs.readFileSync(m.blob));
let img = new NID(new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), png.width, png.height) as unknown as ImageData;
if (m.cut) img = cropImageData(img, m.cut);
const src: Source = { imageData: img, gray: toGray(img), w: img.width, h: img.height };
const { w, h } = src;
const masks = computeMasks(src, defaultEdits(m.threshold));
// find the spare-face strays via the detector
const strays = floatingInkComponents(masks, w, h, Math.max(50, Math.round(w * h * 0.00012)), Math.round(w * h * 0.05));
console.log('stray candidates:', strays.slice(0, 6).map((s: any) => `(${s.x},${s.y}) a=${s.area} box=${s.x1 - s.x0}x${s.y1 - s.y0}`));
// tap the biggest one (a face study) at its centroid rep point
const face = strays[0];
const polys = eraseComponentAt(masks, w, h, face.x, face.y, );
console.log(`tap at (${face.x},${face.y}) -> polys: ${polys ? polys.length : 'null'}`);
if (polys) {
  // coverage: union bbox of all polys vs the stray's own bbox
  let ux0 = 1e9, uy0 = 1e9, ux1 = -1, uy1 = -1;
  for (const poly of polys) for (const p of poly) { ux0 = Math.min(ux0, p.x); uy0 = Math.min(uy0, p.y); ux1 = Math.max(ux1, p.x); uy1 = Math.max(uy1, p.y); }
  console.log(`erase union box ${ux0},${uy0}..${ux1},${uy1} vs stray box ${face.x0},${face.y0}..${face.x1},${face.y1} -> covered=${ux0 <= face.x0 + 3 && uy0 <= face.y0 + 3 && ux1 >= face.x1 - 3 && uy1 >= face.y1 - 3}`);
}
// tap 15px off the ink (was a miss at 6px snap)
const off = eraseComponentAt(masks, w, h, face.x + 15, face.y + 15);
console.log('tap 15px off-target ->', off ? `${off.length} polys (snapped OK)` : 'null (missed)');
// despeckle: date band + i-dots survive, isolated specks die
const ink2 = masks.ink.slice();
const before = ink2.reduce((a: number, v: number) => a + v, 0);
despeckleInk(ink2, w, h, Math.max(20, Math.round(w * h * 0.00006)));
const after = ink2.reduce((a: number, v: number) => a + v, 0);
// date band ink retained?
let bandB = 0, bandA = 0;
for (let y = Math.round(0.75 * h); y < h; y++) for (let x = 0; x < Math.round(0.48 * w); x++) { const i = y * w + x; bandB += masks.ink[i]; bandA += ink2[i]; }
console.log(`despeckle removed ${before - after}px total; handwriting band kept ${bandA}/${bandB}px (${(100 * bandA / Math.max(1, bandB)).toFixed(1)}%)`);
