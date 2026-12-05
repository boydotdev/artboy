// Replay the human's final Edits from a recorded trace through the real
// pipeline, headlessly. Produces per image:
//   out/gt/<slug>.png     — the result the human accepted (ground truth)
//   out/start/<slug>.png  — the untouched auto-pass (agent's starting point)
//   out/meta.json         — names, blob paths, action sequences, final edits
// Run: npx tsx gt-replay.ts <trace-dir>
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PNG } from 'pngjs';
import { createCanvas, ImageData as NapiImageData } from '@napi-rs/canvas';

// pipeline's renderToImageData does `new ImageData(...)` — shim it for Node.
(globalThis as any).ImageData = NapiImageData;

import { computeMasks, cropImageData, detectTopRuleCrop, renderToImageData, toGray, otsu, type Source } from '../../src/lib/pipeline';
import { defaultEdits, type Edits } from '../../src/types';

const TRACE = process.argv[2] ?? path.join(process.env.HOME!, 'Downloads/inkfill-trace-2026-07-04-07-06-40');
const OUT = path.join(__dirname, 'out');

interface Ev { n: number; t: number; type: string; data: any }
const events: Ev[] = fs.readFileSync(path.join(TRACE, 'events.jsonl'), 'utf8')
  .trim().split('\n').map((l) => JSON.parse(l));

interface ImgRec {
  imageId: string; name: string; blob: string; w: number; h: number; otsu: number;
  actions: { label: string }[]; finalEdits: Edits | null; accepted: boolean;
}
// w/h here are the app's WORKING dims at import time — after the auto-cut of
// the divider band above the top rule line. The trace blobs are the pre-cut
// split PNGs, so the replay must re-apply the same cut (validated below).
const imgs = new Map<string, ImgRec>();
for (const e of events) {
  const d = e.data;
  if (e.type === 'import-image') {
    imgs.set(d.imageId, { imageId: d.imageId, name: d.name, blob: '', w: d.w, h: d.h, otsu: d.otsu, actions: [], finalEdits: null, accepted: false });
  }
}
for (const e of events) {
  const d = e.data;
  const rec = d.imageId ? imgs.get(d.imageId) : undefined;
  if (!rec) continue;
  if (e.type === 'blob' && d.kind === 'split') rec.blob = d.key;
  if (e.type === 'ocr-auto' && d.result) rec.name = d.result;
  if (e.type === 'edit') { rec.actions.push({ label: d.label }); rec.finalEdits = d.edits; }
  if (e.type === 'undo') { rec.actions.push({ label: 'undo' }); rec.finalEdits = d.edits; }
  if (e.type === 'status' && d.status === 'accepted') rec.accepted = true;
}

// Replicate the app's import path exactly (App.tsx handleImport): decode →
// Otsu → detectTopRuleCrop → bake the cut → fresh gray. Returns the working
// source plus the cut rect (null when no rule line was detected).
function loadWorkingSource(pngPath: string): { src: Source; cut: { x: number; y: number; w: number; h: number } | null } {
  const png = PNG.sync.read(fs.readFileSync(pngPath));
  let img = new NapiImageData(new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), png.width, png.height) as unknown as ImageData;
  let gray = toGray(img);
  const th = otsu(gray);
  const rule = detectTopRuleCrop(gray, img.width, img.height, th);
  if (rule) {
    img = cropImageData(img, rule);
    gray = toGray(img);
  }
  return { src: { imageData: img, gray, w: img.width, h: img.height }, cut: rule };
}

function savePng(file: string, img: ImageData, maxSide = 1100) {
  // Downscale for the report via canvas (keeps files small, aspect intact).
  const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
  const full = createCanvas(img.width, img.height);
  full.getContext('2d').putImageData(img as any, 0, 0);
  const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
  const c = createCanvas(w, h);
  c.getContext('2d').drawImage(full, 0, 0, w, h);
  fs.writeFileSync(file, c.toBuffer('image/png'));
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

fs.mkdirSync(path.join(OUT, 'gt'), { recursive: true });
fs.mkdirSync(path.join(OUT, 'start'), { recursive: true });
const meta: any[] = [];
for (const rec of imgs.values()) {
  if (!rec.blob || !rec.finalEdits) { console.log(`skip ${rec.name} (blob=${rec.blob} edits=${!!rec.finalEdits})`); continue; }
  const blobPath = path.join(TRACE, 'blobs', rec.blob + '.png');
  const t0 = Date.now();
  const { src, cut } = loadWorkingSource(blobPath);
  // The replayed working image must match the dims the app recorded at import
  // — otherwise the human's edit coordinates would be offset. Hard-fail.
  if (src.w !== rec.w || src.h !== rec.h) {
    console.error(`DIMS MISMATCH ${rec.name}: replay ${src.w}x${src.h} vs import ${rec.w}x${rec.h} (cut=${JSON.stringify(cut)})`);
    process.exitCode = 1;
    continue;
  }
  const sl = slug(rec.name);
  // Ground truth: the human's final edits.
  const gtMasks = computeMasks(src, rec.finalEdits);
  savePng(path.join(OUT, 'gt', sl + '.png'), renderToImageData(gtMasks, src.w, src.h, rec.finalEdits.color) as any);
  // Start state: pristine auto-pass at the same threshold the session used.
  const startEdits = defaultEdits(rec.finalEdits.threshold);
  const stMasks = computeMasks(src, startEdits);
  savePng(path.join(OUT, 'start', sl + '.png'), renderToImageData(stMasks, src.w, src.h, startEdits.color) as any);
  // Fill-mask agreement between start and GT — how much work the human did.
  let inter = 0, uni = 0;
  for (let i = 0; i < gtMasks.fill.length; i++) {
    const a = gtMasks.fill[i] | gtMasks.ink[i], b = stMasks.fill[i] | stMasks.ink[i];
    inter += a & b; uni += a | b;
  }
  const iou = uni ? inter / uni : 1;
  console.log(`${rec.name.padEnd(28)} ${src.w}x${src.h}  actions=${rec.actions.length}  start-vs-gt IoU=${iou.toFixed(4)}  (${Date.now() - t0}ms)`);
  meta.push({ slug: sl, name: rec.name, blob: blobPath, w: src.w, h: src.h, cut,
    threshold: rec.finalEdits.threshold, actions: rec.actions.map((a) => a.label),
    finalEdits: rec.finalEdits, startVsGtIoU: iou, accepted: rec.accepted });
}
fs.writeFileSync(path.join(OUT, 'meta.json'), JSON.stringify(meta, null, 1));
console.log(`\nwrote out/meta.json (${meta.length} images)`);
