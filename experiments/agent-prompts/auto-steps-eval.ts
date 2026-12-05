// Would auto-applying pipeline steps at import have moved batch 2 CLOSER to
// the brother's accepted results? Candidates:
//   autoseal   — non-tip gap suggestions (the F-bulk set) applied as seals
//   despeckle  — the existing despeckle edit, on by default
// Per image: IoU(variant vs GT) - IoU(start vs GT), harm px (fill added that
// GT leaves unfilled / ink removed that GT keeps), and which of his manual
// edits become unnecessary. Run: npx tsx auto-steps-eval.ts /tmp/artboy-trace-8
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PNG } from 'pngjs';
import { ImageData as NapiImageData } from '@napi-rs/canvas';
(globalThis as any).ImageData = NapiImageData;

import {
  analyzeAll, computeBackground, computeMasks, cropImageData, detectTopRuleCrop,
  otsu, toGray, type Masks, type Source,
} from '../../src/lib/pipeline';
import { buildSuggestions } from '../../src/lib/suggest';
import { defaultEdits, type Edits, type Stroke } from '../../src/types';

const TRACE = process.argv[2] ?? '/tmp/artboy-trace-8';

interface Ev { n: number; t: number; type: string; data: any }
const events: Ev[] = fs.readFileSync(path.join(TRACE, 'events.jsonl'), 'utf8')
  .trim().split('\n').map((l) => JSON.parse(l));

interface ImgRec { imageId: string; name: string; blob: string; edits: { label: string; edits: Edits }[] }
const imgs = new Map<string, ImgRec>();
for (const e of events) {
  if (e.type === 'import-image') imgs.set(e.data.imageId, { imageId: e.data.imageId, name: e.data.name, blob: '', edits: [] });
}
for (const e of events) {
  const d = e.data;
  const rec = d?.imageId ? imgs.get(d.imageId) : undefined;
  if (!rec) continue;
  if (e.type === 'blob' && d.kind === 'split') rec.blob = d.key;
  if (e.type === 'ocr-auto' && d.result) rec.name = d.result;
  if ((e.type === 'edit' || e.type === 'undo') && d.edits) rec.edits.push({ label: e.type === 'undo' ? 'undo' : d.label, edits: d.edits });
}

function loadWorkingSource(p: string): Source {
  const png = PNG.sync.read(fs.readFileSync(p));
  let img = new NapiImageData(new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), png.width, png.height) as unknown as ImageData;
  let gray = toGray(img);
  const rule = detectTopRuleCrop(gray, img.width, img.height, otsu(gray));
  if (rule) { img = cropImageData(img, rule); gray = toGray(img); }
  return { imageData: img, gray, w: img.width, h: img.height };
}

const iou = (a: Masks, b: Masks) => {
  let inter = 0, uni = 0;
  for (let i = 0; i < a.fill.length; i++) {
    const x = a.fill[i] | a.ink[i], y = b.fill[i] | b.ink[i];
    inter += x & y; uni += x | y;
  }
  return uni ? inter / uni : 1;
};

