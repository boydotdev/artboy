import * as fs from 'node:fs';
import { PNG } from 'pngjs';
import { ImageData as NID } from '@napi-rs/canvas';
(globalThis as any).ImageData = NID;
import { computeMasks, toGray, type Source } from '../../src/lib/pipeline';
import { defaultEdits } from '../../src/types';
const meta = JSON.parse(fs.readFileSync('out/meta.json', 'utf8'));
for (const m of meta) {
  const png = PNG.sync.read(fs.readFileSync(m.blob));
  const img = { data: new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), width: png.width, height: png.height } as ImageData;
  const src: Source = { imageData: img, gray: toGray(img), w: png.width, h: png.height };
  const gt = computeMasks(src, m.finalEdits);
  const st = computeMasks(src, defaultEdits(m.threshold));
  let diff = 0, union = 0;
  for (let i = 0; i < gt.fill.length; i++) {
    const a = gt.fill[i] | gt.ink[i], b = st.fill[i] | st.ink[i];
    if (a !== b) diff++;
    union += a | b;
  }
  console.log(`${m.name.padEnd(28)} changed px=${String(diff).padStart(8)}  union=${union}  (${(100 * diff / union).toFixed(3)}% of union)`);
}
