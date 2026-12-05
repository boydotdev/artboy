// a-inspect.ts — render the current suggestion markers over each scan so a
// human (or agent with vision) can see what pocket/stray FPs actually sit on.
// Usage: npx tsx a-inspect.ts [slug-substring ...]
// Writes out/repro/a-<slug>-overview.png (downscaled, annotated) and per-marker
// crops out/repro/a-<slug>-P<i>.png / -S<i>.png at native resolution.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PNG } from 'pngjs';
import { createCanvas, ImageData as NID } from '@napi-rs/canvas';
(globalThis as any).ImageData = NID;
import {
  bareInkRegions, computeMasks, cropImageData, enclosedPockets,
  floatingInkComponents, gapCandidates, toGray, type Source,
} from '../../src/lib/pipeline';
import { buildSuggestions } from '../../src/lib/suggest';
import { defaultEdits } from '../../src/types';

const meta = JSON.parse(fs.readFileSync(path.join(__dirname, 'out/meta.json'), 'utf8'));
const OUT = path.join(__dirname, 'out/repro');
fs.mkdirSync(OUT, { recursive: true });
const wanted = process.argv.slice(2);

for (const m of meta) {
  if (wanted.length && !wanted.some((w) => m.slug.includes(w))) continue;
  const png = PNG.sync.read(fs.readFileSync(m.blob));
  let img = new NID(new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), png.width, png.height) as unknown as ImageData;
  if (m.cut) img = cropImageData(img, m.cut);
  const src: Source = { imageData: img, gray: toGray(img), w: img.width, h: img.height };
  const { w, h } = src;
  const area = w * h;
  const masks = computeMasks(src, defaultEdits(m.threshold));
  const bridge = Math.max(16, Math.round(Math.min(w, h) * 0.08));
  const pockets = enclosedPockets(masks, w, h, Math.max(120, Math.round(area * 0.0003)), Math.round(area * 0.1), bridge);
  const bare = bareInkRegions(masks, w, h, Math.max(8, Math.round(Math.min(w, h) * 0.015)), Math.max(400, Math.round(area * 0.001)));
  const strays = floatingInkComponents(masks, w, h, Math.max(50, Math.round(area * 0.00012)), Math.round(area * 0.05));
  let fillPx = 0; for (let i = 0; i < masks.fill.length; i++) fillPx += masks.fill[i];
  const sugg = buildSuggestions({ masks, ink: masks.ink, fill: masks.fill, fillPx, pockets, bare, gaps: [], strays } as any, w, h, null);

  // base canvas: the working image
  const cv = createCanvas(w, h);
  const cx = cv.getContext('2d');
  cx.putImageData(img as any, 0, 0);

  // human ground truth in blue
  cx.strokeStyle = '#0044ff'; cx.fillStyle = '#0044ff'; cx.lineWidth = 4;
  for (const p of (m.finalEdits.reopens ?? [])) {
    cx.beginPath(); cx.arc(p.x, p.y, 26, 0, Math.PI * 2); cx.stroke();
    cx.font = 'bold 40px sans-serif'; cx.fillText('R', p.x + 30, p.y - 20);
  }
  for (const poly of (m.finalEdits.erases ?? [])) {
    const x0 = Math.min(...poly.map((p: any) => p.x)), y0 = Math.min(...poly.map((p: any) => p.y));
    const x1 = Math.max(...poly.map((p: any) => p.x)), y1 = Math.max(...poly.map((p: any) => p.y));
    cx.strokeRect(x0, y0, x1 - x0, y1 - y0);
    cx.font = 'bold 40px sans-serif'; cx.fillText('E', x0, y0 - 8);
  }

  // pockets: red circles; strays: magenta bboxes
  cx.lineWidth = 5;
  for (const p of sugg.pockets) {
    cx.strokeStyle = '#dd0000'; cx.fillStyle = '#dd0000';
    cx.beginPath(); cx.arc(p.x, p.y, 20, 0, Math.PI * 2); cx.stroke();
    cx.font = 'bold 44px sans-serif'; cx.fillText(`P${p.id}`, p.x + 24, p.y + 14);
  }
  for (const s of sugg.strays) {
    cx.strokeStyle = '#cc00cc'; cx.fillStyle = '#cc00cc';
    cx.strokeRect(s.x0 - 4, s.y0 - 4, s.x1 - s.x0 + 8, s.y1 - s.y0 + 8);
    cx.font = 'bold 44px sans-serif'; cx.fillText(`S${s.id}`, s.x0, Math.max(40, s.y0 - 10));
  }

  // overview, downscaled to <= 1500 wide
  const scale = Math.min(1, 1500 / w);
  const ov = createCanvas(Math.round(w * scale), Math.round(h * scale));
  ov.getContext('2d').drawImage(cv, 0, 0, ov.width, ov.height);
  fs.writeFileSync(path.join(OUT, `a-${m.slug.slice(0, 20)}-overview.png`), ov.toBuffer('image/png'));

  // per-marker crops at native res (pockets + strays)
  const crop = (xc: number, yc: number, half: number, name: string) => {
    const x0 = Math.max(0, Math.round(xc - half)), y0 = Math.max(0, Math.round(yc - half));
    const cw = Math.min(w - x0, half * 2), ch = Math.min(h - y0, half * 2);
    const c = createCanvas(cw, ch);
    c.getContext('2d').drawImage(cv, x0, y0, cw, ch, 0, 0, cw, ch);
    fs.writeFileSync(path.join(OUT, name), c.toBuffer('image/png'));
  };
  for (const p of sugg.pockets) crop(p.x, p.y, 220, `a-${m.slug.slice(0, 20)}-P${p.id}.png`);
  for (const s of sugg.strays) {
    const half = Math.max(220, (s.x1 - s.x0) / 2 + 80, (s.y1 - s.y0) / 2 + 80);
    crop((s.x0 + s.x1) / 2, (s.y0 + s.y1) / 2, half, `a-${m.slug.slice(0, 20)}-S${s.id}.png`);
  }
  console.log(`${m.slug}: ${sugg.pockets.length} pockets, ${sugg.strays.length} strays -> out/repro/`);
}
