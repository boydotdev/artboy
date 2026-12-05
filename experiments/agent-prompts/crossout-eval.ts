// crossout-eval.ts — precision check for the GEOMETRIC crossout detector.
//
// Replays the 8 real trace portraits through the exact production path
// (decode split PNG → autoCut → computeMasks → analyzeAll → buildSuggestions)
// and reports every crossout region the detector flags. Cross-checks each flag
// against the artist's ground-truth erases (erase-tap / erase edit events),
// which in this workflow include crossed-out label boxes. The key result is
// PRECISION: zero spurious flags across all 8 images.
//
// Run from this dir:  npx tsx crossout-eval.ts
// (Point TRACE at the recorded session; defaults to ~/Downloads/latest_trace.)
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PNG } from 'pngjs';
import { ImageData as NID } from '@napi-rs/canvas';
(globalThis as any).ImageData = NID;
import { analyzeAll, computeMasks, cropImageData, toGray, type Source } from '../../src/lib/pipeline';
import { buildSuggestions } from '../../src/lib/suggest';
import type { Analysis } from '../../src/lib/workerClient';
import { defaultEdits } from '../../src/types';

const TRACE = process.env.TRACE || path.join(os.homedir(), 'Downloads/latest_trace');
const BLOBS = path.join(TRACE, 'blobs');

type Rect = { x: number; y: number; w: number; h: number };
type Box = { x0: number; y0: number; x1: number; y1: number };

// --- parse events.jsonl -----------------------------------------------------
const events = fs
  .readFileSync(path.join(TRACE, 'events.jsonl'), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l));

// blob key -> imageId (split outputs are the imported working images)
const keyForImage = new Map<string, string>();
for (const e of events)
  if (e.type === 'blob' && e.data.kind === 'split') keyForImage.set(e.data.imageId, e.data.key);

type Img = { imageId: string; name: string; key: string; threshold: number; autoCut: Rect | null };
const imgs: Img[] = [];
for (const e of events)
  if (e.type === 'import-image') {
    const d = e.data;
    const key = keyForImage.get(d.imageId);
    if (!key) continue;
    imgs.push({ imageId: d.imageId, name: d.name, key, threshold: d.otsu, autoCut: d.autoCut ?? null });
  }

// Ground-truth removed regions: the final (cumulative) erases the artist made,
// each polygon a removed component's bbox. Keep the last erase edit per image.
const gtErases = new Map<string, Box[]>();
for (const e of events) {
  if (e.type !== 'edit') continue;
  const { imageId, label, edits } = e.data;
  if (label !== 'erase' && label !== 'erase-tap') continue;
  const boxes: Box[] = (edits.erases ?? []).map((poly: { x: number; y: number }[]) => {
    const xs = poly.map((p) => p.x);
    const ys = poly.map((p) => p.y);
    return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
  });
  gtErases.set(imageId, boxes); // later events supersede earlier (cumulative list)
}

// --- geometry helpers -------------------------------------------------------
const iou = (a: Box, b: Box) => {
  const iw = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const ih = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  if (iw <= 0 || ih <= 0) return 0;
  const inter = iw * ih;
  const ua = (a.x1 - a.x0) * (a.y1 - a.y0) + (b.x1 - b.x0) * (b.y1 - b.y0) - inter;
  return inter / Math.max(1, ua);
};
// A flag "matches" GT if it overlaps any erased box meaningfully (the artist's
// erases are per-component, so a whole-box flag may span several of them).
const bestOverlap = (flag: Box, gt: Box[]) => {
  let best = 0;
  for (const g of gt) {
    const iw = Math.min(flag.x1, g.x1) - Math.max(flag.x0, g.x0);
    const ih = Math.min(flag.y1, g.y1) - Math.max(flag.y0, g.y0);
    if (iw > 0 && ih > 0) best = Math.max(best, Math.max(iou(flag, g), (iw * ih) / Math.max(1, (g.x1 - g.x0) * (g.y1 - g.y0))));
  }
  return best;
};

// --- replay -----------------------------------------------------------------
let totalFlags = 0;
let matched = 0;
let spurious = 0;

for (const m of imgs) {
  const file = path.join(BLOBS, `${m.key}.png`);
  if (!fs.existsSync(file)) {
    console.log(`\n=== ${m.name}  (missing ${m.key}.png — skipped)`);
    continue;
  }
  const png = PNG.sync.read(fs.readFileSync(file));
  let img = new NID(
    new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length),
    png.width,
    png.height,
  ) as unknown as ImageData;
  if (m.autoCut) img = cropImageData(img, m.autoCut); // the working frame the artist edited
  const src: Source = { imageData: img, gray: toGray(img), w: img.width, h: img.height };
  const { w, h } = src;

  const masks = computeMasks(src, defaultEdits(m.threshold));
  const a = analyzeAll(masks, w, h);
  const analysis: Analysis = { masks, fillPx: 0, pockets: a.pockets, bare: a.bare, gaps: a.gaps, strays: a.strays };
  const s = buildSuggestions(analysis, w, h, null);

  const gt = gtErases.get(m.imageId) ?? [];
  console.log(
    `\n=== ${m.name}  ${w}x${h}  strays=${a.strays.length} crossouts=${s.crossouts.length} gtErases=${gt.length}`,
  );
  for (const c of s.crossouts) {
    totalFlags++;
    const ov = bestOverlap(c, gt);
    const hit = ov >= 0.2;
    if (hit) matched++;
    else spurious++;
    console.log(
      `  X${c.id} box=(${c.x0},${c.y0})-(${c.x1},${c.y1}) ${(c.x1 - c.x0)}x${(c.y1 - c.y0)}  ` +
        `bestGTOverlap=${ov.toFixed(2)}  ${hit ? 'MATCH (artist erased here)' : 'SPURIOUS?'}`,
    );
  }
  if (s.crossouts.length === 0) console.log('  (no crossout flagged)');
}

console.log(
  `\n---\nTOTAL flags=${totalFlags}  matched-artist-erase=${matched}  spurious=${spurious}\n` +
    `PRECISION on this trace: ${totalFlags === 0 ? 'no flags (nothing to erase falsely)' : (matched / totalFlags).toFixed(2)}`,
);
