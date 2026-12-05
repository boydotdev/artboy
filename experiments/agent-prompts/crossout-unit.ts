// crossout-unit.ts — positive/negative geometry checks for the crossout
// detector. The real trace (see crossout-eval.ts) contains no thin-slash-over-a-
// letter-row crossout, so it can only confirm PRECISION (zero false flags).
// This constructs synthetic `strays` (the connected-component geometry the
// detector consumes) to confirm the rule actually FIRES on a struck box and
// stays silent on a plain text row and an underline.
//
// Run:  npx tsx crossout-unit.ts
import { buildSuggestions } from '../../src/lib/suggest';
import type { Analysis } from '../../src/lib/workerClient';

type Stray = { x: number; y: number; area: number; x0: number; y0: number; x1: number; y1: number };
const blob = (x0: number, y0: number, x1: number, y1: number, area?: number): Stray => ({
  x0, y0, x1, y1,
  x: Math.round((x0 + x1) / 2),
  y: Math.round((y0 + y1) / 2),
  area: area ?? (x1 - x0 + 1) * (y1 - y0 + 1),
});

// A row of 6 small letter-blobs, ~30px tall, at y100-130, spaced across x200-500.
const letters = (): Stray[] => {
  const out: Stray[] = [];
  for (let k = 0; k < 6; k++) {
    const x0 = 200 + k * 50;
    out.push(blob(x0, 100, x0 + 30, 130, 400)); // fill-ish glyph
  }
  return out;
};

const W = 700, H = 260;
const run = (strays: Stray[]) => {
  const masks = { ink: new Uint8Array(W * H), fill: new Uint8Array(W * H) };
  const analysis: Analysis = { masks, fillPx: 0, pockets: [], bare: [], gaps: [], strays };
  return buildSuggestions(analysis, W, H, null).crossouts;
};

let pass = 0, fail = 0;
const check = (name: string, got: number, want: number) => {
  const ok = got === want;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}: crossouts=${got} (want ${want})`);
  ok ? pass++ : fail++;
};

// Positive: thin DIAGONAL strike (x200-500, y95-135), avg thickness ~3px.
check('diagonal strike over letters', run([...letters(), blob(200, 95, 500, 135, 900)]).length, 1);

// Positive: thin full-width HORIZONTAL slash through the middle (y112-118).
check('horizontal slash through letters', run([...letters(), blob(200, 112, 500, 118, 1000)]).length, 1);

// Negative: plain text row, no strike → not a crossout.
check('plain text row (no strike)', run(letters()).length, 0);

// Negative: an UNDERLINE below the letters (y150-156) is off the strike band.
check('underline below letters', run([...letters(), blob(200, 150, 500, 156, 1000)]).length, 0);

// Negative: a THICK bar (a filled box edge, thickness ~40px) is not a pen stroke.
check('thick bar (not thin)', run([...letters(), blob(200, 95, 500, 135, 12000)]).length, 0);

// Negative: too few letters (3) → below the label threshold.
check('too few letters', run([...letters().slice(0, 3), blob(200, 95, 350, 135, 600)]).length, 0);

console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILURES'}  ${pass}/${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
