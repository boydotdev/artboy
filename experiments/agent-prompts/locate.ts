import * as fs from 'node:fs';
import { PNG } from 'pngjs';
import { createCanvas, ImageData as NID } from '@napi-rs/canvas';
(globalThis as any).ImageData = NID;
import { computeMasks, cropImageData, detectTopRuleCrop, renderToImageData, toGray, otsu, type Source } from '../../src/lib/pipeline';
import { defaultEdits } from '../../src/types';
const meta = JSON.parse(fs.readFileSync('out/meta.json', 'utf8'));
const m = meta.find((x: any) => x.slug.startsWith('shalane'))!;
const png = PNG.sync.read(fs.readFileSync(m.blob));
let img = new NID(new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), png.width, png.height) as unknown as ImageData;
let gray = toGray(img);
const rule = detectTopRuleCrop(gray, img.width, img.height, otsu(gray));
if (rule) { img = cropImageData(img, rule); gray = toGray(img); }
const src: Source = { imageData: img, gray, w: img.width, h: img.height };
const r = renderToImageData(computeMasks(src, defaultEdits(m.threshold)), src.w, src.h, '#F26B21');
const full = createCanvas(src.w, src.h); full.getContext('2d').putImageData(r as any, 0, 0);
const c = createCanvas(929, Math.round(src.h/4)); const ctx=c.getContext('2d'); ctx.fillStyle='#eee'; ctx.fillRect(0,0,c.width,c.height);
ctx.drawImage(full, 0, 0, src.w, src.h, 0, 0, c.width, c.height);
// grid every 100 shown px (=400 native)
ctx.strokeStyle='rgba(0,120,255,0.5)'; ctx.fillStyle='#0077cc'; ctx.font='10px monospace';
for(let x=0;x<c.width;x+=100){ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x,c.height);ctx.stroke();ctx.fillText(String(x*4),x+2,10);}
for(let y=0;y<c.height;y+=100){ctx.beginPath();ctx.moveTo(0,y);ctx.lineTo(c.width,y);ctx.stroke();ctx.fillText(String(y*4),2,y+10);}
fs.writeFileSync('out/repro/shalane-locator.png', c.toBuffer('image/png'));
console.log(`dims ${src.w}x${src.h}; wrote locator`);
