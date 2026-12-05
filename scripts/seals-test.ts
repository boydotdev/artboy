// Edits.seals semantics: an invisible flood dam. Checks, on a synthetic
// open-mouthed shape:
//   1. no seals → region unfilled (mouth leaks);
//   2. seals=[] → masks byte-identical to no-seals (legacy records unchanged);
//   3. a seal stroke across the mouth → region FILLS, ink mask UNCHANGED
//      (nothing rendered as linework), seal px render as fill;
//   4. minimalPlugStrokes on the same shape returns plugs that, applied as
//      seals, fill the region.
// Run: npx tsx scripts/seals-test.ts
import { computeBackground, computeMasks, minimalPlugStrokes, type Source } from '../src/lib/pipeline';
import { defaultEdits } from '../src/types';

const W = 600;
const H = 600;
// White page with a dark almost-circle whose mouth (40px) is at the top.
// computeMasks only reads Source.gray — a bare object stands in for ImageData.
const img = { data: new Uint8ClampedArray(W * H * 4).fill(255), width: W, height: H } as unknown as ImageData;
const gray = new Uint8ClampedArray(W * H).fill(255);
// Small enough that the whole shape fits tap-to-fill's 90px half-window.
const cx = 300, cy = 320, R = 60, T = 6;
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const d = Math.hypot(x - cx, y - cy);
    if (Math.abs(d - R) > T) continue;
    if (y < cy - R + 30 && Math.abs(x - cx) < 10) continue; // 20px mouth at the top
    gray[y * W + x] = 0;
  }
}
const src: Source = { imageData: img, gray, w: W, h: H };
const inside = cy * W + cx; // a point inside the shape

const fail = (msg: string) => { console.error('FAIL:', msg); process.exit(1); };

const base = computeMasks(src, defaultEdits(128));
if (base.fill[inside]) fail('open shape must NOT fill without a seal');

const emptySeals = computeMasks(src, { ...defaultEdits(128), seals: [] });
for (let i = 0; i < base.ink.length; i++) {
  if (base.ink[i] !== emptySeals.ink[i] || base.fill[i] !== emptySeals.fill[i]) {
    fail(`seals:[] changed masks at px ${i}`);
  }
}
console.log('PASS: seals:[] is byte-identical to no seals');

const dam = { size: 6, points: [{ x: cx - 14, y: cy - R }, { x: cx + 14, y: cy - R }] };
const sealed = computeMasks(src, { ...defaultEdits(128), seals: [dam] });
if (!sealed.fill[inside]) fail('sealed shape must fill');
for (let i = 0; i < base.ink.length; i++) {
  if (sealed.ink[i] !== base.ink[i]) fail(`seal leaked into the INK mask at px ${i}`);
}
const damPx = (cy - R) * W + cx; // on the dam, in the old mouth
if (sealed.ink[damPx]) fail('dam px must not be ink');
if (!sealed.fill[damPx]) fail('dam px must render as fill');
console.log('PASS: seal fills the region, ink mask untouched, dam renders as fill');

const bg = computeBackground(base.ink, W, H);
const plugs = minimalPlugStrokes(base.ink, bg, W, H, cx, cy);
if (!plugs?.length) fail('minimalPlugStrokes found no plug for the mouth');
if (plugs.length !== 1) fail(`expected 1 minimal plug, got ${plugs.length}`);
const plugged = computeMasks(src, { ...defaultEdits(128), seals: plugs });
if (!plugged.fill[inside]) fail('minimalPlugStrokes plugs must fill when applied as seals');
let added = 0;
for (let i = 0; i < plugged.ink.length; i++) if (plugged.ink[i] !== base.ink[i]) added++;
if (added) fail('plugs changed the ink mask');
console.log(`PASS: minimalPlugStrokes → ${plugs.length} plug(s), fills via seals, 0 ink px changed`);
