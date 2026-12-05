// Prototype: "plug the gap the way the brother does" — minimal seal strokes.
// Trace 6 showed his style: ONE thin (size-6) stroke, ~7-35px span, lip-to-lip
// across the actual leak. localSealStrokes instead lays one fat (2r+2) stroke
// over EVERY mouth the close bridged (16 at once on his one attempt → undo).
//
// minimalPlugStrokes keeps localSealStrokes' escalating-close SEARCH (find the
// radius that seals, collect the tapped region + its bridge mouths) but then:
//   1. prunes mouths to the load-bearing set (drop a mouth, re-flood; if the
//      region still seals without it, it wasn't a leak);
//   2. plugs each kept mouth with the SHORTEST ink-to-ink segment across it,
//      at the user's brush width (default 6), not 2r+2;
//   3. verifies the plugged ink actually seals; falls back to the old strokes
//      only if it doesn't.
//
// Eval: for each of the brother's 20 batch-2 border strokes, seed a tap in the
// region his stroke filled and compare his plug vs old vs new on: stroke
// count, added ink px, fill success, and distance to where he actually drew.
// Comparison crops → out/plugs/. Run: npx tsx plug-proto.ts /tmp/artboy-trace-8
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PNG } from 'pngjs';
import { ImageData as NapiImageData } from '@napi-rs/canvas';
(globalThis as any).ImageData = NapiImageData;

import {
  close, computeBackground, computeMasks, cropImageData, detectTopRuleCrop,
  localSealStrokes, minimalPlugStrokes as pipelineMinimalPlugStrokes, otsu,
  rasterizeStrokes, toGray, type Source,
} from '../../src/lib/pipeline';
const USE_PIPELINE = process.env.USE_PIPELINE === '1';
import { defaultEdits, type Edits, type Stroke } from '../../src/types';

const TRACE = process.argv[2] ?? '/tmp/artboy-trace-8';
const OUT = path.join(__dirname, 'out', 'plugs');
fs.mkdirSync(OUT, { recursive: true });

