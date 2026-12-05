// Coverage eval for trace 2026-07-08 (brother's first recorded session).
// He drew border strokes by hand and never used a marker or tap-to-fill.
// For every stroke, replay the EXACT pre-stroke state and ask:
//   (a) was a seal marker (close-based ∪ tip-bridge, buildSuggestions-filtered)
//       showing within reach of where he drew?
//   (b) would one tap-to-fill (localSealStrokes) inside the region his stroke
//       ultimately filled have produced the fill?
// Also: reopens vs pocket markers, lasso erases vs stray/crossout markers,
// and start-state false positives (markers pointing at nothing he ever fixed).
// Run: npx tsx trace8-coverage.ts /tmp/artboy-trace-8
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PNG } from 'pngjs';
import { ImageData as NapiImageData } from '@napi-rs/canvas';
(globalThis as any).ImageData = NapiImageData;

import {
  analyzeAll, computeBackground, computeMasks, cropImageData, detectTopRuleCrop,
  localSealStrokes, otsu, tipSealCandidates, toGray,
  type GapRegion, type Source,
} from '../../src/lib/pipeline';
import { buildSuggestions } from '../../src/lib/suggest';
import { defaultEdits, type Edits } from '../../src/types';

const TRACE = process.argv[2] ?? '/tmp/artboy-trace-8';

interface Ev { n: number; t: number; type: string; data: any }
const events: Ev[] = fs.readFileSync(path.join(TRACE, 'events.jsonl'), 'utf8')
  .trim().split('\n').map((l) => JSON.parse(l));

interface ImgRec { imageId: string; name: string; blob: string; edits: { label: string; edits: Edits }[] }
const imgs = new Map<string, ImgRec>();
for (const e of events) {
  const d = e.data;
  if (e.type === 'import-image') imgs.set(d.imageId, { imageId: d.imageId, name: d.name, blob: '', edits: [] });
}
for (const e of events) {
  const d = e.data;
  const rec = d?.imageId ? imgs.get(d.imageId) : undefined;
  if (!rec) continue;
  if (e.type === 'blob' && d.kind === 'split') rec.blob = d.key;
  if (e.type === 'ocr-auto' && d.result) rec.name = d.result;
  if ((e.type === 'edit' || e.type === 'undo') && d.edits) {
    rec.edits.push({ label: e.type === 'undo' ? 'undo' : d.label, edits: d.edits });
  }
}

function loadWorkingSource(pngPath: string): Source {
  const png = PNG.sync.read(fs.readFileSync(pngPath));
  let img = new NapiImageData(new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), png.width, png.height) as unknown as ImageData;
  let gray = toGray(img);
  const rule = detectTopRuleCrop(gray, img.width, img.height, otsu(gray));
  if (rule) { img = cropImageData(img, rule); gray = toGray(img); }
  return { imageData: img, gray, w: img.width, h: img.height };
}

// Mirror maskWorker's analyze path: close-based gaps ∪ tip bridges, deduped.
function analyzeLikeApp(src: Source, edits: Edits) {
  const { w, h } = src;
  const masks = computeMasks(src, edits);
  const bg = computeBackground(masks.ink, w, h);
  const { pockets, bare, gaps, strays } = analyzeAll(masks, w, h, bg);
  const tipGaps = tipSealCandidates(masks.ink, w, h, bg);
  const NEAR = Math.max(24, Math.round(Math.min(w, h) * 0.02));
  let added = 0;
  for (const t of tipGaps) {
    if (added >= 6) break;
    if (!gaps.some((g: GapRegion) => (g.x - t.x) ** 2 + (g.y - t.y) ** 2 < NEAR * NEAR)) { gaps.push(t); added++; }
  }
  gaps.sort((a: GapRegion, b: GapRegion) => b.area - a.area);
  let fillPx = 0;
  for (let i = 0; i < masks.fill.length; i++) fillPx += masks.fill[i];
  const sugg = buildSuggestions({ masks, ink: masks.ink, fill: masks.fill, fillPx, pockets, bare, gaps, strays } as any, w, h, null);
  return { masks, bg, sugg, rawTip: tipGaps };
}

