// Rendering-strategy experiments for VLM region judgment on RAW detector
// candidates (enclosedPockets / floatingInkComponents — NOT buildSuggestions).
//
//   S1   zoom crop, candidate marked by contour, yes/no question
//   S1g  strays only: same as S1 but cropped from the ORIGINAL grayscale scan
//   S2   S1 + full-image thumbnail inset with a red locator box
//   S3   counterfactual A/B: CURRENT vs FIXED crops side by side, difference
//        stated in the prompt, fixed side randomized (deterministic hash)
//
// Usage:
//   npx tsx c-strategies.ts --strategy S1 [--model google/gemma-3-27b-it] [--dry] [--only slug] [--limit N]
//   npx tsx c-strategies.ts --score            # re-score all cached verdicts
//
// Composites saved under out/vlm-strategies/<strategy>/<slug>-<type><id>.png
// Verdicts cached in out/vlm-strategies/<strategy>/verdicts-<model>.json (resumable).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PNG } from 'pngjs';
import { createCanvas, ImageData as NID, type Canvas } from '@napi-rs/canvas';
(globalThis as any).ImageData = NID;
import {
  computeMasks, cropImageData, enclosedPockets, floatingInkComponents,
  renderToImageData, toGray, type Source,
} from '../../src/lib/pipeline';
import { defaultEdits } from '../../src/types';

const KEY = fs.readFileSync(process.env.HOME + '/.config/inkfill-or-key', 'utf8').trim();
const args = process.argv.slice(2);
const opt = (name: string, dflt?: string) => {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : dflt;
};
const has = (name: string) => args.includes('--' + name);
const STRATEGY = (opt('strategy', 'S1') as 'S1' | 'S1g' | 'S2' | 'S3');
const MODEL = opt('model', 'google/gemma-3-27b-it')!;
const DRY = has('dry');
const SCORE_ONLY = has('score');
const ONLY = opt('only');
const TYPE = opt('type'); // pocket | stray | undefined (both)
const LIMIT = opt('limit') ? parseInt(opt('limit')!, 10) : Infinity;
const ORANGE = '#F26B21';
const meta = JSON.parse(fs.readFileSync('out/meta.json', 'utf8'));

// ---------- candidate + GT extraction (mirrors triage-vlm.ts / detector-eval) ----------

interface Cand {
  key: string; // slug-pocket3 / slug-stray0
  slug: string;
  type: 'pocket' | 'stray';
  id: number;
  x: number; y: number; // representative pixel
  bbox: { x0: number; y0: number; x1: number; y1: number };
  members: number[]; // full-image pixel indices of the candidate component
  trapped: number[]; // stray only: fill pixels trapped inside the mark (for surgery)
  gt: boolean; // true = GT says ACT (reopen / erase)
}

interface Img {
  slug: string;
  w: number; h: number;
  full: Canvas; // full-res render on transparent bg
  fullScan: Canvas; // original grayscale scan pixels (for S1g)
  cands: Cand[];
}

