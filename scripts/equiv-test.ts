// Equivalence harness for pipeline optimization work: the current pipeline
// must produce BYTE-IDENTICAL masks to a reference snapshot, both as a
// one-shot and across incremental cached recomputes on one MaskPipeline.
// (Last run 2026-07-06 against the pre-MaskPipeline code: 588/588 passed.)
//
// To use: snapshot the reference implementation, run, then delete it:
//   git show <ref>:src/lib/pipeline.ts > src/lib/pipeline_orig_tmp.ts
//   npx tsx scripts/equiv-test.ts
//   rm src/lib/pipeline_orig_tmp.ts
import * as oldP from '../src/lib/pipeline_orig_tmp';
import * as newP from '../src/lib/pipeline';
import type { Edits, Point, Stroke } from '../src/types';

// Deterministic PRNG (mulberry32)
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeSource(r: () => number, w: number, h: number) {
  // Paper background with blobby dark shapes, rings (enclosed pockets),
  // hairline gaps, and speckle noise — exercises floods, close, despeckle,
  // suppressTinyLoopFill and the edge cleaners.
  const gray = new Uint8ClampedArray(w * h).fill(235);
  const ellipse = (cx: number, cy: number, rx: number, ry: number, thick: number) => {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const d = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
        if (Math.abs(d - 1) < thick) gray[y * w + x] = 20 + Math.floor(r() * 40);
      }
    }
  };
  const nRings = 2 + Math.floor(r() * 3);
  for (let k = 0; k < nRings; k++) {
    ellipse(
      w * (0.2 + r() * 0.6),
      h * (0.2 + r() * 0.6),
      10 + r() * (w / 4),
      10 + r() * (h / 4),
      0.05 + r() * 0.2,
    );
  }
  // hairline gaps: clear a few short random line segments back to paper
  for (let k = 0; k < 6; k++) {
    const x0 = Math.floor(r() * w);
    const y0 = Math.floor(r() * h);
    for (let t = 0; t < 4 + r() * 6; t++) {
      const x = x0 + t;
      if (x < w) gray[y0 * w + x] = 235;
    }
  }
  // speckles (some tiny loops for the suppressor)
  for (let k = 0; k < 40; k++) {
    const x = Math.floor(r() * w);
    const y = Math.floor(r() * h);
    gray[y * w + x] = 15;
  }
  // dark band on one edge sometimes (edge cleaner)
  if (r() < 0.5) {
    for (let y = 0; y < 2; y++) for (let x = 0; x < w; x++) gray[y * w + x] = 10;
  }
  return { imageData: null as unknown as ImageData, gray, w, h };
}

function randStroke(r: () => number, w: number, h: number): Stroke {
  const n = 2 + Math.floor(r() * 8);
  const points: Point[] = [];
  let x = r() * w;
  let y = r() * h;
  for (let i = 0; i < n; i++) {
    points.push({ x: Math.round(x), y: Math.round(y) });
    x += (r() - 0.5) * 40;
    y += (r() - 0.5) * 40;
  }
  return { points, size: 1 + Math.floor(r() * 12) };
}

function randPoly(r: () => number, w: number, h: number): Point[] {
  const cx = r() * w;
  const cy = r() * h;
  const n = 3 + Math.floor(r() * 5);
  const pts: Point[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const rad = 5 + r() * 40;
    pts.push({ x: Math.round(cx + Math.cos(a) * rad), y: Math.round(cy + Math.sin(a) * rad) });
  }
  return pts;
}

function baseEdits(threshold: number): Edits {
  return {
    threshold,
    closeRadius: 0,
    strokes: [],
    reopens: [],
    erases: [],
    cutouts: [],
    paints: [],
    unpaints: [],
    grafts: [],
    cropRect: null,
    edgeCrop: { top: 0, right: 0, bottom: 0, left: 0 },
    edgeClean: 2,
    despeckle: false,
    color: '#F26B21',
  };
}

function diffMasks(a: { ink: Uint8Array; fill: Uint8Array }, b: { ink: Uint8Array; fill: Uint8Array }) {
  let inkDiff = 0;
  let fillDiff = 0;
  for (let i = 0; i < a.ink.length; i++) {
    if (a.ink[i] !== b.ink[i]) inkDiff++;
    if (a.fill[i] !== b.fill[i]) fillDiff++;
  }
  return { inkDiff, fillDiff };
}

let failures = 0;
let checks = 0;

function check(label: string, oldM: { ink: Uint8Array; fill: Uint8Array }, newM: { ink: Uint8Array; fill: Uint8Array }) {
  checks++;
  const { inkDiff, fillDiff } = diffMasks(oldM, newM);
  if (inkDiff || fillDiff) {
    failures++;
    console.error(`FAIL ${label}: ink Δ${inkDiff}px fill Δ${fillDiff}px`);
  }
}

