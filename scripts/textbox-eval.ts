// Text-box removal eval: run removeTextBoxes over a folder of finished runner
// PNGs and write a review sheet (left = input, right = output with removed
// pixels tinted red on a checkerboard) plus a per-image feature dump.
//   NODE_PATH=experiments/agent-prompts/node_modules \
//     bun scripts/textbox-eval.ts <png-dir> <out-dir> [--all-candidates]
// Needs pngjs resolvable (an experiments/agent-prompts dependency). The 18
// recorded runner exports live in experiments/agent-prompts/out/gt.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PNG } from 'pngjs';
import { removeTextBoxes } from '../src/lib/textBoxes';

const [dir, out] = process.argv.slice(2);
const showAll = process.argv.includes('--all-candidates');
fs.mkdirSync(path.join(out, 'raw'), { recursive: true });
const files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.png')).sort();
let found = 0;
for (const f of files) {
  const png = PNG.sync.read(fs.readFileSync(path.join(dir, f)));
  const { width: w, height: h } = png;
  const src = new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length);
  const t0 = performance.now();
  const { data, result } = removeTextBoxes(src, w, h);
  const ms = performance.now() - t0;
  if (result.boxes.length) found++;
  console.log(`${f.padEnd(36)} ${w}x${h} boxes=${result.boxes.length} removed=${result.removedPx} reach=${result.reach} ${ms.toFixed(0)}ms`);
  const list = showAll ? result.candidates : result.boxes;
  for (const c of list) {
    console.log(`   ${c.isBox ? 'BOX' : '   '} L${c.label} [${c.x0},${c.y0}-${c.x1},${c.y1}] area=${c.filledArea} frac=${c.areaFrac.toFixed(4)} conv=${c.convexity.toFixed(2)} rect=${c.rectFill.toFixed(2)} letters=${c.letters} holeInk=${c.holeInk.toFixed(2)}`);
  }
  // Side-by-side review image.
  const sheet = new PNG({ width: w * 2, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const checker = ((x >> 4) + (y >> 4)) & 1 ? 255 : 225;
      for (const [side, buf] of [[0, src], [1, data]] as const) {
        const o = (y * w * 2 + x + side * w) * 4;
        const a = buf[i + 3] / 255;
        let r = buf[i] * a + checker * (1 - a);
        let g = buf[i + 1] * a + checker * (1 - a);
        let b = buf[i + 2] * a + checker * (1 - a);
        if (side === 1 && src[i + 3] >= 128 && data[i + 3] < 128) { r = 255; g = 120; b = 120; }
        sheet.data[o] = r; sheet.data[o + 1] = g; sheet.data[o + 2] = b; sheet.data[o + 3] = 255;
      }
    }
  }
  fs.writeFileSync(path.join(out, f), PNG.sync.write(sheet));
  const raw = new PNG({ width: w, height: h });
  raw.data.set(data);
  fs.writeFileSync(path.join(out, 'raw', f), PNG.sync.write(raw));
}
console.log(`\n${found}/${files.length} images had a box removed`);