function loadImage(m: any): Img {
  const png = PNG.sync.read(fs.readFileSync(m.blob));
  let img = new NID(new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), png.width, png.height) as unknown as ImageData;
  if (m.cut) img = cropImageData(img, m.cut);
  const src: Source = { imageData: img, gray: toGray(img), w: img.width, h: img.height };
  const { w, h } = src; const area = w * h;
  const masks = computeMasks(src, defaultEdits(m.threshold));
  const bridge = Math.max(16, Math.round(Math.min(w, h) * 0.08));
  const pockets = enclosedPockets(masks, w, h, Math.max(120, Math.round(area * 0.0003)), Math.round(area * 0.1), bridge);
  const strays = floatingInkComponents(masks, w, h, Math.max(50, Math.round(area * 0.00012)), Math.round(area * 0.05));

  // fill components (4-connected) for pocket GT matching + stray surgery
  const comp = new Int32Array(w * h); let nc = 0; const stack: number[] = [];
  const cb: { x0: number; y0: number; x1: number; y1: number }[] = [{ x0: 0, y0: 0, x1: 0, y1: 0 }]; // 1-based
  for (let i = 0; i < masks.fill.length; i++) {
    if (masks.fill[i] !== 1 || comp[i]) continue;
    const id = ++nc; comp[i] = id; stack.length = 0; stack.push(i);
    const bb = { x0: w, y0: h, x1: -1, y1: -1 }; cb.push(bb);
    while (stack.length) {
      const cc = stack.pop()!; const x = cc % w; const y = (cc - x) / w;
      if (x < bb.x0) bb.x0 = x; if (x > bb.x1) bb.x1 = x;
      if (y < bb.y0) bb.y0 = y; if (y > bb.y1) bb.y1 = y;
      for (const n of [cc - 1, cc + 1, cc - w, cc + w]) {
        if (n < 0 || n >= comp.length) continue;
        if ((n === cc - 1 && x === 0) || (n === cc + 1 && x === w - 1)) continue;
        if (masks.fill[n] === 1 && !comp[n]) { comp[n] = id; stack.push(n); }
      }
    }
  }
  const compAt = (x: number, y: number) => (x >= 0 && y >= 0 && x < w && y < h ? comp[y * w + x] : 0);
  const e = m.finalEdits;
  const reopenComps = new Set((e.reopens ?? []).map((p: any) => compAt(Math.round(p.x), Math.round(p.y))).filter((cc: number) => cc > 0));
  const eb = (e.erases ?? []).map((poly: any) => ({
    x0: Math.min(...poly.map((p: any) => p.x)), y0: Math.min(...poly.map((p: any) => p.y)),
    x1: Math.max(...poly.map((p: any) => p.x)), y1: Math.max(...poly.map((p: any) => p.y)),
  }));
  const ov = (a: any, b: any) => Math.min(a.x1, b.x1) > Math.max(a.x0, b.x0) && Math.min(a.y1, b.y1) > Math.max(a.y0, b.y0);

  // flood helpers to recover the candidate's own pixels
  const floodPocket = (sx: number, sy: number) => {
    const isP = (i: number) => masks.fill[i] === 1 && masks.ink[i] === 0;
    const start = sy * w + sx;
    const members: number[] = []; const seen = new Set<number>();
    const bb = { x0: w, y0: h, x1: -1, y1: -1 };
    if (!isP(start)) return { members, bb };
    const st = [start]; seen.add(start);
    while (st.length) {
      const cc = st.pop()!; members.push(cc);
      const x = cc % w; const y = (cc - x) / w;
      if (x < bb.x0) bb.x0 = x; if (x > bb.x1) bb.x1 = x;
      if (y < bb.y0) bb.y0 = y; if (y > bb.y1) bb.y1 = y;
      for (const n of [cc - 1, cc + 1, cc - w, cc + w]) {
        if (n < 0 || n >= comp.length) continue;
        if ((n === cc - 1 && x === 0) || (n === cc + 1 && x === w - 1)) continue;
        if (isP(n) && !seen.has(n)) { seen.add(n); st.push(n); }
      }
    }
    return { members, bb };
  };
  const floodStray = (sx: number, sy: number) => {
    const start = sy * w + sx;
    const members: number[] = []; const seen = new Set<number>();
    if (masks.ink[start] !== 1) return members;
    const st = [start]; seen.add(start);
    while (st.length) {
      const cc = st.pop()!; members.push(cc);
      const x = cc % w; const y = (cc - x) / w;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy; if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx; if (nx < 0 || nx >= w) continue;
          const n = ny * w + nx;
          if (masks.ink[n] === 1 && !seen.has(n)) { seen.add(n); st.push(n); }
        }
      }
    }
    return members;
  };

  const cands: Cand[] = [];
  pockets.forEach((p, idx) => {
    const { members, bb } = floodPocket(p.x, p.y);
    cands.push({
      key: `${m.slug}-pocket${idx}`, slug: m.slug, type: 'pocket', id: idx,
      x: p.x, y: p.y, bbox: bb, members, trapped: [],
      gt: reopenComps.has(compAt(p.x, p.y)),
    });
  });
  strays.forEach((s, idx) => {
    const members = floodStray(s.x, s.y);
    // fill components fully inside the padded stray bbox = orange trapped by the mark
    const pad = 6;
    const pb = { x0: s.x0 - pad, y0: s.y0 - pad, x1: s.x1 + pad, y1: s.y1 + pad };
    const idsIn = new Set<number>();
    for (let y = Math.max(0, pb.y0); y <= Math.min(h - 1, pb.y1); y++)
      for (let x = Math.max(0, pb.x0); x <= Math.min(w - 1, pb.x1); x++) {
        const cid = comp[y * w + x];
        if (cid) idsIn.add(cid);
      }
    const trappedIds = new Set<number>();
    for (const cid of idsIn) {
      const b = cb[cid];
      if (b.x0 >= pb.x0 && b.y0 >= pb.y0 && b.x1 <= pb.x1 && b.y1 <= pb.y1) trappedIds.add(cid);
    }
    const trapped: number[] = [];
    if (trappedIds.size) {
      for (let y = Math.max(0, pb.y0); y <= Math.min(h - 1, pb.y1); y++)
        for (let x = Math.max(0, pb.x0); x <= Math.min(w - 1, pb.x1); x++) {
          const i = y * w + x;
          if (trappedIds.has(comp[i])) trapped.push(i);
        }
    }
    cands.push({
      key: `${m.slug}-stray${idx}`, slug: m.slug, type: 'stray', id: idx,
      x: s.x, y: s.y, bbox: { x0: s.x0, y0: s.y0, x1: s.x1, y1: s.y1 }, members, trapped,
      gt: eb.some((b: any) => ov({ x0: s.x0, y0: s.y0, x1: s.x1, y1: s.y1 }, b)),
    });
  });

  const full = createCanvas(w, h);
  full.getContext('2d').putImageData(renderToImageData(masks, w, h, ORANGE) as any, 0, 0);
  const fullScan = createCanvas(w, h);
  fullScan.getContext('2d').putImageData(img as any, 0, 0);
  return { slug: m.slug, w, h, full, fullScan, cands };
}

