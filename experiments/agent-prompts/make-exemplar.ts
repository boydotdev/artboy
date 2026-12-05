// Render the Mary Keitany before/after exemplar images for the 'example-images'
// prompt variant, following the gt-replay.ts headless-render pattern.
//   out/exemplar/mary-start.png — auto-pass (defaultEdits at the session threshold)
//   out/exemplar/mary-final.png — the human expert's accepted result (finalEdits)
// Composited on WHITE so they match what the agent sees. Run: npx tsx make-exemplar.ts
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PNG } from 'pngjs';
import { createCanvas, ImageData as NapiImageData } from '@napi-rs/canvas';

// pipeline's renderToImageData does `new ImageData(...)` — shim it for Node.
(globalThis as any).ImageData = NapiImageData;

import { computeMasks, renderToImageData, toGray, type Source } from '../../src/lib/pipeline';
import { defaultEdits, type Edits } from '../../src/types';

const OUT = path.join(__dirname, 'out', 'exemplar');
const meta = JSON.parse(fs.readFileSync(path.join(__dirname, 'out', 'meta.json'), 'utf8'));
const rec = meta.find((r: any) => r.slug === 'mary-keitany');
if (!rec) throw new Error('mary-keitany not found in out/meta.json');

function loadSource(pngPath: string): Source {
  const png = PNG.sync.read(fs.readFileSync(pngPath));
  const img = { data: new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), width: png.width, height: png.height } as ImageData;
  return { imageData: img, gray: toGray(img), w: png.width, h: png.height };
}

// Downscale to max side 1024 and composite on a white background.
function saveWhitePng(file: string, img: ImageData, maxSide = 1024) {
  const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
  const full = createCanvas(img.width, img.height);
  full.getContext('2d').putImageData(img as any, 0, 0);
  const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
  const c = createCanvas(w, h);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(full, 0, 0, w, h);
  fs.writeFileSync(file, c.toBuffer('image/png'));
}

fs.mkdirSync(OUT, { recursive: true });
const src = loadSource(rec.blob);

// BEFORE: pristine auto-pass at the session threshold.
const startEdits = defaultEdits(rec.threshold);
saveWhitePng(path.join(OUT, 'mary-start.png'), renderToImageData(computeMasks(src, startEdits), src.w, src.h, startEdits.color) as any);

// AFTER: the expert's final edits (merged over defaults so any fields the
// recorded JSON omits, e.g. paints/unpaints, are present).
const finalEdits: Edits = { ...defaultEdits(rec.threshold), ...rec.finalEdits };
saveWhitePng(path.join(OUT, 'mary-final.png'), renderToImageData(computeMasks(src, finalEdits), src.w, src.h, finalEdits.color) as any);

for (const f of ['mary-start.png', 'mary-final.png']) {
  const st = fs.statSync(path.join(OUT, f));
  console.log(`${f}  ${(st.size / 1024).toFixed(1)} KB`);
}
