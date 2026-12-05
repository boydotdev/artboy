// Score the marker detectors against the human's recorded actions.
// TP = detector flagged something the human acted on; FP = flagged something
// the human left alone; FN = human acted where the detector was silent.
import * as fs from 'node:fs';
import { PNG } from 'pngjs';
import { ImageData as NID } from '@napi-rs/canvas';
(globalThis as any).ImageData = NID;
import {
  bareInkRegions, computeMasks, cropImageData, enclosedPockets,
  floatingInkComponents, gapCandidates, toGray, type Source,
} from '../../src/lib/pipeline';
import { buildSuggestions } from '../../src/lib/suggest';
import { defaultEdits } from '../../src/types';

const meta = JSON.parse(fs.readFileSync('out/meta.json', 'utf8'));
const T: Record<string, number> = { masks: 0, pockets: 0, bare: 0, gaps: 0, strays: 0 };
const tot = { pocketTP: 0, pocketFP: 0, pocketFN: 0, strayTP: 0, strayFP: 0, strayFN: 0, gapTP: 0, gapFP: 0, gapFN: 0 };

for (const m of meta) {
  const png = PNG.sync.read(fs.readFileSync(m.blob));
  let img = new NID(new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), png.width, png.height) as unknown as ImageData;
  if (m.cut) img = cropImageData(img, m.cut);
  const src: Source = { imageData: img, gray: toGray(img), w: img.width, h: img.height };
  const { w, h } = src;
  const area = w * h;

  let t = performance.now();
  const masks = computeMasks(src, defaultEdits(m.threshold));
  T.masks += performance.now() - t;
  const bridge = Math.max(16, Math.round(Math.min(w, h) * 0.08));
  t = performance.now();
  const pockets = enclosedPockets(masks, w, h, Math.max(120, Math.round(area * 0.0003)), Math.round(area * 0.1), bridge);
  T.pockets += performance.now() - t;
  t = performance.now();
  const bare = bareInkRegions(masks, w, h, Math.max(8, Math.round(Math.min(w, h) * 0.015)), Math.max(400, Math.round(area * 0.001)));
  T.bare += performance.now() - t;
  t = performance.now();
  const gaps = gapCandidates(masks.ink, w, h, Math.max(150, Math.round(area * 0.0004)), Math.round(area * 0.08));
  T.gaps += performance.now() - t;
  t = performance.now();
  const strays = floatingInkComponents(masks, w, h, Math.max(50, Math.round(area * 0.00012)), Math.round(area * 0.05));
  T.strays += performance.now() - t;
  let fillPx = 0; for (let i = 0; i < masks.fill.length; i++) fillPx += masks.fill[i];
  const sugg = buildSuggestions({ masks, ink: masks.ink, fill: masks.fill, fillPx, pockets, bare, gaps, strays } as any, w, h, null);

  // fill-region component labels for pocket matching
  const comp = new Int32Array(w * h); let nc = 0; const stack: number[] = [];
  for (let i = 0; i < masks.fill.length; i++) {
    if (masks.fill[i] !== 1 || comp[i]) continue;
    const id = ++nc; comp[i] = id; stack.length = 0; stack.push(i);
    while (stack.length) {
      const c = stack.pop()!; const x = c % w;
      for (const n of [c - 1, c + 1, c - w, c + w]) {
        if (n < 0 || n >= comp.length) continue;
        if ((n === c - 1 && x === 0) || (n === c + 1 && x === w - 1)) continue;
        if (masks.fill[n] === 1 && !comp[n]) { comp[n] = id; stack.push(n); }
      }
    }
  }
  const compAt = (x: number, y: number) => (x >= 0 && y >= 0 && x < w && y < h ? comp[y * w + x] : 0);

  const e = m.finalEdits;
  // pockets vs reopens (component match)
  const reopenComps = new Set((e.reopens ?? []).map((p: any) => compAt(Math.round(p.x), Math.round(p.y))).filter((c: number) => c > 0));
  let pTP = 0, pFP = 0;
  const matched = new Set<number>();
  for (const p of sugg.pockets) {
    const c = compAt(p.x, p.y);
    if (c && reopenComps.has(c)) { pTP++; matched.add(c); } else pFP++;
  }
  const pFN = [...reopenComps].filter((c) => !matched.has(c)).length;

  // strays vs erase bboxes (overlap)
  const eb = (e.erases ?? []).map((poly: any) => ({
    x0: Math.min(...poly.map((p: any) => p.x)), y0: Math.min(...poly.map((p: any) => p.y)),
    x1: Math.max(...poly.map((p: any) => p.x)), y1: Math.max(...poly.map((p: any) => p.y)) }));
  const ov = (a: any, b: any) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) > 0 && Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0)) > 0;
  let sTP = 0, sFP = 0; const hitE = new Set<number>();
  for (const s of sugg.strays) {
    let hit = false;
    eb.forEach((b: any, i: number) => { if (ov(s, b)) { hit = true; hitE.add(i); } });
    if (hit) sTP++; else sFP++;
  }
  const sFN = eb.length - hitE.size;

  // gaps vs human seal/border strokes (any stroke point within 80px of marker)
  const spts: { x: number; y: number }[] = [];
  for (const st of e.strokes ?? []) for (const p of st.points) spts.push(p);
  let gTP = 0, gFP = 0; const near = (g: any) => spts.some((p) => (p.x - g.x) ** 2 + (p.y - g.y) ** 2 < 80 * 80);
  for (const g of sugg.gaps) (near(g) ? gTP++ : gFP++);
  // FN proxy: cluster human strokes by 200px grid; count clusters with no gap marker within 200px
  const cl = new Set<string>();
  for (const p of spts) cl.add(`${Math.round(p.x / 200)},${Math.round(p.y / 200)}`);
  let gFN = 0;
  for (const key of cl) {
    const [cx, cy] = key.split(',').map((v) => Number(v) * 200);
    if (!sugg.gaps.some((g: any) => (g.x - cx) ** 2 + (g.y - cy) ** 2 < 300 * 300)) gFN++;
  }

  console.log(`${m.slug.slice(0, 24).padEnd(24)} pockets TP/FP/FN=${pTP}/${pFP}/${pFN}  strays=${sTP}/${sFP}/${sFN}  gaps=${gTP}/${gFP}/${gFN}(~)  [markers: ${sugg.pockets.length}P ${sugg.strays.length}S ${sugg.gaps.length}G; human: ${e.reopens?.length ?? 0}reopen ${eb.length}erase ${spts.length ? 'strokes' : 'none'}]`);
  tot.pocketTP += pTP; tot.pocketFP += pFP; tot.pocketFN += pFN;
  tot.strayTP += sTP; tot.strayFP += sFP; tot.strayFN += sFN;
  tot.gapTP += gTP; tot.gapFP += gFP; tot.gapFN += gFN;
}
const pr = (tp: number, fp: number, fn: number) => `precision ${(tp / Math.max(1, tp + fp)).toFixed(2)} recall ${(tp / Math.max(1, tp + fn)).toFixed(2)} (TP${tp}/FP${fp}/FN${fn})`;
console.log('\nTOTALS');
console.log('  pockets:', pr(tot.pocketTP, tot.pocketFP, tot.pocketFN));
console.log('  strays: ', pr(tot.strayTP, tot.strayFP, tot.strayFN));
console.log('  gaps(~):', pr(tot.gapTP, tot.gapFP, tot.gapFN));
console.log('\nTIMINGS over 8 images (ms):', Object.fromEntries(Object.entries(T).map(([k, v]) => [k, Math.round(v)])));