// ---------- rendering ----------

// Chebyshev dilation via two prefix-sum passes. mask: Uint8Array(wW*wH).
function dilate(mask: Uint8Array, wW: number, wH: number, r: number): Uint8Array {
  if (r <= 0) return mask.slice();
  const tmp = new Uint8Array(mask.length);
  for (let y = 0; y < wH; y++) {
    const row = y * wW;
    const pre = new Int32Array(wW + 1);
    for (let x = 0; x < wW; x++) pre[x + 1] = pre[x] + mask[row + x];
    for (let x = 0; x < wW; x++) {
      const a = Math.max(0, x - r); const b = Math.min(wW - 1, x + r);
      tmp[row + x] = pre[b + 1] - pre[a] > 0 ? 1 : 0;
    }
  }
  const out = new Uint8Array(mask.length);
  const pre = new Int32Array(wH + 1);
  for (let x = 0; x < wW; x++) {
    for (let y = 0; y < wH; y++) pre[y + 1] = pre[y] + tmp[y * wW + x];
    for (let y = 0; y < wH; y++) {
      const a = Math.max(0, y - r); const b = Math.min(wH - 1, y + r);
      out[y * wW + x] = pre[b + 1] - pre[a] > 0 ? 1 : 0;
    }
  }
  return out;
}

interface Win { x0: number; y0: number; wW: number; wH: number }

function windowFor(c: Cand, w: number, h: number): Win {
  const bw = c.bbox.x1 - c.bbox.x0 + 1;
  const bh = c.bbox.y1 - c.bbox.y0 + 1;
  const side = Math.max(320, 3 * Math.max(bw, bh));
  const wW = Math.min(side, w);
  const wH = Math.min(side, h);
  const cx = (c.bbox.x0 + c.bbox.x1) / 2;
  const cy = (c.bbox.y0 + c.bbox.y1) / 2;
  const x0 = Math.max(0, Math.min(w - wW, Math.round(cx - wW / 2)));
  const y0 = Math.max(0, Math.min(h - wH, Math.round(cy - wH / 2)));
  return { x0, y0, wW, wH };
}

