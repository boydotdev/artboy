import * as fs from 'node:fs';
import { PNG } from 'pngjs';
import { ImageData as NID } from '@napi-rs/canvas';
(globalThis as any).ImageData = NID;
import { computeMasks, cropImageData, detectTopRuleCrop, toGray, otsu, type Source } from '../../src/lib/pipeline';
import { defaultEdits } from '../../src/types';

const TR = process.env.HOME + '/Downloads/latest_trace';
const evs = fs.readFileSync(TR + '/events.jsonl', 'utf8').trim().split('\n').map((l) => JSON.parse(l));
let cid = '';
let cutPoly: any = null;
for (const e of evs) if (e.type === 'edit' && e.data.label === 'cutout') { cid = e.data.imageId; cutPoly = e.data.edits.cutouts; }
const blobKey = evs.find((e: any) => e.type === 'blob' && e.data.imageId === cid)!.data.key;
const thr = evs.filter((e: any) => e.type === 'edit' && e.data.imageId === cid).at(-1)!.data.edits.threshold;

const png = PNG.sync.read(fs.readFileSync(`${TR}/blobs/${blobKey}.png`));
let img = new NID(new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), png.width, png.height) as unknown as ImageData;
let gray = toGray(img);
const rule = detectTopRuleCrop(gray, img.width, img.height, otsu(gray));
if (rule) { img = cropImageData(img, rule); gray = toGray(img); }
const src: Source = { imageData: img, gray, w: img.width, h: img.height };
const { w, h } = src;

const masks = computeMasks(src, { ...defaultEdits(thr), cutouts: cutPoly });
// the stub regions the user hand-erased AFTER the cut+reprocess:
const stubs = [
  [2066, 426, 2075, 462], [2458, 829, 2471, 846], [2012, 580, 2095, 783], [2035, 726, 2064, 767],
];
for (const [x0, y0, x1, y1] of stubs) {
  let n = 0;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) n += masks.ink[y * w + x];
  console.log(`stub [${x0},${y0}..${x1},${y1}]: residual ink = ${n}px ${n === 0 ? 'CLEAN' : n < 30 ? 'near-clean' : 'STILL THERE'}`);
}
// figure safety: total ink should still be substantial
let tot = 0; for (let i = 0; i < masks.ink.length; i++) tot += masks.ink[i];
console.log('total ink after cut:', tot, '(figure intact if ~100k+)');