// ---------------------------------------------------------------- prototype
export const DBG: { reason?: string; r?: number; clusters?: number; kept?: number } = {};
export function minimalPlugStrokes(
  ink: Uint8Array,
  bg: Uint8Array,
  w: number,
  h: number,
  px: number,
  py: number,
  brush = 6,
): Stroke[] | null {
  px |= 0; py |= 0;
  DBG.reason = undefined; DBG.r = undefined; DBG.clusters = undefined; DBG.kept = undefined;
  if (px < 0 || py < 0 || px >= w || py >= h) return null;
  const scale = Math.max(1, Math.round(Math.min(w, h) / 800));
  const W = 90 * scale;
  const x0 = Math.max(0, px - W), y0 = Math.max(0, py - W);
  const x1 = Math.min(w - 1, px + W), y1 = Math.min(h - 1, py + W);
  const sw = x1 - x0 + 1, sh = y1 - y0 + 1;
  const sub = new Uint8Array(sw * sh);
  for (let y = 0; y < sh; y++) {
    const row = (y0 + y) * w + x0;
    sub.set(ink.subarray(row, row + sw), y * sw);
  }
  const ti = (py - y0) * sw + (px - x0);

  // Border seeds that are TRUE background in the full image.
  const borderSeeds: number[] = [];
  for (let x = 0; x < sw; x++) for (const y of [0, sh - 1]) {
    if (bg[(y0 + y) * w + (x0 + x)] === 1) borderSeeds.push(y * sw + x);
  }
  for (let y = 0; y < sh; y++) for (const x of [0, sw - 1]) {
    if (bg[(y0 + y) * w + (x0 + x)] === 1) borderSeeds.push(y * sw + x);
  }

  // Flood paper (blocked=0) from border seeds; returns true if `target` reached.
  const scratch = new Uint8Array(sw * sh);
  const leaks = (blocked: Uint8Array, target: number): boolean => {
    scratch.fill(0);
    const stack: number[] = [];
    for (const s of borderSeeds) if (blocked[s] === 0 && !scratch[s]) { scratch[s] = 1; stack.push(s); }
    while (stack.length) {
      const c = stack.pop()!;
      if (c === target) return true;
      const x = c % sw;
      if (x > 0 && blocked[c - 1] === 0 && !scratch[c - 1]) { scratch[c - 1] = 1; stack.push(c - 1); }
      if (x < sw - 1 && blocked[c + 1] === 0 && !scratch[c + 1]) { scratch[c + 1] = 1; stack.push(c + 1); }
      if (c >= sw && blocked[c - sw] === 0 && !scratch[c - sw]) { scratch[c - sw] = 1; stack.push(c - sw); }
      if (c < sw * (sh - 1) && blocked[c + sw] === 0 && !scratch[c + sw]) { scratch[c + sw] = 1; stack.push(c + sw); }
    }
    return scratch[target] === 1;
  };

  for (const r of [1, 2, 3, 4, 6, 8, 12, 16].map((v) => v * scale)) {
    const closed = close(sub, sw, sh, r);
    if (closed[ti]) return null; // close swallowed the tap point
    if (leaks(closed, ti)) continue; // try bigger radius

    // Region members at this radius (paper not reachable from border).
    const members: number[] = [];
    const mark = new Uint8Array(sw * sh);
    {
      const stack = [ti];
      mark[ti] = 1;
      while (stack.length) {
        const c = stack.pop()!;
        members.push(c);
        const x = c % sw;
        const go = (i: number) => { if (closed[i] === 0 && !scratch[i] && !mark[i]) { mark[i] = 1; stack.push(i); } };
        if (x > 0) go(c - 1);
        if (x < sw - 1) go(c + 1);
        if (c >= sw) go(c - sw);
        if (c < sw * (sh - 1)) go(c + sw);
      }
    }

    // Bridge px (close-added ink 8-adjacent to the region), clustered = mouths.
    const bmark = new Uint8Array(sw * sh); // 3 = bridge, 5 = claimed
    const bridge: number[] = [];
    for (const c of members) {
      const x = c % sw, y = (c - x) / sw;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= sw || ny >= sh) continue;
        const n = ny * sw + nx;
        if (bmark[n] === 0 && closed[n] === 1 && sub[n] === 0) { bmark[n] = 3; bridge.push(n); }
      }
    }
    const clusters: number[][] = [];
    for (const b0 of bridge) {
      if (bmark[b0] !== 3) continue;
      const cl: number[] = [];
      const stack = [b0];
      bmark[b0] = 5;
      while (stack.length) {
        const c = stack.pop()!;
        cl.push(c);
        const x = c % sw, y = (c - x) / sw;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= sw || ny >= sh) continue;
          const n = ny * sw + nx;
          if (bmark[n] === 3) { bmark[n] = 5; stack.push(n); }
        }
      }
      clusters.push(cl);
    }
    if (!clusters.length) return null;

    // A mouth anchored at the window edge is a window artifact — same bail as
    // localSealStrokes.
    for (const cl of clusters) for (const c of cl) {
      const x = c % sw, y = (c - x) / sw;
      if (x <= 2 || y <= 2 || x >= sw - 3 || y >= sh - 3) return null;
    }

    // Prune to the load-bearing set: seal test = sub + kept clusters' bridge px.
    const test = new Uint8Array(sw * sh);
    const buildTest = (keep: boolean[]) => {
      test.set(sub);
      clusters.forEach((cl, i) => { if (keep[i]) for (const c of cl) test[c] = 1; });
    };
    const keep = clusters.map(() => true);
    // Try dropping largest clusters first — they're the fat concavity bridges.
    const order = clusters.map((cl, i) => i).sort((a, b) => clusters[b].length - clusters[a].length);
    for (const i of order) {
      keep[i] = false;
      buildTest(keep);
      if (leaks(test, ti)) keep[i] = true; // it was holding back the flood
    }

    // Ink components of the window (8-connected) for lip identification.
    const comp = new Int32Array(sw * sh);
    let nc = 0;
    {
      const stack: number[] = [];
      for (let i = 0; i < sub.length; i++) {
        if (sub[i] !== 1 || comp[i]) continue;
        const id = ++nc;
        comp[i] = id;
        stack.length = 0;
        stack.push(i);
        while (stack.length) {
          const c = stack.pop()!;
          const x = c % sw, y = (c - x) / sw;
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= sw || ny >= sh) continue;
            const n = ny * sw + nx;
            if (sub[n] === 1 && !comp[n]) { comp[n] = id; stack.push(n); }
          }
        }
      }
    }

    // Per kept mouth: shortest ink-to-ink segment across it; if that doesn't
    // block the channel (wide mouth), a thin polyline along the bridge blob's
    // medial axis — the "missing outline segment" a human would draw.
    const plugs: Stroke[] = [];
    const othersBridge = (skip: number) => {
      test.set(sub);
      clusters.forEach((cl, j) => { if (keep[j] && j !== skip) for (const c of cl) test[c] = 1; });
    };
    const mouthSealed = (i: number, plug: Stroke): boolean => {
      othersBridge(i);
      const ras = rasterizeStrokes(sw, sh, [{ size: plug.size, points: plug.points.map((q) => ({ x: q.x - x0, y: q.y - y0 })) }]);
      for (let j = 0; j < test.length; j++) if (ras[j]) test[j] = 1;
      return !leaks(test, ti) && !test[ti];
    };
    // Thin polyline along the blob: bin cluster px by projection on the
    // principal axis, polyline through bin means, extended to the two
    // farthest-apart flanking-ink anchors so it lands ON the lips.
    const medialPolyline = (cl: number[], aFar: number, bFar: number, width: number): Stroke => {
      let mx = 0, my = 0;
      for (const c of cl) { mx += c % sw; my += (c / sw) | 0; }
      mx /= cl.length; my /= cl.length;
      let sxx = 0, sxy = 0, syy = 0;
      for (const c of cl) {
        const dx = (c % sw) - mx, dy = ((c / sw) | 0) - my;
        sxx += dx * dx; sxy += dx * dy; syy += dy * dy;
      }
      const t = (sxx + syy) / 2;
      const d = Math.sqrt(Math.max(0, ((sxx - syy) / 2) ** 2 + sxy * sxy));
      const l1 = t + d;
      let ex = sxy, ey = l1 - sxx;
      if (Math.abs(ex) + Math.abs(ey) < 1e-6) { ex = 1; ey = 0; }
      const el = Math.hypot(ex, ey);
      ex /= el; ey /= el;
      const BINS = 9;
      let pmin = Infinity, pmax = -Infinity;
      for (const c of cl) {
        const p = ((c % sw) - mx) * ex + (((c / sw) | 0) - my) * ey;
        pmin = Math.min(pmin, p); pmax = Math.max(pmax, p);
      }
      const spanP = Math.max(1e-6, pmax - pmin);
      const acc = Array.from({ length: BINS }, () => ({ x: 0, y: 0, n: 0 }));
      for (const c of cl) {
        const cx2 = c % sw, cy2 = (c / sw) | 0;
        const p = ((cx2 - mx) * ex + (cy2 - my) * ey - pmin) / spanP;
        const b = Math.min(BINS - 1, Math.max(0, Math.floor(p * BINS)));
        acc[b].x += cx2; acc[b].y += cy2; acc[b].n++;
      }
      const mids = acc.filter((a) => a.n > 0).map((a) => ({ x: a.x / a.n, y: a.y / a.n }));
      // order endpoints to match the polyline direction
      const aP = ((aFar % sw) - mx) * ex + (((aFar / sw) | 0) - my) * ey;
      const bP = ((bFar % sw) - mx) * ex + (((bFar / sw) | 0) - my) * ey;
      const ends = aP <= bP ? [aFar, bFar] : [bFar, aFar];
      const pts = [
        { x: ends[0] % sw, y: (ends[0] / sw) | 0 },
        ...mids,
        { x: ends[1] % sw, y: (ends[1] / sw) | 0 },
      ];
      return { size: width, points: pts.map((q) => ({ x: q.x + x0, y: q.y + y0 })) };
    };
    const segDist2 = (pxx: number, pyy: number, ax: number, ay: number, bx: number, by: number) => {
      const vx = bx - ax, vy = by - ay;
      const L2 = vx * vx + vy * vy || 1;
      let t = ((pxx - ax) * vx + (pyy - ay) * vy) / L2;
      t = Math.max(0, Math.min(1, t));
      const dx = pxx - (ax + vx * t), dy = pyy - (ay + vy * t);
      return dx * dx + dy * dy;
    };
    for (let i = 0; i < clusters.length; i++) {
      if (!keep[i]) continue;
      const cl = clusters[i];
      let ccx = 0, ccy = 0;
      for (const c of cl) { ccx += c % sw; ccy += (c / sw) | 0; }
      ccx /= cl.length; ccy /= cl.length;
      // Anchors: original ink flanking the mouth (Chebyshev ≤ 2).
      const anchors: number[] = [];
      const seen = new Set<number>();
      for (const c of cl) {
        const x = c % sw, y = (c - x) / sw;
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= sw || ny >= sh) continue;
          const n = ny * sw + nx;
          if (sub[n] === 1 && !seen.has(n)) { seen.add(n); anchors.push(n); }
        }
      }
      if (anchors.length < 2) { plugs.length = 0; DBG.reason = 'anchors<2'; break; }
      const step = anchors.length > 400 ? Math.ceil(anchors.length / 400) : 1;
      let best: [number, number] | null = null;
      let bestD = Infinity;
      let bestAny: [number, number] | null = null;
      let bestAnyD = -1;
      for (let p = 0; p < anchors.length; p += step) {
        const pxx = anchors[p] % sw, pyy = (anchors[p] / sw) | 0;
        for (let q = p + step; q < anchors.length; q += step) {
          const qxx = anchors[q] % sw, qyy = (anchors[q] / sw) | 0;
          const d = (pxx - qxx) ** 2 + (pyy - qyy) ** 2;
          if (d > bestAnyD) { bestAnyD = d; bestAny = [anchors[p], anchors[q]]; }
          if (d >= bestD) continue;
          // Must actually cross the mouth: segment passes near its centroid
          // and the two ends are on opposite lips (different components, or —
          // when the outline loops around — simply not near-neighbours).
          if (comp[anchors[p]] === comp[anchors[q]] && d < 9) continue;
          if (segDist2(ccx, ccy, pxx, pyy, qxx, qyy) > Math.max(9, r * r)) continue;
          if (comp[anchors[p]] === comp[anchors[q]]) {
            // same component: require the straight segment to cross paper
            let paper = 0;
            const steps = Math.ceil(Math.sqrt(d));
            for (let s = 1; s < steps; s++) {
              const t = s / steps;
              const ix = Math.round(pxx + (qxx - pxx) * t), iy = Math.round(pyy + (qyy - pyy) * t);
              if (sub[iy * sw + ix] === 0) paper++;
            }
            if (paper < 2) continue;
          }
          bestD = d;
          best = [anchors[p], anchors[q]];
        }
      }
      if (!bestAny) { plugs.length = 0; DBG.reason = 'no-pick'; break; }
      const candidates: Stroke[] = [];
      if (best) {
        candidates.push({
          size: brush,
          points: [
            { x: (best[0] % sw) + x0, y: ((best[0] / sw) | 0) + y0 },
            { x: (best[1] % sw) + x0, y: ((best[1] / sw) | 0) + y0 },
          ],
        });
      }
      candidates.push(medialPolyline(cl, bestAny[0], bestAny[1], brush));
      candidates.push(medialPolyline(cl, bestAny[0], bestAny[1], Math.max(3, 2 * r + 2)));
      let placed = false;
      for (const cand of candidates) {
        if (mouthSealed(i, cand)) { plugs.push(cand); placed = true; break; }
      }
      if (!placed) { plugs.length = 0; DBG.reason = 'mouth-unpluggable'; break; }
    }
    DBG.r = r;
    DBG.clusters = clusters.length;
    DBG.kept = keep.filter(Boolean).length;
    if (!plugs.length) break; // fall back below

    // Final verification with ALL plugs together at their own widths (the
    // per-mouth checks used the other mouths' close-bridge material). If the
    // ensemble doesn't seal, widen everything once; then fall back.
    for (const mul of [1, 2]) {
      const local = plugs.map((s) => ({ size: s.size * mul, points: s.points.map((q) => ({ x: q.x - x0, y: q.y - y0 })) }));
      const ras = rasterizeStrokes(sw, sh, local);
      test.set(sub);
      for (let i = 0; i < test.length; i++) if (ras[i]) test[i] = 1;
      if (!leaks(test, ti) && !test[ti]) {
        return plugs.map((s) => ({ ...s, size: s.size * mul }));
      }
      DBG.reason = test[ti] ? `plug-covers-seed@x${mul}` : `unsealed@x${mul}`;
    }
    break;
  }
  // Fallback: the current behaviour.
  return localSealStrokes(ink, bg, w, h, px, py);
}