// Native-res crop of the render (or original scan) on white.
function cropCanvas(img: Img, win: Win, source: 'render' | 'scan' = 'render'): Canvas {
  const c = createCanvas(win.wW, win.wH);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, win.wW, win.wH);
  ctx.drawImage(source === 'scan' ? img.fullScan : img.full, win.x0, win.y0, win.wW, win.wH, 0, 0, win.wW, win.wH);
  return c;
}

function memberMask(members: number[], win: Win, imgW: number): Uint8Array {
  const m = new Uint8Array(win.wW * win.wH);
  for (const i of members) {
    const x = i % imgW; const y = (i - x) / imgW;
    const wx = x - win.x0; const wy = y - win.y0;
    if (wx >= 0 && wy >= 0 && wx < win.wW && wy < win.wH) m[wy * win.wW + wx] = 1;
  }
  return m;
}

// Overlay the candidate marking: contour ring only (no area tint — tinting
// would recolor the very pixels being judged). Ring sits just OUTSIDE the
// component, sized so it survives the rescale.
function overlayMark(crop: Canvas, mask: Uint8Array, win: Win, kind: 'pocket' | 'stray') {
  const fscale = Math.min(1, 512 / Math.max(win.wW, win.wH));
  const ringPx = Math.max(2, Math.ceil(2.5 / fscale));
  const gap = Math.max(1, Math.ceil(1.5 / fscale));
  const outer = dilate(mask, win.wW, win.wH, gap + ringPx);
  const inner = dilate(mask, win.wW, win.wH, gap);
  const od = new NID(new Uint8ClampedArray(win.wW * win.wH * 4), win.wW, win.wH);
  const d = od.data;
  const [rr, gg, bb] = kind === 'pocket' ? [224, 0, 224] : [230, 20, 20];
  for (let i = 0; i < mask.length; i++) {
    if (outer[i] && !inner[i]) {
      const j = i * 4;
      d[j] = rr; d[j + 1] = gg; d[j + 2] = bb; d[j + 3] = 255;
    }
  }
  const oc = createCanvas(win.wW, win.wH);
  oc.getContext('2d').putImageData(od as any, 0, 0);
  crop.getContext('2d').drawImage(oc, 0, 0);
}

// Rescale for the vision encoder: downscale big windows to <=maxSide; upscale
// tiny windows 2x nearest-neighbor so 1-2px linework survives encoding.
function rescale(c: Canvas, maxSide: number): Canvas {
  const big = Math.max(c.width, c.height);
  let s = 1;
  if (big > maxSide) s = maxSide / big;
  else if (big <= 340) s = 2;
  if (s === 1) return c;
  const out = createCanvas(Math.round(c.width * s), Math.round(c.height * s));
  const ctx = out.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, out.width, out.height);
  ctx.imageSmoothingEnabled = s < 1; (ctx as any).imageSmoothingQuality = 'high';
  ctx.drawImage(c, 0, 0, out.width, out.height);
  return out;
}

// S2: paste a global thumbnail with a red locator box into the corner
// farthest from the candidate.
function addInset(final: Canvas, img: Img, win: Win, c: Cand) {
  const ts = 200 / Math.max(img.w, img.h);
  const tw = Math.max(1, Math.round(img.w * ts));
  const th = Math.max(1, Math.round(img.h * ts));
  const thumb = createCanvas(tw + 4, th + 4);
  const tc = thumb.getContext('2d');
  tc.fillStyle = '#fff'; tc.fillRect(0, 0, thumb.width, thumb.height);
  tc.strokeStyle = '#888'; tc.lineWidth = 2; tc.strokeRect(1, 1, thumb.width - 2, thumb.height - 2);
  tc.drawImage(img.full, 2, 2, tw, th);
  tc.strokeStyle = '#e01414'; tc.lineWidth = 3;
  tc.strokeRect(2 + win.x0 * ts, 2 + win.y0 * ts, Math.max(6, win.wW * ts), Math.max(6, win.wH * ts));
  // candidate center in final-canvas coords
  const fsc = final.width / win.wW;
  const cx = ((c.bbox.x0 + c.bbox.x1) / 2 - win.x0) * fsc;
  const cy = ((c.bbox.y0 + c.bbox.y1) / 2 - win.y0) * fsc;
  const corners = [
    { x: 0, y: 0 }, { x: final.width - thumb.width, y: 0 },
    { x: 0, y: final.height - thumb.height }, { x: final.width - thumb.width, y: final.height - thumb.height },
  ];
  let best = corners[0]; let bd = -1;
  for (const k of corners) {
    const d = Math.hypot(k.x + thumb.width / 2 - cx, k.y + thumb.height / 2 - cy);
    if (d > bd) { bd = d; best = k; }
  }
  final.getContext('2d').drawImage(thumb, best.x, best.y);
}