const T = { images: 0, sealStrokesSaved: 0, tapsSaved: 0 };
const rows: string[] = [];
for (const rec of imgs.values()) {
  if (!rec.blob || !rec.edits.length) continue;
  const src = loadWorkingSource(path.join(TRACE, 'blobs', rec.blob + '.png'));
  const { w, h } = src;
  const startEdits = defaultEdits(rec.edits[0].edits.threshold);
  const gtEdits = rec.edits[rec.edits.length - 1].edits;
  const start = computeMasks(src, startEdits);
  const gt = computeMasks(src, gtEdits);

  // Auto-seal set: exactly what F bulk-applies — buildSuggestions' non-tip
  // gaps from the analyze pass on the pristine state.
  const bg = computeBackground(start.ink, w, h);
  const a = analyzeAll(start, w, h, bg);
  let fillPx = 0;
  for (let i = 0; i < start.fill.length; i++) fillPx += start.fill[i];
  const sugg = buildSuggestions({ masks: start, ink: start.ink, fill: start.fill, fillPx, ...a } as any, w, h, null);
  const AUTO_SEAL_MAX_RSEAL = Number(process.env.MAX_RSEAL ?? 6);
  const rawByXY = new Map(a.gaps.map((r: any) => [`${r.x}:${r.y}`, r]));
  const sealSet: Stroke[] = sugg.gaps
    .filter((g: any) => !g.tip && ((rawByXY.get(`${g.x}:${g.y}`) as any)?.rSeal ?? 99) <= AUTO_SEAL_MAX_RSEAL)
    .flatMap((g: any) => g.strokes);

  const variants: Record<string, Edits> = {
    autoseal: { ...startEdits, seals: sealSet },
    despeckle: { ...startEdits, despeckle: true },
    both: { ...startEdits, seals: sealSet, despeckle: true },
  };

  const iou0 = iou(start, gt);
  const out: string[] = [`${rec.name.slice(0, 22).padEnd(22)} startIoU=${iou0.toFixed(4)} sealFixes=${sugg.gaps.filter((g: any) => !g.tip).length}`];
  const masksByV: Record<string, Masks> = {};
  for (const [name, ed] of Object.entries(variants)) {
    const m = computeMasks(src, ed);
    masksByV[name] = m;
    // harm: fill added where GT is bare paper; ink removed that GT keeps
    let harmFill = 0, harmInk = 0;
    for (let i = 0; i < m.fill.length; i++) {
      if (m.fill[i] && !start.fill[i] && !gt.fill[i] && !gt.ink[i]) harmFill++;
      if (!m.ink[i] && start.ink[i] && gt.ink[i]) harmInk++;
    }
    out.push(`  ${name.padEnd(9)} IoU=${iou(m, gt).toFixed(4)} (Δ${(iou(m, gt) - iou0) >= 0 ? '+' : ''}${(iou(m, gt) - iou0).toFixed(4)})  harmFill=${harmFill}px harmInk=${harmInk}px`);
  }

  // Which of his edits become unnecessary?
  let prev: Edits = startEdits;
  let saved: string[] = [];
  for (const { label, edits: cur } of rec.edits) {
    if (label === 'stroke' && cur.strokes.length > prev.strokes.length) {
      const pm = computeMasks(src, prev);
      const nm = computeMasks(src, cur);
      let seed = -1, bd = Infinity, cx = 0, cy = 0, n = 0;
      for (let i = 0; i < nm.fill.length; i += 3) if (nm.fill[i] && !pm.fill[i] && !nm.ink[i]) { cx += i % w; cy += (i / w) | 0; n++; }
      if (n > 60) {
        cx /= n; cy /= n;
        for (let i = 0; i < nm.fill.length; i += 3) {
          if (nm.fill[i] && !pm.fill[i] && !nm.ink[i]) {
            const d = ((i % w) - cx) ** 2 + (((i / w) | 0) - cy) ** 2;
            if (d < bd) { bd = d; seed = i; }
          }
        }
        if (seed >= 0 && masksByV.autoseal.fill[seed]) { saved.push(`stroke@(${Math.round(cx)},${Math.round(cy)})`); T.sealStrokesSaved++; }
      }
    }
    if ((label === 'erase-tap' || label === 'erase') && (cur.erases?.length ?? 0) > (prev.erases?.length ?? 0)) {
      // erased region fully speckle-cleared by despeckle? sample the polys' bbox ink
      const news = cur.erases.slice(prev.erases?.length ?? 0);
      let inkStart = 0, inkDesp = 0;
      for (const poly of news) {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const p of poly) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
        x0 = Math.max(0, x0 | 0); y0 = Math.max(0, y0 | 0); x1 = Math.min(w - 1, Math.ceil(x1)); y1 = Math.min(h - 1, Math.ceil(y1));
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
          const i = y * w + x;
          inkStart += start.ink[i];
          inkDesp += masksByV.despeckle.ink[i];
        }
      }
      if (inkStart > 0 && inkDesp === 0) { saved.push(`${label}(despeckled)`); T.tapsSaved++; }
    }
    prev = cur;
  }
  if (saved.length) out.push(`  would-be-unneeded: ${saved.join(', ')}`);
  rows.push(out.join('\n'));
  T.images++;
}
console.log(rows.join('\n'));
console.log(`\nTOTALS over ${T.images} images: his border strokes auto-covered by autoseal: ${T.sealStrokesSaved}; erases fully covered by despeckle: ${T.tapsSaved}`);