// -------------------------------------------------------------------- eval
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

function loadWorkingSource(pngPath: string): Source {
  const png = PNG.sync.read(fs.readFileSync(pngPath));
  let img = new NapiImageData(new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), png.width, png.height) as unknown as ImageData;
  let gray = toGray(img);
  const rule = detectTopRuleCrop(gray, img.width, img.height, otsu(gray));
  if (rule) { img = cropImageData(img, rule); gray = toGray(img); }
  return { imageData: img, gray, w: img.width, h: img.height };
}

const addedInkPx = (strokes: Stroke[], ink: Uint8Array, w: number, h: number) => {
  const ras = rasterizeStrokes(w, h, strokes);
  let n = 0;
  for (let i = 0; i < ras.length; i++) if (ras[i] && !ink[i]) n++;
  return n;
};

function saveCrop(file: string, src: Source, ink: Uint8Array, his: Stroke, mine: Stroke[] | null, old: Stroke[] | null, cx: number, cy: number) {
  const { w, h } = src;
  const R = 220;
  const x0 = Math.max(0, cx - R), y0 = Math.max(0, cy - R);
  const x1 = Math.min(w, cx + R), y1 = Math.min(h, cy + R);
  const cw = x1 - x0, ch = y1 - y0;
  const png = new PNG({ width: cw, height: ch });
  const put = (x: number, y: number, r: number, g: number, b: number) => {
    if (x < x0 || y < y0 || x >= x1 || y >= y1) return;
    const o = ((y - y0) * cw + (x - x0)) * 4;
    png.data[o] = r; png.data[o + 1] = g; png.data[o + 2] = b; png.data[o + 3] = 255;
  };
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const v = ink[y * w + x] ? 90 : 250;
    put(x, y, v, v, v);
  }
  const drawStrokes = (ss: Stroke[], r: number, g: number, b: number) => {
    const ras = rasterizeStrokes(w, h, ss);
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (ras[y * w + x]) put(x, y, r, g, b);
  };
  if (old?.length) drawStrokes(old, 240, 120, 120);
  if (mine?.length) drawStrokes(mine, 40, 170, 60);
  drawStrokes([his], 70, 110, 230);
  fs.writeFileSync(file, PNG.sync.write(png));
}

