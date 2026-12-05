// Run the headless inkfill agent on ONE trace image with ONE prompt variant.
//   npx tsx run-one.ts <slug> <variantName> [maxRounds]
// Writes out/results/<variant>/<slug>.json (+ .png of the final render) and
// prints a one-line summary. Exports runOne()/helpers for run-all.ts.
import { createCanvas, ImageData as NapiImageData } from '@napi-rs/canvas';
(globalThis as any).ImageData = NapiImageData;

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PNG } from 'pngjs';
import { computeMasks, cropImageData, renderToImageData, toGray, type Masks, type Source } from '../../src/lib/pipeline';
import { defaultEdits, type Edits } from '../../src/types';
import { runAgent } from './agent-headless';
import type { Variant } from './variants-schema';

export const MODEL = 'anthropic/claude-sonnet-5';
const OUT = path.join(__dirname, 'out');

export interface MetaRec {
  slug: string;
  name: string;
  blob: string; // absolute path to full-res PNG
  w: number;
  h: number;
  threshold: number;
  actions: string[];
  finalEdits: Edits;
  startVsGtIoU: number;
}

export function loadMeta(): MetaRec[] {
  return JSON.parse(fs.readFileSync(path.join(OUT, 'meta.json'), 'utf8'));
}

// A teammate is writing variants.ts (getVariants(): Variant[]); until it
// exists, fall back to a built-in baseline-only list.
export async function loadVariants(): Promise<Variant[]> {
  try {
    const mod = await import('./variants');
    return mod.getVariants();
  } catch {
    return [{ name: 'baseline' }];
  }
}

const KEY_FILE = path.join(os.homedir(), '.config', 'inkfill-or-key');
export function loadApiKey(): string {
  if (!fs.existsSync(KEY_FILE)) {
    throw new Error(`OpenRouter key not found — put it in ${KEY_FILE} (chmod 600)`);
  }
  return fs.readFileSync(KEY_FILE, 'utf8').trim();
}

function loadSource(pngPath: string, cut?: { x: number; y: number; w: number; h: number } | null): Source {
  const png = PNG.sync.read(fs.readFileSync(pngPath));
  // A real NapiImageData (not a bare {data,width,height} object) so canvas
  // putImageData accepts it in agent-headless's renderOriginalScan.
  let img = new NapiImageData(new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), png.width, png.height) as unknown as ImageData;
  // The trace blobs are pre-cut split PNGs; the app auto-cut the divider band
  // at import. meta.json carries that cut — apply it so the agent works on
  // exactly what the human worked on (and edit coords line up with GT).
  if (cut) img = cropImageData(img, cut);
  return { imageData: img, gray: toGray(img), w: img.width, h: img.height };
}

function savePng(file: string, img: ImageData, maxSide = 1100) {
  const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
  const full = createCanvas(img.width, img.height);
  full.getContext('2d').putImageData(img as any, 0, 0);
  const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
  const c = createCanvas(w, h);
  c.getContext('2d').drawImage(full, 0, 0, w, h);
  fs.writeFileSync(file, c.toBuffer('image/png'));
}

// Fill-mask agreement over the (fill|ink) union — same metric as gt-replay.ts.
function maskIoU(a: Masks, b: Masks): number {
  let inter = 0, uni = 0;
  for (let i = 0; i < a.fill.length; i++) {
    const av = a.fill[i] | a.ink[i], bv = b.fill[i] | b.ink[i];
    inter += av & bv;
    uni += av | bv;
  }
  return uni ? inter / uni : 1;
}

// Column name for a run: bare variant for the default model, or
// "<variant>@<model-short>" for phase-2 cheap-model runs — keeps result dirs
// (and report columns) distinct per model without touching phase-1 layout.
export function columnName(variantName: string, model: string): string {
  return model === MODEL ? variantName : `${variantName}@${model.split('/').pop()}`;
}

export async function runOne(rec: MetaRec, variant: Variant, maxRounds = 8, model = MODEL) {
  const src = loadSource(rec.blob, (rec as any).cut);
  const initialEdits = defaultEdits(rec.threshold);
  const ac = new AbortController();
  const col = columnName(variant.name, model);

  const res = await runAgent({
    apiKey: loadApiKey(),
    model,
    source: src,
    initialEdits,
    log: (l) => console.log(`  [${rec.slug}/${col}] ${l}`),
    signal: ac.signal,
    maxRounds,
    systemExtra: variant.systemExtra,
    exampleParts: variant.exampleParts,
  });

  const gtMasks = computeMasks(src, rec.finalEdits);
  const finalMasks = computeMasks(src, res.edits);
  const startMasks = computeMasks(src, defaultEdits(rec.threshold));
  const iou = maskIoU(gtMasks, finalMasks);
  const iouStart = maskIoU(gtMasks, startMasks);

  const dir = path.join(OUT, 'results', col);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, rec.slug + '.json'),
    JSON.stringify(
      {
        variant: col,
        slug: rec.slug,
        name: rec.name,
        model,
        rounds: res.rounds,
        cost: res.cost,
        finished: res.finished,
        finishReason: res.finishReason,
        checklist: res.checklist,
        iou,
        iouStart,
        toolCalls: res.toolCalls,
        log: res.log,
        durationMs: res.durationMs,
        finalEdits: res.edits,
      },
      null,
      1,
    ),
  );
  savePng(path.join(dir, rec.slug + '.png'), renderToImageData(finalMasks, src.w, src.h, res.edits.color) as any);

  console.log(
    `${rec.slug} [${col}] rounds=${res.rounds} cost=$${res.cost.toFixed(4)} IoU ${iouStart.toFixed(4)}→${iou.toFixed(4)} finished=${res.finished}`,
  );
  return { ...res, iou, iouStart };
}

async function main() {
  const [slug, variantName, maxRoundsArg, modelArg] = process.argv.slice(2);
  if (!slug || !variantName) {
    console.error('usage: npx tsx run-one.ts <slug> <variantName> [maxRounds] [model]');
    process.exit(1);
  }
  const rec = loadMeta().find((r) => r.slug === slug);
  if (!rec) {
    console.error(`no meta record for slug "${slug}"`);
    process.exit(1);
  }
  const variants = await loadVariants();
  const variant = variants.find((v) => v.name === variantName);
  if (!variant) {
    console.error(`no variant "${variantName}" (have: ${variants.map((v) => v.name).join(', ')})`);
    process.exit(1);
  }
  await runOne(rec, variant, maxRoundsArg ? parseInt(maxRoundsArg, 10) : 8, modelArg || MODEL);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
