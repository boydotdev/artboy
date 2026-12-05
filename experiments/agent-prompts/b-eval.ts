// Score analyzeAll (the downsampled+augmented detector pass) against the
// human's recorded actions, with the SAME matching logic as detector-eval.ts.
// Also reports per-stage timings and full-res vs half-res detector counts
// (pockets/bare/strays drift introduced by the downsample).
// Run: npx tsx b-eval.ts
import * as fs from 'node:fs';
import { PNG } from 'pngjs';
import { ImageData as NID } from '@napi-rs/canvas';
(globalThis as any).ImageData = NID;
import {
  analyzeAll, bareInkRegions, computeMasks, cropImageData, enclosedPockets,
  floatingInkComponents, toGray, type Source,
} from '../../src/lib/pipeline';
import { defaultEdits } from '../../src/types';

// FROZEN copy of src/lib/suggest.ts buildSuggestions as of the measured
// baseline (caps 24/12/16 + stray filters). suggest.ts is under concurrent
// edit; inlining keeps this eval's numbers comparable run-to-run and with the
// recorded detector-eval baseline.
const MAX_POCKETS = 24, MAX_GAPS = 12, MAX_STRAYS = 16;
function buildSuggestions(analysis: any, w: number, h: number, _rect: null) {
  const onBackground = (b: any): boolean => {
    const { ink, fill } = analysis.masks;
    let orange = 0, bg = 0;
    const pad = 3;
    const sample = (x: number, y: number) => {
      if (x < 0 || y < 0 || x >= w || y >= h) return;
      const i = y * w + x;
      if (ink[i]) return;
      if (fill[i]) orange++; else bg++;
    };
    for (let x = b.x0 - pad; x <= b.x1 + pad; x++) { sample(x, b.y0 - pad); sample(x, b.y1 + pad); }
    for (let y = b.y0 - pad; y <= b.y1 + pad; y++) { sample(b.x0 - pad, y); sample(b.x1 + pad, y); }
    return bg > orange;
  };
  const overlapsBare = (s: any): boolean => {
    const sArea = (s.x1 - s.x0 + 1) * (s.y1 - s.y0 + 1);
    for (const b of analysis.bare) {
      const iw = Math.min(s.x1, b.x1) - Math.max(s.x0, b.x0) + 1;
      const ih = Math.min(s.y1, b.y1) - Math.max(s.y0, b.y0) + 1;
      if (iw > 0 && ih > 0 && iw * ih >= 0.3 * sArea) return true;
    }
    return false;
  };
  const pockets: any[] = [];
  for (const p of analysis.pockets) {
    pockets.push({ id: pockets.length + 1, x: p.x, y: p.y });
    if (pockets.length >= MAX_POCKETS) break;
  }
  const gaps: any[] = [];
  for (const g of analysis.gaps) {
    gaps.push({ id: gaps.length + 1, x: g.x, y: g.y, strokes: g.strokes });
    if (gaps.length >= MAX_GAPS) break;
  }
  const strays: any[] = [];
  for (const s of analysis.strays) {
    const bw = s.x1 - s.x0 + 1, bh = s.y1 - s.y0 + 1;
    if (s.area / (bw * bh) > 0.25 && bw > 0.35 * w) continue;
    if (overlapsBare(s)) continue;
    if (!onBackground(s)) continue;
    strays.push({ id: strays.length + 1, x: s.x, y: s.y, x0: s.x0, y0: s.y0, x1: s.x1, y1: s.y1 });
    if (strays.length >= MAX_STRAYS) break;
  }
  let bareCount = analysis.bare.length;
  return { gaps, pockets, strays, bareCount, total: gaps.length + pockets.length + strays.length + bareCount };
}

const meta = JSON.parse(fs.readFileSync('out/meta.json', 'utf8'));
const T: Record<string, number> = { masks: 0, analyze: 0, down: 0, pockets: 0, bare: 0, gaps: 0, strays: 0 };
const tot = { pocketTP: 0, pocketFP: 0, pocketFN: 0, strayTP: 0, strayFP: 0, strayFN: 0, gapTP: 0, gapFP: 0, gapFN: 0 };
const drift: { slug: string; pF: number; pH: number; bF: number; bH: number; sF: number; sH: number }[] = [];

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
  t = performance.now();
  const a = analyzeAll(masks, w, h);
  T.analyze += performance.now() - t;
  for (const k of ['down', 'pockets', 'bare', 'gaps', 'strays'] as const) T[k] += a.timings[k] ?? 0;
  const { pockets, bare, gaps, strays } = a;
  let fillPx = 0; for (let i = 0; i < masks.fill.length; i++) fillPx += masks.fill[i];
  const sugg = buildSuggestions({ masks, ink: masks.ink, fill: masks.fill, fillPx, pockets, bare, gaps, strays } as any, w, h, null);

  // Full-res detector counts for drift reporting (not timed into the budget).
  const bridge = Math.max(16, Math.round(Math.min(w, h) * 0.08));
  const pF = enclosedPockets(masks, w, h, Math.max(120, Math.round(area * 0.0003)), Math.round(area * 0.1), bridge).length;
  const bF = bareInkRegions(masks, w, h, Math.max(8, Math.round(Math.min(w, h) * 0.015)), Math.max(400, Math.round(area * 0.001))).length;
  const sF = floatingInkComponents(masks, w, h, Math.max(50, Math.round(area * 0.00012)), Math.round(area * 0.05)).length;
  drift.push({ slug: m.slug, pF, pH: pockets.length, bF, bH: bare.length, sF, sH: strays.length });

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
  const ov = (a2: any, b: any) => Math.max(0, Math.min(a2.x1, b.x1) - Math.max(a2.x0, b.x0)) > 0 && Math.max(0, Math.min(a2.y1, b.y1) - Math.max(a2.y0, b.y0)) > 0;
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
console.log(`  mean analyze total per image: ${((T.masks + T.analyze) / meta.length / 1000).toFixed(2)}s (masks ${(T.masks / meta.length / 1000).toFixed(2)}s + detectors ${(T.analyze / meta.length / 1000).toFixed(2)}s)`);
console.log('\nDOWNSAMPLE DRIFT (full-res count -> half-res count)');
for (const d of drift) {
  console.log(`  ${d.slug.slice(0, 24).padEnd(24)} pockets ${d.pF}->${d.pH}  bare ${d.bF}->${d.bH}  strays ${d.sF}->${d.sH}`);
}
