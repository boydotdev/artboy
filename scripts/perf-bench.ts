// Old-vs-new pipeline timing on a scan-sized synthetic image. Needs the same
// reference snapshot as equiv-test.ts:
//   git show <ref>:src/lib/pipeline.ts > src/lib/pipeline_orig_tmp.ts
//   npx tsx scripts/perf-bench.ts
//   rm src/lib/pipeline_orig_tmp.ts
import * as oldP from '../src/lib/pipeline_orig_tmp';
import * as newP from '../src/lib/pipeline';
import type { Edits, Point, Stroke } from '../src/types';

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

const W = 2400;
const H = 3200; // ~7.7MP, phone-scan scale
const r = rng(42);
const gray = new Uint8ClampedArray(W * H).fill(235);
const ellipse = (cx: number, cy: number, rx: number, ry: number, thick: number) => {
  const x0 = Math.max(0, Math.floor(cx - rx * 1.2));
  const x1 = Math.min(W - 1, Math.ceil(cx + rx * 1.2));
  const y0 = Math.max(0, Math.floor(cy - ry * 1.2));
  const y1 = Math.min(H - 1, Math.ceil(cy + ry * 1.2));
  for (let y = y0; y <= y1; y++)
    for (let x = x0; x <= x1; x++) {
      const d = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
      if (Math.abs(d - 1) < thick) gray[y * W + x] = 25;
    }
};
ellipse(W / 2, H / 2, W / 3, H / 3, 0.08); // figure outline
for (let k = 0; k < 8; k++) ellipse(W * (0.25 + r() * 0.5), H * (0.25 + r() * 0.5), 60 + r() * 200, 60 + r() * 200, 0.15);
for (let k = 0; k < 300; k++) gray[Math.floor(r() * H) * W + Math.floor(r() * W)] = 15; // speckle
const src = { imageData: null as unknown as ImageData, gray, w: W, h: H };
const threshold = oldP.otsu(gray);

function stroke(): Stroke {
  const points: Point[] = [];
  let x = r() * W;
  let y = r() * H;
  for (let i = 0; i < 6; i++) {
    points.push({ x: Math.round(x), y: Math.round(y) });
    x += (r() - 0.5) * 300;
    y += (r() - 0.5) * 300;
  }
  return { points, size: 18 };
}
function poly(): Point[] {
  const cx = r() * W;
  const cy = r() * H;
  const pts: Point[] = [];
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    pts.push({ x: Math.round(cx + Math.cos(a) * 200), y: Math.round(cy + Math.sin(a) * 200) });
  }
  return pts;
}

const edits0: Edits = {
  threshold, closeRadius: 0, strokes: [], reopens: [], erases: [], cutouts: [], paints: [],
  unpaints: [], grafts: [], cropRect: null, edgeCrop: { top: 0, right: 0, bottom: 0, left: 0 },
  edgeClean: 2, despeckle: false, color: '#F26B21',
};

const pipe = new newP.MaskPipeline(src);
const t = () => performance.now();

type Step = { label: string; edits: Edits };
let e: Edits = edits0;
const steps: Step[] = [{ label: 'initial compute        ', edits: e }];
e = { ...e, strokes: [stroke()] };
steps.push({ label: 'draw stroke (infill)   ', edits: e });
e = { ...e, strokes: [...e.strokes, stroke()] };
steps.push({ label: 'draw stroke #2         ', edits: e });
e = { ...e, cutouts: [poly()] };
steps.push({ label: 'cut                    ', edits: e });
e = { ...e, reopens: [{ x: (W / 2) | 0, y: (H / 2) | 0 }] };
steps.push({ label: 'reopen tap             ', edits: e });
e = { ...e, paints: [stroke()] };
steps.push({ label: 'color brush            ', edits: e });
e = { ...e, unpaints: [stroke()] };
steps.push({ label: 'color eraser           ', edits: e });
e = { ...e, strokes: [...e.strokes, stroke()] };
steps.push({ label: 'stroke after cut       ', edits: e });
e = { ...e, erases: [poly()] };
steps.push({ label: 'erase lasso            ', edits: e });

console.log(`image ${W}x${H} (${((W * H) / 1e6).toFixed(1)}MP), threshold ${threshold}\n`);
console.log('operation                 old(ms)   new(ms)   speedup');
for (const s of steps) {
  const t0 = t();
  oldP.computeMasks(src as never, s.edits);
  const oldMs = t() - t0;
  const t1 = t();
  pipe.compute(s.edits);
  const newMs = t() - t1;
  console.log(`${s.label}  ${oldMs.toFixed(0).padStart(6)}   ${newMs.toFixed(1).padStart(7)}   ${(oldMs / newMs).toFixed(1)}x`);
}
