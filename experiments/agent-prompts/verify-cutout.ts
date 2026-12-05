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
// Locate the "2017 winner" line: label box is right-of-center; use a generous
// box in the lower half of the label (from the earlier crop: ~x2050-3050, y850-1100 in cut coords).
const poly = [{x:2130,y:610},{x:2540,y:610},{x:2540,y:750},{x:2130,y:750}];
const before = computeMasks(src, defaultEdits(m.threshold));
const after = computeMasks(src, { ...defaultEdits(m.threshold), cutouts: [poly] });
let inkB=0, inkA=0, fillB=0, fillA=0;
for (let y=610;y<750;y++) for (let x=2130;x<2540;x++){const i=y*src.w+x; inkB+=before.ink[i]; inkA+=after.ink[i]; fillB+=before.fill[i]; fillA+=after.fill[i];}
console.log(`inside cutout: ink ${inkB}→${inkA} (expect →0), fill ${fillB}→${fillA} (expect →grow: healed orange)`);
const r = renderToImageData(after, src.w, src.h, '#F26B21');
const full = createCanvas(src.w, src.h); full.getContext('2d').putImageData(r as any, 0, 0);
const c = createCanvas(700, 569); const ctx=c.getContext('2d'); ctx.fillStyle='#eee'; ctx.fillRect(0,0,700,569);
ctx.drawImage(full, 1950, 250, 800, 650, 0, 0, 700, 569);
fs.writeFileSync('out/repro/shalane-cutout-test.png', c.toBuffer('image/png'));
console.log('wrote out/repro/shalane-cutout-test.png');