// S3: surgery — return a copy of the crop with the candidate healed.
function fixedCrop(img: Img, c: Cand, win: Win): Canvas {
  const crop = cropCanvas(img, win);
  const ctx = crop.getContext('2d');
  const id = ctx.getImageData(0, 0, win.wW, win.wH);
  const d = id.data;
  const white = (i: number) => {
    const x = i % img.w; const y = (i - x) / img.w;
    const wx = x - win.x0; const wy = y - win.y0;
    if (wx >= 0 && wy >= 0 && wx < win.wW && wy < win.wH) {
      const j = (wy * win.wW + wx) * 4;
      d[j] = 255; d[j + 1] = 255; d[j + 2] = 255; d[j + 3] = 255;
    }
  };
  for (const i of c.members) white(i);
  if (c.type === 'stray') for (const i of c.trapped) white(i);
  ctx.putImageData(id, 0, 0);
  return crop;
}

function sideBySide(a: Canvas, b: Canvas): Canvas {
  const header = 28; const divider = 10;
  const out = createCanvas(a.width + b.width + divider, Math.max(a.height, b.height) + header);
  const ctx = out.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, out.width, out.height);
  ctx.fillStyle = '#c8c8c8'; ctx.fillRect(a.width, 0, divider, out.height);
  ctx.drawImage(a, 0, header); ctx.drawImage(b, a.width + divider, header);
  ctx.fillStyle = '#000'; ctx.font = 'bold 20px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText('A', a.width / 2, header / 2);
  ctx.fillText('B', a.width + divider + b.width / 2, header / 2);
  return out;
}