for (let seed = 1; seed <= 12; seed++) {
  const r = rng(seed * 7919);
  const w = 160 + Math.floor(r() * 120);
  const h = 140 + Math.floor(r() * 120);
  const src = makeSource(r, w, h);
  const threshold = oldP.otsu(src.gray);

  // A persistent staged pipeline fed an evolving edit history (as the worker
  // sees it), checked against the OLD one-shot at every step.
  const pipe = new newP.MaskPipeline(src);
  let edits = baseEdits(threshold);

  const steps: [string, (e: Edits) => Edits][] = [
    ['initial', (e) => e],
    ['stroke+', (e) => ({ ...e, strokes: [...e.strokes, randStroke(r, w, h)] })],
    ['stroke+', (e) => ({ ...e, strokes: [...e.strokes, randStroke(r, w, h)] })],
    ['reopen+', (e) => ({ ...e, reopens: [...e.reopens, { x: Math.floor(r() * w), y: Math.floor(r() * h) }] })],
    ['paint+', (e) => ({ ...e, paints: [...(e.paints ?? []), randStroke(r, w, h)] })],
    ['cutout+', (e) => ({ ...e, cutouts: [...(e.cutouts ?? []), randPoly(r, w, h)] })],
    ['stroke+', (e) => ({ ...e, strokes: [...e.strokes, randStroke(r, w, h)] })],
    ['erase+', (e) => ({ ...e, erases: [...(e.erases ?? []), randPoly(r, w, h)] })],
    ['unpaint+', (e) => ({ ...e, unpaints: [...(e.unpaints ?? []), randStroke(r, w, h)] })],
    ['despeckle', (e) => ({ ...e, despeckle: true })],
    ['closeRadius', (e) => ({ ...e, closeRadius: 1 + Math.floor(r() * 3) })],
    ['threshold', (e) => ({ ...e, threshold: Math.max(1, Math.min(254, e.threshold + Math.floor(r() * 30) - 15)) })],
    ['edgeClean', (e) => ({ ...e, edgeClean: Math.floor(r() * 4) })],
    ['reopen+', (e) => ({ ...e, reopens: [...e.reopens, { x: Math.floor(r() * w), y: Math.floor(r() * h) }] })],
    ['undo-stroke', (e) => ({ ...e, strokes: e.strokes.slice(0, -1) })],
    ['stroke+', (e) => ({ ...e, strokes: [...e.strokes, randStroke(r, w, h)] })],
  ];

  for (const [label, mutate] of steps) {
    edits = mutate(edits);
    const oldM = oldP.computeMasks(src as never, edits);
    const staged = pipe.compute(edits);
    check(`seed ${seed} staged ${label}`, oldM, staged);
    const oneShot = newP.computeMasks(src as never, edits);
    check(`seed ${seed} one-shot ${label}`, oldM, oneShot);
    // background() must match a from-scratch background of the final ink
    const bgNew = pipe.background();
    const bgOld = oldP.computeBackground(oldM.ink, w, h);
    checks++;
    let bgDiff = 0;
    for (let i = 0; i < bgNew.length; i++) if (bgNew[i] !== bgOld[i]) bgDiff++;
    if (bgDiff) {
      failures++;
      console.error(`FAIL seed ${seed} background ${label}: Δ${bgDiff}px`);
    }
  }

  // renderToImageData equivalence needs ImageData (DOM) — check the raw pixel
  // words instead via a minimal stub.
  const oldM = oldP.computeMasks(src as never, edits);
  ;(globalThis as Record<string, unknown>).ImageData = class {
    width: number;
    height: number;
    data: Uint8ClampedArray;
    constructor(w2: number, h2: number) {
      this.width = w2;
      this.height = h2;
      this.data = new Uint8ClampedArray(w2 * h2 * 4);
    }
  };
  const oldImg = oldP.renderToImageData(oldM, w, h, '#12ab5c');
  const newImg = newP.renderToImageData(oldM, w, h, '#12ab5c');
  checks++;
  let pxDiff = 0;
  for (let i = 0; i < oldImg.data.length; i++) if (oldImg.data[i] !== newImg.data[i]) pxDiff++;
  if (pxDiff) {
    failures++;
    console.error(`FAIL seed ${seed} renderToImageData: Δ${pxDiff} bytes`);
  }
}

console.log(failures ? `${failures}/${checks} checks FAILED` : `all ${checks} checks passed`);
process.exit(failures ? 1 : 0);
