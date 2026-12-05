import * as fs from 'node:fs';
import { PNG } from 'pngjs';
import { createCanvas, ImageData as NID } from '@napi-rs/canvas';
(globalThis as any).ImageData = NID;
import { computeMasks, renderToImageData, toGray, binarize, rasterizeStrokes, close, cleanEdges, computeBackground, computeFill, fillPolygon, type Source, type Masks } from '../../src/lib/pipeline';
const meta = JSON.parse(fs.readFileSync('out/meta.json', 'utf8'));
function masksNoSuppress(src: Source, e: any): Masks {
  let ink: Uint8Array = binarize(src.gray, e.threshold);
  const sm = rasterizeStrokes(src.w, src.h, e.strokes);
  for (let i = 0; i < ink.length; i++) ink[i] = ink[i] || sm[i] ? 1 : 0;
  if (e.closeRadius > 0) ink = close(ink, src.w, src.h, e.closeRadius);
  cleanEdges(ink, src.w, src.h, typeof e.edgeClean === 'number' ? e.edgeClean : 2);
  const bg = computeBackground(ink, src.w, src.h);
  const fill = computeFill(ink, bg, e.reopens, src.w, src.h);
  if (e.erases?.length) for (const poly of e.erases) fillPolygon(src.w, src.h, poly, (i) => { ink[i] = 0; fill[i] = 0; });
  return { ink, fill };
}
function saveCrop(file: string, img: any, cx: number, cy: number, cw: number, ch: number, scale = 0.5) {
  const full = createCanvas(img.width, img.height);
  full.getContext('2d').putImageData(img, 0, 0);
  const c = createCanvas(Math.round(cw * scale), Math.round(ch * scale));
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#eee'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(full, cx, cy, cw, ch, 0, 0, c.width, c.height);
  fs.writeFileSync(file, c.toBuffer('image/png'));
}
for (const m of meta) {
  const png = PNG.sync.read(fs.readFileSync(m.blob));
  const img = { data: new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), width: png.width, height: png.height } as ImageData;
  const src: Source = { imageData: img, gray: toGray(img), w: png.width, h: png.height };
  const fixed = computeMasks(src, m.finalEdits);
  const noSup = masksNoSuppress(src, m.finalEdits);
  let diff = 0; for (let i = 0; i < fixed.fill.length; i++) if (fixed.fill[i] !== noSup.fill[i]) diff++;
  console.log(`${m.name.padEnd(28)} fixed-vs-nosuppress fill diff = ${diff} px (should be ONLY date/sig loops, 0 in label)`);
  if (m.slug.startsWith('priscah')) saveCrop('out/repro/priscah-fixed.png', renderToImageData(fixed, src.w, src.h, m.finalEdits.color), 1700, 350, 1700, 1100);
  if (m.slug.startsWith('wilson')) {
    const r = renderToImageData(fixed, src.w, src.h, m.finalEdits.color);
    saveCrop('out/repro/wilson-label-fixed.png', r, 1850, 1250, 1500, 900);
    saveCrop('out/repro/wilson-date-fixed.png', r, 600, 2150, 1100, 330, 1);
    const rNo = renderToImageData(noSup, src.w, src.h, m.finalEdits.color);
    saveCrop('out/repro/wilson-date-nosuppress.png', rNo, 600, 2150, 1100, 330, 1);
  }
}