// deterministic hash for A/B side assignment
function hashKey(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

// ---------- prompts ----------

const P_S1_POCKET = `This is a zoomed-in crop of a scanned ink portrait that was auto-converted to line art: black ink lines, the figure filled solid orange, white background. The area tinted and outlined in MAGENTA is an enclosed orange pocket that MIGHT actually be background trapped inside the linework (like the wedge between a bent arm and the torso, or the space between two legs). It should stay orange if it is part of the figure's interior, shading, clothing, or a label box. Should the magenta-marked area be cleared to white background? Answer with exactly one word: YES (clear it to background) or NO (keep it orange).`;

const P_S1_STRAY = `This is a zoomed-in crop of a scanned ink portrait that was auto-converted to line art: black ink lines, the figure filled solid orange, white background. The mark inside the RED outline is a candidate stray. Unwanted strays are things like leftover ruled-line fragments, crossed-out scribbles, or smudges. NOTE: the artist always keeps hand-written dates and signatures (small handwriting), and all linework that belongs to the figure or its label. Is the red-outlined mark an unwanted stray that should be deleted? Answer with exactly one word: YES (delete it) or NO (keep it).`;

const P_S1G_STRAY = `This is a zoomed-in crop of an ORIGINAL scanned ink drawing (pencil/ink on paper, before any digital cleanup). The mark inside the RED outline is a candidate stray that a cleanup tool might delete. Unwanted strays are things like leftover ruled-line fragments, crossed-out scribbles, or smudges. NOTE: the artist always keeps hand-written dates and signatures (small handwriting), and all linework that belongs to the figure or its label. Is the red-outlined mark an unwanted stray that should be deleted? Answer with exactly one word: YES (delete it) or NO (keep it).`;

const P_S2_SUFFIX = ` The small inset image with the grey border shows the ENTIRE artwork, with a red box marking where this crop is located — use it for context about what part of the composition you are looking at.`;

// S3: state the difference explicitly (VLMs are bad at spotting small diffs,
// good at choosing between stated alternatives). cur/fix name the sides.
function s3Prompt(type: 'pocket' | 'stray', curSide: string, fixSide: string): string {
  if (type === 'pocket') {
    return `A and B are two versions of the SAME crop from a scanned ink portrait converted to line art (black ink lines, figure filled solid orange, white background). They differ in exactly one region — the one outlined in MAGENTA: in version ${curSide} it is filled orange, in version ${fixSide} it has been cleared to white background. Trapped background spaces (e.g. the wedge between a bent arm and torso, the gap between two legs) should be white; the figure's interior, shading, clothing and label box should be orange. Which version is the correct finished artwork? Answer with exactly one letter: A or B.`;
  }
  return `A and B are two versions of the SAME crop from a scanned ink portrait converted to line art (black ink lines, figure filled solid orange, white background). They differ in exactly one mark — the one outlined in RED: it is present in version ${curSide} and removed in version ${fixSide}. Unwanted stray marks (leftover ruled-line fragments, crossed-out scribbles, smudges) should be removed; real artwork, label-box linework, and hand-written dates or signatures should stay. Which version is the correct finished artwork? Answer with exactly one letter: A or B.`;
}

// ---------- API ----------

let totalCost = 0; let totalCalls = 0;

async function askRaw(prompt: string, dataUrl: string, maxTok: number): Promise<string> {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', 'X-Title': 'Artboy' },
        body: JSON.stringify({
          model: MODEL, max_tokens: maxTok, temperature: 0, usage: { include: true },
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: dataUrl } }] }],
        }),
      });
      const j: any = await res.json();
      if (j.error) throw new Error(JSON.stringify(j.error).slice(0, 200));
      totalCalls++;
      if (typeof j.usage?.cost === 'number') totalCost += j.usage.cost;
      return String(j.choices?.[0]?.message?.content ?? '');
    } catch (err: any) {
      if (attempt === 3) throw err;
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
  return '';
}

function parseYesNo(txt: string): boolean | null {
  const m = txt.trim().toUpperCase().match(/\b(YES|NO)\b/);
  return m ? m[1] === 'YES' : null;
}
function parseAB(txt: string): 'A' | 'B' | null {
  const m = txt.trim().toUpperCase().match(/\b(A|B)\b/);
  return m ? (m[1] as 'A' | 'B') : null;
}

// ---------- scoring ----------

interface Verdict { raw: string; act: boolean; gt: boolean; type: string; slug: string; id: number }

function scoreTable(verdicts: Record<string, Verdict>, label: string) {
  for (const type of ['pocket', 'stray'] as const) {
    let tp = 0, fp = 0, fn = 0, tn = 0;
    for (const v of Object.values(verdicts)) {
      if (v.type !== type) continue;
      if (v.act && v.gt) tp++; else if (v.act && !v.gt) fp++;
      else if (!v.act && v.gt) fn++; else tn++;
    }
    const n = tp + fp + fn + tn;
    if (!n) continue;
    const p = (tp / Math.max(1, tp + fp)).toFixed(2);
    const r = (tp / Math.max(1, tp + fn)).toFixed(2);
    console.log(`${label}  ${type.padEnd(6)}  n=${String(n).padStart(3)}  precision=${p}  recall=${r}  (TP${tp}/FP${fp}/FN${fn}/TN${tn})`);
  }
  // hard FP sets
  const hard = (slugPrefix: string, type: string) => {
    const vs = Object.values(verdicts).filter((v) => v.slug.startsWith(slugPrefix) && v.type === type)
      .sort((a, b) => a.id - b.id);
    if (!vs.length) return;
    const acts = vs.filter((v) => v.act).length;
    console.log(`  ${slugPrefix} ${type}s (all GT=${type === 'stray' ? 'keep' : 'leave'}): ${acts}/${vs.length} wrongly acted  [${vs.map((v) => (v.act ? 'ACT' : 'ok')).join(' ')}]`);
  };
  hard('gebregziabher', 'stray');
  hard('meb', 'pocket');
}

// ---------- main ----------