(async () => {
  const tot = { n: 0, newOk: 0, newFallback: 0, hisPx: 0, newPx: 0, oldPx: 0, newStrokes: 0, oldStrokes: 0, near: 0 };
  for (const rec of imgs.values()) {
    if (!rec.blob || !rec.edits.length) continue;
    const src = loadWorkingSource(path.join(TRACE, 'blobs', rec.blob + '.png'));
    const { w, h } = src;
    let prev: Edits = defaultEdits(rec.edits[0].edits.threshold);
    let k = 0;
    for (const { label, edits: cur } of rec.edits) {
      if (label === 'stroke' && cur.strokes.length > prev.strokes.length) {
        for (const st of cur.strokes.slice(prev.strokes.length)) {
          const pm = computeMasks(src, prev);
          const bg = computeBackground(pm.ink, w, h);
          const nm = computeMasks(src, cur);
          // Seed: nearest newly-filled px to the new-fill centroid.
          let cx = 0, cy = 0, n = 0;
          for (let i = 0; i < nm.fill.length; i++) if (nm.fill[i] && !pm.fill[i] && !nm.ink[i]) { cx += i % w; cy += (i / w) | 0; n++; }
          if (n < 200) { continue; } // stroke that didn't change fill (cosmetic line) — no tap equivalent
          cx = Math.round(cx / n); cy = Math.round(cy / n);
          let ti = cy * w + cx;
          if (!(nm.fill[ti] && !pm.fill[ti] && !nm.ink[ti])) {
            let bd = Infinity;
            for (let i = 0; i < nm.fill.length; i += 5) {
              if (nm.fill[i] && !pm.fill[i] && !nm.ink[i]) {
                const d = ((i % w) - cx) ** 2 + ((((i / w) | 0)) - cy) ** 2;
                if (d < bd) { bd = d; ti = i; }
              }
            }
          }
          const sx = ti % w, sy = (ti / w) | 0;
          const t0 = Date.now();
          const mine = (USE_PIPELINE ? pipelineMinimalPlugStrokes : minimalPlugStrokes)(pm.ink, bg, w, h, sx, sy, 6);
          const tMine = Date.now() - t0;
          const old = localSealStrokes(pm.ink, bg, w, h, sx, sy);
          // Success: appending the plugs to prev fills the seed.
          let ok = false;
          if (mine?.length) {
            const after = computeMasks(src, { ...prev, strokes: [...prev.strokes, ...mine] });
            ok = !!after.fill[ti] || !!after.ink[ti];
          }
          const fallback = !!mine && !!old && JSON.stringify(mine) === JSON.stringify(old);
          const hisPx = addedInkPx([st], pm.ink, w, h);
          const minePx = mine ? addedInkPx(mine, pm.ink, w, h) : 0;
          const oldPx = old ? addedInkPx(old, pm.ink, w, h) : 0;
          // proximity of our plugs to his stroke
          let near = Infinity;
          for (const s of mine ?? []) for (const q of s.points) for (const p of st.points) {
            near = Math.min(near, Math.hypot(q.x - p.x, q.y - p.y));
          }
          tot.n++;
          if (ok) tot.newOk++;
          if (fallback) tot.newFallback++;
          tot.hisPx += hisPx; tot.newPx += minePx; tot.oldPx += oldPx;
          tot.newStrokes += mine?.length ?? 0; tot.oldStrokes += old?.length ?? 0;
          if (near < 60) tot.near++;
          const slug = rec.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 20);
          saveCrop(path.join(OUT, `${slug}-${k}.png`), src, pm.ink, st, mine, old, sx, sy);
          console.log(
            `${rec.name.slice(0, 18).padEnd(18)} #${k} seed(${sx},${sy}) his:${String(hisPx).padStart(5)}px | new:${mine ? `${mine.length}str/${minePx}px${fallback ? ' FALLBACK' : ''}` : 'null'} ${ok ? 'FILLS' : 'no-fill'} d=${near === Infinity ? '-' : Math.round(near)} ${tMine}ms | old:${old ? `${old.length}str/${oldPx}px` : 'null'} | dbg:${JSON.stringify(DBG)}`,
          );
          k++;
        }
      }
      prev = cur;
    }
  }
  console.log('\nTOTALS');
  console.log(`  sites: ${tot.n}  new-fills: ${tot.newOk}  fallback-to-old: ${tot.newFallback}  plug-near-his(<60px): ${tot.near}`);
  console.log(`  added ink px — his: ${tot.hisPx}  new: ${tot.newPx}  old: ${tot.oldPx}`);
  console.log(`  strokes — new: ${tot.newStrokes}  old: ${tot.oldStrokes}`);
  console.log(`  crops in ${OUT}`);
})();
