// Per-gap autopsy for auto-seal gating: for every non-tip gap suggestion on
// each batch-2 start state, apply THAT seal alone and check whether the
// region it fills is filled in the brother's GT (good) or left bare (harm).
// Print the gap's detection-time features so we can pick a gate.
// Run: npx tsx gap-gate-eval.ts /tmp/artboy-trace-8
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PNG } from 'pngjs';
import { ImageData as NapiImageData } from '@napi-rs/canvas';
(globalThis as any).ImageData = NapiImageData;

import {
  analyzeAll, computeBackground, computeMasks, cropImageData, detectTopRuleCrop,
  otsu, toGray, type Source,
} from '../../src/lib/pipeline';
import { buildSuggestions } from '../../src/lib/suggest';
import { defaultEdits, type Edits } from '../../src/types';

const TRACE = process.argv[2] ?? '/tmp/artboy-trace-8';

interface Ev { n: number; t: number; type: string; data: any }
const events: Ev[] = fs.readFileSync(path.join(TRACE, 'events.jsonl'), 'utf8')
  .trim().split('\n').map((l) => JSON.parse(l));
interface ImgRec { imageId: string; name: string; blob: string; edits: Edits[] }
const imgs = new Map<string, ImgRec>();
for (const e of events) if (e.type === 'import-image') imgs.set(e.data.imageId, { imageId: e.data.imageId, name: e.data.name, blob: '', edits: [] });
for (const e of events) {
  const d = e.data;
  const rec = d?.imageId ? imgs.get(d.imageId) : undefined;
  if (!rec) continue;
  if (e.type === 'blob' && d.kind === 'split') rec.blob = d.key;
  if (e.type === 'ocr-auto' && d.result) rec.name = d.result;
  if ((e.type === 'edit' || e.type === 'undo') && d.edits) rec.edits.push(d.edits);
}

function loadWorkingSource(p: string): Source {
  const png = PNG.sync.read(fs.readFileSync(p));
  let img = new NapiImageData(new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), png.width, png.height) as unknown as ImageData;
  let gray = toGray(img);
  const rule = detectTopRuleCrop(gray, img.width, img.height, otsu(gray));
  if (rule) { img = cropImageData(img, rule); gray = toGray(img); }
  return { imageData: img, gray, w: img.width, h: img.height };
}

for (const rec of imgs.values()) {
  if (!rec.blob || !rec.edits.length) continue;
  const src = loadWorkingSource(path.join(TRACE, 'blobs', rec.blob + '.png'));
  const { w, h } = src;
  const startEdits = defaultEdits(rec.edits[0].threshold);
  const start = computeMasks(src, startEdits);
  const gt = computeMasks(src, rec.edits[rec.edits.length - 1]);
  const bg = computeBackground(start.ink, w, h);
  const a = analyzeAll(start, w, h, bg);
  let fillPx = 0;
  for (let i = 0; i < start.fill.length; i++) fillPx += start.fill[i];
  const sugg = buildSuggestions({ masks: start, ink: start.ink, fill: start.fill, fillPx, ...a } as any, w, h, null);
  const gaps = sugg.gaps.filter((g: any) => !g.tip);
  if (!gaps.length) continue;
  // raw GapRegions carry area/rSeal; suggestions carry x,y,strokes — match raw
  const raw = a.gaps.filter((g: any) => !g.tip);
  for (const g of gaps) {
    const rg: any = raw.find((r: any) => r.x === g.x && r.y === g.y);
    const m = computeMasks(src, { ...startEdits, seals: g.strokes });
    let region = 0, gtGood = 0;
    for (let i = 0; i < m.fill.length; i++) {
      if (m.fill[i] && !start.fill[i] && !m.ink[i]) {
        region++;
        if (gt.fill[i] || gt.ink[i]) gtGood++;
      }
    }
    const frac = region ? gtGood / region : 1;
    const conf = rg ? Math.round(rg.area / (rg.rSeal * rg.rSeal)) : -1;
    console.log(
      `${rec.name.slice(0, 16).padEnd(16)} gap@(${g.x},${g.y}) area=${rg?.area ?? '?'} rSeal=${rg?.rSeal ?? '?'} conf=${conf} regionPx=${region} gtCover=${frac.toFixed(2)} → ${frac > 0.7 ? 'GOOD' : region < 500 ? 'tiny' : 'HARM'}`,
    );
  }
}