(async () => {
  const outDir = path.join('out', 'vlm-strategies', STRATEGY);
  fs.mkdirSync(outDir, { recursive: true });
  const modelSlug = MODEL.replace(/[^a-z0-9.-]+/gi, '_');
  const cacheFile = path.join(outDir, `verdicts-${modelSlug}.json`);

  if (SCORE_ONLY) {
    for (const strat of ['S1', 'S1g', 'S2', 'S3']) {
      const dir = path.join('out', 'vlm-strategies', strat);
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir).filter((f) => f.startsWith('verdicts-'))) {
        console.log(`\n=== ${strat} ${f} ===`);
        scoreTable(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')), strat);
      }
    }
    return;
  }

  const verdicts: Record<string, Verdict> = fs.existsSync(cacheFile)
    ? JSON.parse(fs.readFileSync(cacheFile, 'utf8')) : {};
  const save = () => fs.writeFileSync(cacheFile, JSON.stringify(verdicts, null, 1));

  let done = 0;
  for (const m of meta) {
    if (ONLY && !m.slug.startsWith(ONLY)) continue;
    const img = loadImage(m);
    console.log(`${m.slug}: ${img.cands.filter((c) => c.type === 'pocket').length} pockets, ${img.cands.filter((c) => c.type === 'stray').length} strays`);
    for (const c of img.cands) {
      if (done >= LIMIT) break;
      if (STRATEGY === 'S1g' && c.type !== 'stray') continue; // grayscale variant: strays only
      if (TYPE && c.type !== TYPE) continue;
      const fname = path.join(outDir, `${c.slug}-${c.type}${c.id}.png`);
      const win = windowFor(c, img.w, img.h);
      let composite: Canvas;
      let prompt: string;
      let fixedIsA = false;
      if (STRATEGY === 'S3') {
        const mask = memberMask(c.members, win, img.w);
        const cur = cropCanvas(img, win);
        const fix = fixedCrop(img, c, win);
        overlayMark(cur, mask, win, c.type); // same ring on both panes so the
        overlayMark(fix, mask, win, c.type); // model can locate the stated diff
        const curS = rescale(cur, 448);
        const fixS = rescale(fix, 448);
        fixedIsA = (hashKey(c.key) & 1) === 0;
        composite = fixedIsA ? sideBySide(fixS, curS) : sideBySide(curS, fixS);
        prompt = s3Prompt(c.type, fixedIsA ? 'B' : 'A', fixedIsA ? 'A' : 'B');
      } else {
        const crop = cropCanvas(img, win, STRATEGY === 'S1g' ? 'scan' : 'render');
        const mask = memberMask(c.members, win, img.w);
        overlayMark(crop, mask, win, c.type);
        composite = rescale(crop, 512);
        if (STRATEGY === 'S2') addInset(composite, img, win, c);
        prompt = STRATEGY === 'S1g' ? P_S1G_STRAY
          : (c.type === 'pocket' ? P_S1_POCKET : P_S1_STRAY) + (STRATEGY === 'S2' ? P_S2_SUFFIX : '');
      }
      fs.writeFileSync(fname, composite.toBuffer('image/png'));
      done++;
      if (DRY) continue;
      if (verdicts[c.key]) continue; // cached
      const txt = await askRaw(prompt, composite.toDataURL('image/png'), 24);
      let act: boolean;
      if (STRATEGY === 'S3') {
        const ab = parseAB(txt);
        act = ab === null ? false : (ab === 'A') === fixedIsA; // act = prefers FIXED
      } else {
        act = parseYesNo(txt) === true; // unparseable = conservative keep
      }
      verdicts[c.key] = { raw: txt.trim().slice(0, 60), act, gt: c.gt, type: c.type, slug: c.slug, id: c.id };
      save();
    }
    if (done >= LIMIT) break;
  }
  if (!DRY) {
    console.log(`\n=== ${STRATEGY} ${MODEL} ===`);
    scoreTable(verdicts, STRATEGY);
    console.log(`calls this run: ${totalCalls}, cost this run: $${totalCost.toFixed(4)}`);
  } else {
    console.log(`dry run: wrote ${done} composites to ${outDir}`);
  }
})();
