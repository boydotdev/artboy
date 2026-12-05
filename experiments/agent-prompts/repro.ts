import * as fs from 'node:fs';
import { PNG } from 'pngjs';
import { createCanvas, ImageData as NID } from '@napi-rs/canvas';
(globalThis as any).ImageData = NID;
import { computeMasks, renderToImageData, toGray, binarize, rasterizeStrokes, close, cleanEdges, computeBackground, computeFill, fillPolygon, type Source, type Masks } from '../../src/lib/pipeline';
const meta = JSON.parse(fs.readFileSync('out/meta.json', 'utf8'));

// computeMasks minus suppressTinyLoopFill (pre-4613e8a behavior)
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

function saveCrop(file: string, img: any, cx: number, cy: number, cw: number, ch: number) {
  const full = createCanvas(img.width, img.height);
  full.getContext('2d').putImageData(img, 0, 0);
  const c = createCanvas(Math.round(cw / 2), Math.round(ch / 2)); // half-res crop, still plenty
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#eee'; ctx.fillRect(0, 0, c.width, c.height); // visible bg for transparency
  ctx.drawImage(full, cx, cy, cw, ch, 0, 0, c.width, c.height);
  fs.writeFileSync(file, c.toBuffer('image/png'));
}

// name, label-box crop (full-res px)
const CASES: [string, number, number, number, number][] = [
  ['shalane-flanagan', 1850, 550, 1500, 1200],
  ['priscah-jeptoo',   1700, 350, 1700, 1100],
  ['wilson-kipsang',   1850, 1250, 1500, 900],
];
fs.mkdirSync('out/repro', { recursive: true });
for (const [sl, cx, cy, cw, ch] of CASES) {
  const m = meta.find((x: any) => x.slug.startsWith(sl))!;
  const png = PNG.sync.read(fs.readFileSync(m.blob));
  const img = { data: new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), width: png.width, height: png.height } as ImageData;
  const src: Source = { imageData: img, gray: toGray(img), w: png.width, h: png.height };
  const cur = computeMasks(src, m.finalEdits);
  const old = masksNoSuppress(src, m.finalEdits);
  saveCrop(`out/repro/${sl}-current.png`, renderToImageData(cur, src.w, src.h, m.finalEdits.color), cx, cy, cw, ch);
  saveCrop(`out/repro/${sl}-nosuppress.png`, renderToImageData(old, src.w, src.h, m.finalEdits.color), cx, cy, cw, ch);
  let diff = 0; for (let i = 0; i < cur.fill.length; i++) if (cur.fill[i] !== old.fill[i]) diff++;
  console.log(`${sl}: fill px removed by suppressTinyLoopFill = ${diff}`);
}