const dist2 = (ax: number, ay: number, bx: number, by: number) => (ax - bx) ** 2 + (ay - by) ** 2;

const tot = {
  strokes: 0, strokeMarkerHit: 0, strokeTipHit: 0, strokeFillTapHit: 0, strokeMiss: 0,
  reopens: 0, reopenMarkerHit: 0,
  erases: 0, eraseMarkerHit: 0,
  fpGaps: 0, fpPockets: 0, fpStrays: 0,
};

for (const rec of imgs.values()) {
  if (!rec.blob || !rec.edits.length) continue;
  const src = loadWorkingSource(path.join(TRACE, 'blobs', rec.blob + '.png'));
  const { w, h } = src;
  const R = Math.max(100, Math.round(Math.min(w, h) * 0.05)); // marker reach, px

  const memo = new Map<string, ReturnType<typeof analyzeLikeApp>>();
  const analyzed = (edits: Edits) => {
    const k = JSON.stringify(edits);
    let v = memo.get(k);
    if (!v) { v = analyzeLikeApp(src, edits); memo.set(k, v); if (memo.size > 3) memo.delete(memo.keys().next().value!); }
    return v;
  };

  let prev: Edits = defaultEdits(rec.edits[0].edits.threshold);
  const lines: string[] = [];
  for (const { label, edits: cur } of rec.edits) {
    if (label === 'stroke' && cur.strokes.length > prev.strokes.length) {
      for (const st of cur.strokes.slice(prev.strokes.length)) {
        tot.strokes++;
        const { masks: pm, bg, sugg } = analyzed(prev);
        const hit = sugg.gaps.find((g) => st.points.some((p: any) => dist2(g.x, g.y, p.x, p.y) < R * R));
        // (b) the region his stroke newly filled: centroid → one tap-to-fill?
        const nm = computeMasks(src, cur);
        let cx = 0, cy = 0, n = 0;
        for (let i = 0; i < nm.fill.length; i++) {
          if (nm.fill[i] && !pm.fill[i] && !nm.ink[i]) { cx += i % w; cy += (i / w) | 0; n++; }
        }
        let tapOk = false;
        if (n > 200) {
          cx = Math.round(cx / n); cy = Math.round(cy / n);
          // centroid of a crescent can land on ink — nudge to nearest new-fill px
          let ti = cy * w + cx;
          if (!(nm.fill[ti] && !pm.fill[ti])) {
            let best = -1, bd = Infinity;
            for (let i = 0; i < nm.fill.length; i += 7) {
              if (nm.fill[i] && !pm.fill[i] && !nm.ink[i]) {
                const d = dist2(i % w, (i / w) | 0, cx, cy);
                if (d < bd) { bd = d; best = i; }
              }
            }
            if (best >= 0) ti = best;
          }
          const ls = localSealStrokes(pm.ink, bg, w, h, ti % w, (ti / w) | 0);
          if (ls?.length) {
            const after = computeMasks(src, { ...prev, strokes: [...prev.strokes, ...ls] });
            tapOk = !!after.fill[ti];
          }
        }
        if (hit) { tot.strokeMarkerHit++; if (hit.tip) tot.strokeTipHit++; }
        if (tapOk) tot.strokeFillTapHit++;
        if (!hit && !tapOk) tot.strokeMiss++;
        lines.push(`  stroke @(${st.points[0].x},${st.points[0].y}) len=${st.points.length} → marker:${hit ? (hit.tip ? 'TIP' : 'close') : 'no'} fillTap:${tapOk ? 'yes' : 'no'} [${sugg.gaps.length} gap markers shown]`);
      }
    }
    if (label === 'reopen' && (cur.reopens?.length ?? 0) > (prev.reopens?.length ?? 0)) {
      for (const p of cur.reopens.slice(prev.reopens?.length ?? 0)) {
        tot.reopens++;
        const { sugg } = analyzed(prev);
        const hit = sugg.pockets.some((k) => dist2(k.x, k.y, p.x, p.y) < R * R * 4);
        if (hit) tot.reopenMarkerHit++;
        lines.push(`  reopen @(${Math.round(p.x)},${Math.round(p.y)}) → pocket marker:${hit ? 'yes' : 'no'} [${sugg.pockets.length} shown]`);
      }
    }
    if (label === 'erase' && (cur.erases?.length ?? 0) > (prev.erases?.length ?? 0)) {
      const news = cur.erases.slice(prev.erases?.length ?? 0);
      // one lasso action can add many polys (erase-tap does too, but those are labeled erase-tap)
      tot.erases++;
      const { sugg } = analyzed(prev);
      const bb = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
      for (const poly of news) for (const p of poly) {
        bb.x0 = Math.min(bb.x0, p.x); bb.y0 = Math.min(bb.y0, p.y);
        bb.x1 = Math.max(bb.x1, p.x); bb.y1 = Math.max(bb.y1, p.y);
      }
      const cand = [...sugg.strays, ...sugg.crossouts];
      const hit = cand.some((s: any) => Math.max(bb.x0, s.x0) < Math.min(bb.x1, s.x1) && Math.max(bb.y0, s.y0) < Math.min(bb.y1, s.y1));
      if (hit) tot.eraseMarkerHit++;
      lines.push(`  lasso-erase bbox(${Math.round(bb.x0)},${Math.round(bb.y0)}..${Math.round(bb.x1)},${Math.round(bb.y1)}) → stray/crossout marker:${hit ? 'yes' : 'no'} [${sugg.strays.length}S ${sugg.crossouts.length}X shown]`);
    }
    prev = cur;
  }

  // Start-state false positives: markers pointing where he never acted at all.
  const start = analyzed(defaultEdits(rec.edits[0].edits.threshold));
  const acted: { x: number; y: number }[] = [];
  const fin = rec.edits[rec.edits.length - 1].edits;
  for (const st of fin.strokes ?? []) for (const p of st.points) acted.push(p);
  for (const p of fin.reopens ?? []) acted.push(p);
  for (const poly of fin.erases ?? []) for (const p of poly) acted.push(p);
  const nearActed = (x: number, y: number, r: number) => acted.some((p) => dist2(x, y, p.x, p.y) < r * r);
  const fpG = start.sugg.gaps.filter((g) => !nearActed(g.x, g.y, R * 2)).length;
  const fpP = start.sugg.pockets.filter((g) => !nearActed(g.x, g.y, R * 2)).length;
  const fpS = start.sugg.strays.filter((s: any) => !nearActed((s.x0 + s.x1) / 2, (s.y0 + s.y1) / 2, R * 2)).length;
  tot.fpGaps += fpG; tot.fpPockets += fpP; tot.fpStrays += fpS;

  console.log(`\n${rec.name} (${w}x${h})  start markers: ${start.sugg.gaps.length}G(${start.sugg.gaps.filter((g) => g.tip).length}tip) ${start.sugg.pockets.length}P ${start.sugg.strays.length}S — unmatched-by-any-action: ${fpG}G ${fpP}P ${fpS}S`);
  for (const l of lines) console.log(l);
}

console.log('\nTOTALS');
console.log(`  border strokes: ${tot.strokes} — seal-marker hit ${tot.strokeMarkerHit} (${tot.strokeTipHit} via tip), fill-tap-would-work ${tot.strokeFillTapHit}, NEITHER ${tot.strokeMiss}`);
console.log(`  reopens: ${tot.reopens} — pocket-marker hit ${tot.reopenMarkerHit}`);
console.log(`  lasso erases: ${tot.erases} — stray/crossout-marker hit ${tot.eraseMarkerHit}`);
console.log(`  start-state markers matching NO human action: gaps ${tot.fpGaps}, pockets ${tot.fpPockets}, strays ${tot.fpStrays}`);
