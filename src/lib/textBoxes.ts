// Text-box removal for finished runner PNGs.
//
// Luke's portraits each carry a hand-drawn label box (runner's name + a fact)
// that is usually attached to the figure. Given a FINISHED cut-out (Artboy
// export: transparent background, black linework, flat colour fill — or the
// same on a white background), `removeTextBoxes` finds every label box and
// clears it to transparent: the box's fill, the lettering inside it, and the
// box outline. Outline the box SHARES with the figure (the torso edge the box
// is drawn against) is kept, so the runner stays closed.
//
// Everything is deterministic and DOM-free (typed arrays only) so it runs in a
// worker and in Node evals alike.
//
// Detection, per enclosed fill region R (4-connected fill pixels):
//   filled(R) = R plus everything R encloses (letters, letter counters).
//   A label box is a filled region that is
//     - box-shaped: nearly fills its own convex hull AND its minimum-area
//       bounding rectangle (hand-drawn boxes are skewed quads, not axis-aligned),
//     - lettered: holds several small enclosed ink blobs of letter size,
//     - not the figure: well under the image area.
//   A strike-through or a letter touching both edges can split one box into
//   several fill regions; any fill region lying (almost) entirely inside a
//   detected box's hull is merged into it.
//
// Removal: clear filled(box) to transparent, then clear outline ink within
// `reach` px (through ink) of the box UNLESS that ink is also within `reach`
// of some other fill (= a wall shared with the figure). Finally, ink fragments
// orphaned by the removal (sketchy corner overshoots, strike-through tails)
// are cleared if they no longer touch any fill.

export const BG = 0;
export const INK = 1;
export const FILL = 2;

export interface BoxFeatures {
  label: number;
  area: number; // fill pixels in the seed region
  filledArea: number; // region + enclosed holes
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  convexity: number; // filledArea / hull area
  rectFill: number; // filledArea / min-area bounding rect
  letters: number; // enclosed ink blobs of letter size
  holeInk: number; // enclosed ink px / filledArea
  areaFrac: number; // filledArea / image area
  isBox: boolean;
}

export interface BoxRemovalResult {
  boxes: BoxFeatures[]; // detected boxes (after merge)
  candidates: BoxFeatures[]; // every scored region (debug / evals)
  removedPx: number;
  reach: number;
}

// Thresholds — tuned on the 18 recorded runner exports (see
// scripts/textbox-eval.ts). Conservative: a missed box is one manual fix, a
// false positive deletes part of a runner.
export const BOX_MIN_AREA_FRAC = 0.0015;
export const BOX_MAX_AREA_FRAC = 0.2;
export const BOX_MIN_CONVEXITY = 0.87;
export const BOX_MIN_RECT_FILL = 0.76;
export const BOX_MIN_LETTERS = 4;
export const BOX_MERGE_INSIDE_FRAC = 0.9;

function luma(r: number, g: number, b: number): number {
  return r * 0.299 + g * 0.587 + b * 0.114;
}

// Otsu threshold over a luma histogram.
function otsuHist(hist: Uint32Array): number {
  let total = 0;
  let sum = 0;
  for (let i = 0; i < 256; i++) {
    total += hist[i];
    sum += i * hist[i];
  }
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let thr = 80;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const v = wB * wF * (mB - mF) * (mB - mF);
    if (v > best) {
      best = v;
      thr = t;
    }
  }
  return thr;
}

// Per-pixel class: BG (transparent, or white paper reachable from the image
// border), INK (dark), FILL (everything else opaque, incl. enclosed white).
export function classifyRGBA(data: ArrayLike<number>, w: number, h: number): Uint8Array {
  const n = w * h;
  const cls = new Uint8Array(n);
  const hist = new Uint32Array(256);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    if (data[j + 3] < 128) continue;
    const l = luma(data[j], data[j + 1], data[j + 2]) | 0;
    if (l < 230) hist[l]++;
  }
  // Ink vs fill split. Clamp so a near-black fill or an ink-only image can't
  // drag the split somewhere absurd.
  const thr = Math.max(40, Math.min(140, otsuHist(hist)));
  const white = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    if (data[j + 3] < 128) {
      cls[i] = BG;
      continue;
    }
    const r = data[j];
    const g = data[j + 1];
    const b = data[j + 2];
    const l = luma(r, g, b);
    if (l < thr) cls[i] = INK;
    else {
      cls[i] = FILL;
      if (l >= 235 && Math.max(r, g, b) - Math.min(r, g, b) < 25) white[i] = 1;
    }
  }
  // White paper connected to the border (through white or transparent) is
  // background; enclosed white stays FILL.
  const stack = new Int32Array(n);
  let sp = 0;
  const seen = new Uint8Array(n);
  const push = (i: number) => {
    if (!seen[i] && (white[i] || cls[i] === BG)) {
      seen[i] = 1;
      stack[sp++] = i;
    }
  };
  for (let x = 0; x < w; x++) {
    push(x);
    push((h - 1) * w + x);
  }
  for (let y = 0; y < h; y++) {
    push(y * w);
    push(y * w + w - 1);
  }
  while (sp) {
    const i = stack[--sp];
    if (white[i]) cls[i] = BG;
    const x = i % w;
    if (x > 0) push(i - 1);
    if (x < w - 1) push(i + 1);
    if (i >= w) push(i - w);
    if (i < n - w) push(i + w);
  }
  return cls;
}

// 4-connected labelling of FILL pixels. Returns labels (0 = none) + count.
function labelFill(cls: Uint8Array, w: number, h: number): { labels: Int32Array; count: number } {
  const n = w * h;
  const labels = new Int32Array(n);
  const stack = new Int32Array(n);
  let count = 0;
  for (let s = 0; s < n; s++) {
    if (cls[s] !== FILL || labels[s]) continue;
    count++;
    let sp = 0;
    labels[s] = count;
    stack[sp++] = s;
    while (sp) {
      const i = stack[--sp];
      const x = i % w;
      if (x > 0 && cls[i - 1] === FILL && !labels[i - 1]) { labels[i - 1] = count; stack[sp++] = i - 1; }
      if (x < w - 1 && cls[i + 1] === FILL && !labels[i + 1]) { labels[i + 1] = count; stack[sp++] = i + 1; }
      if (i >= w && cls[i - w] === FILL && !labels[i - w]) { labels[i - w] = count; stack[sp++] = i - w; }
      if (i < n - w && cls[i + w] === FILL && !labels[i + w]) { labels[i + w] = count; stack[sp++] = i + w; }
    }
  }
  return { labels, count };
}

type Pt = [number, number];

function cross(o: Pt, a: Pt, b: Pt): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

// Andrew's monotone chain. Points must be unique-ish; returns CCW hull.
export function convexHull(pts: Pt[]): Pt[] {
  if (pts.length < 3) return pts.slice();
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const lower: Pt[] = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
    lower.push(q);
  }
  const upper: Pt[] = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
    upper.push(q);
  }
  upper.pop();
  lower.pop();
  return lower.concat(upper);
}

function polyArea(poly: Pt[]): number {
  let a = 0;
  for (let i = 0; i < poly.length; i++) {
    const [x1, y1] = poly[i];
    const [x2, y2] = poly[(i + 1) % poly.length];
    a += x1 * y2 - x2 * y1;
  }
  return Math.abs(a) / 2;
}

function minRectArea(hull: Pt[]): number {
  if (hull.length < 3) return 0;
  let best = Infinity;
  for (let i = 0; i < hull.length; i++) {
    const [ax, ay] = hull[i];
    const [bx, by] = hull[(i + 1) % hull.length];
    const len = Math.hypot(bx - ax, by - ay);
    if (!len) continue;
    const ux = (bx - ax) / len;
    const uy = (by - ay) / len;
    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    for (const [px, py] of hull) {
      const u = px * ux + py * uy;
      const v = -px * uy + py * ux;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    const a = (maxU - minU) * (maxV - minV);
    if (a < best) best = a;
  }
  return best;
}

// Pixel-corner hull of a membership predicate over a bbox: using each run's
// outer pixel corners makes hull area comparable to pixel counts.
function hullOf(member: (x: number, y: number) => boolean, x0: number, y0: number, x1: number, y1: number): Pt[] {
  const pts: Pt[] = [];
  for (let y = y0; y <= y1; y++) {
    let lo = -1;
    let hi = -1;
    for (let x = x0; x <= x1; x++) {
      if (member(x, y)) {
        if (lo < 0) lo = x;
        hi = x;
      }
    }
    if (lo >= 0) {
      pts.push([lo, y], [lo, y + 1], [hi + 1, y], [hi + 1, y + 1]);
    }
  }
  return convexHull(pts);
}

function pointInConvex(hull: Pt[], x: number, y: number): boolean {
  // CCW hull (monotone chain output) — inside iff left of (or on) every edge.
  for (let i = 0; i < hull.length; i++) {
    if (cross(hull[i], hull[(i + 1) % hull.length], [x, y]) < 0) return false;
  }
  return true;
}

interface Region {
  labels: Set<number>;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface RegionShape {
  filled: Uint8Array; // local (bw*bh) membership of region ∪ holes
  bw: number;
  bh: number;
  x0: number;
  y0: number;
  feats: Omit<BoxFeatures, 'label' | 'isBox'>;
  hull: Pt[];
}

// Shape + lettering features of the union of fill labels in `reg`.
function measureRegion(
  reg: Region,
  labels: Int32Array,
  cls: Uint8Array,
  w: number,
  h: number,
  area: number,
): RegionShape {
  // Local grid padded by one ring so the hole flood can start outside.
  const x0 = reg.x0 - 1;
  const y0 = reg.y0 - 1;
  const bw = reg.x1 - reg.x0 + 3;
  const bh = reg.y1 - reg.y0 + 3;
  const ln = bw * bh;
  const inR = new Uint8Array(ln);
  for (let ly = 1; ly < bh - 1; ly++) {
    const gy = y0 + ly;
    for (let lx = 1; lx < bw - 1; lx++) {
      const gx = x0 + lx;
      if (reg.labels.has(labels[gy * w + gx])) inR[ly * bw + lx] = 1;
    }
  }
  // Flood the outside (4-connected through non-region cells) from the ring.
  const out = new Uint8Array(ln);
  const stack = new Int32Array(ln);
  let sp = 0;
  for (let lx = 0; lx < bw; lx++) {
    out[lx] = 1;
    stack[sp++] = lx;
    const b = (bh - 1) * bw + lx;
    out[b] = 1;
    stack[sp++] = b;
  }
  for (let ly = 1; ly < bh - 1; ly++) {
    const a = ly * bw;
    const b = ly * bw + bw - 1;
    out[a] = 1;
    stack[sp++] = a;
    out[b] = 1;
    stack[sp++] = b;
  }
  while (sp) {
    const i = stack[--sp];
    const x = i % bw;
    const nb = [x > 0 ? i - 1 : -1, x < bw - 1 ? i + 1 : -1, i - bw, i + bw];
    for (const j of nb) {
      if (j < 0 || j >= ln || out[j] || inR[j]) continue;
      out[j] = 1;
      stack[sp++] = j;
    }
  }
  const filled = new Uint8Array(ln);
  let filledArea = 0;
  let holeInkPx = 0;
  const holeInk = new Uint8Array(ln);
  for (let i = 0; i < ln; i++) {
    if (!out[i]) {
      filled[i] = 1;
      filledArea++;
      if (!inR[i]) {
        const lx = i % bw;
        const ly = (i - lx) / bw;
        if (cls[(y0 + ly) * w + (x0 + lx)] === INK) {
          holeInk[i] = 1;
          holeInkPx++;
        }
      }
    }
  }
  const hull = hullOf((lx, ly) => filled[(ly - y0) * bw + (lx - x0)] === 1, reg.x0, reg.y0, reg.x1, reg.y1);
  const hullArea = polyArea(hull);
  const rectArea = minRectArea(hull);
  // Letter-sized enclosed ink blobs (8-connected).
  const boxH = Math.max(1, Math.sqrt(rectArea * (filledArea / Math.max(1, hullArea))) / 1);
  const regH = reg.y1 - reg.y0 + 1;
  const regW = reg.x1 - reg.x0 + 1;
  const shortSide = Math.min(regH, regW);
  let letters = 0;
  const seen = new Uint8Array(ln);
  for (let s = 0; s < ln; s++) {
    if (!holeInk[s] || seen[s]) continue;
    let bx0 = Infinity;
    let by0 = Infinity;
    let bx1 = -1;
    let by1 = -1;
    let cnt = 0;
    sp = 0;
    seen[s] = 1;
    stack[sp++] = s;
    while (sp) {
      const i = stack[--sp];
      cnt++;
      const x = i % bw;
      const y = (i - x) / bw;
      if (x < bx0) bx0 = x;
      if (x > bx1) bx1 = x;
      if (y < by0) by0 = y;
      if (y > by1) by1 = y;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= bw || ny >= bh) continue;
          const j = ny * bw + nx;
          if (holeInk[j] && !seen[j]) {
            seen[j] = 1;
            stack[sp++] = j;
          }
        }
      }
    }
    const lh = by1 - by0 + 1;
    const lw = bx1 - bx0 + 1;
    // A letter (or a joined run of letters): clearly smaller than the box's
    // short side, not a speck.
    if (cnt >= 6 && Math.max(lh, Math.min(lw, lh * 3)) <= shortSide * 0.7 && lh >= shortSide * 0.06) letters++;
  }
  void boxH;
  return {
    filled,
    bw,
    bh,
    x0,
    y0,
    hull,
    feats: {
      area,
      filledArea,
      x0: reg.x0,
      y0: reg.y0,
      x1: reg.x1,
      y1: reg.y1,
      convexity: hullArea ? filledArea / hullArea : 0,
      rectFill: rectArea ? filledArea / rectArea : 0,
      letters,
      holeInk: filledArea ? holeInkPx / filledArea : 0,
      areaFrac: filledArea / (w * h),
    },
  };
}

function isBoxShape(f: Omit<BoxFeatures, 'label' | 'isBox'>): boolean {
  return (
    f.areaFrac >= BOX_MIN_AREA_FRAC &&
    f.areaFrac <= BOX_MAX_AREA_FRAC &&
    f.convexity >= BOX_MIN_CONVEXITY &&
    f.rectFill >= BOX_MIN_RECT_FILL &&
    f.letters >= BOX_MIN_LETTERS
  );
}

// Typical ink stroke thickness: median of horizontal+vertical ink run lengths.
function strokeWidth(cls: Uint8Array, w: number, h: number): number {
  const hist = new Uint32Array(64);
  for (let y = 0; y < h; y++) {
    let run = 0;
    for (let x = 0; x <= w; x++) {
      if (x < w && cls[y * w + x] === INK) run++;
      else if (run) {
        hist[Math.min(63, run)]++;
        run = 0;
      }
    }
  }
  for (let x = 0; x < w; x++) {
    let run = 0;
    for (let y = 0; y <= h; y++) {
      if (y < h && cls[y * w + x] === INK) run++;
      else if (run) {
        hist[Math.min(63, run)]++;
        run = 0;
      }
    }
  }
  let total = 0;
  for (let i = 0; i < 64; i++) total += hist[i];
  let acc = 0;
  for (let i = 0; i < 64; i++) {
    acc += hist[i];
    if (acc * 2 >= total) return Math.max(1, i);
  }
  return 2;
}

// Multi-source BFS distance through INK pixels (8-connected), capped at `cap`.
// Sources: every INK pixel 8-adjacent to a pixel with src[p] = 1.
function inkDistance(cls: Uint8Array, src: Uint8Array, w: number, h: number, cap: number): Uint8Array {
  const n = w * h;
  const INF = 255;
  const dist = new Uint8Array(n).fill(INF);
  let frontier: number[] = [];
  for (let i = 0; i < n; i++) {
    if (cls[i] !== INK) continue;
    const x = i % w;
    const y = (i - x) / w;
    let adj = false;
    for (let dy = -1; dy <= 1 && !adj; dy++) {
      const ny = y + dy;
      if (ny < 0 || ny >= h) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx;
        if (nx < 0 || nx >= w) continue;
        if (src[ny * w + nx]) {
          adj = true;
          break;
        }
      }
    }
    if (adj) {
      dist[i] = 1;
      frontier.push(i);
    }
  }
  for (let d = 2; d <= cap && frontier.length; d++) {
    const next: number[] = [];
    for (const i of frontier) {
      const x = i % w;
      const y = (i - x) / w;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const j = ny * w + nx;
          if (cls[j] === INK && dist[j] === INF) {
            dist[j] = d;
            next.push(j);
          }
        }
      }
    }
    frontier = next;
  }
  return dist;
}

// Detect label boxes on a class map. Returns per-box membership masks too.
export function detectTextBoxes(
  cls: Uint8Array,
  w: number,
  h: number,
): { boxes: BoxFeatures[]; candidates: BoxFeatures[]; masks: Uint8Array[]; labels: Int32Array } {
  const { labels, count } = labelFill(cls, w, h);
  const area = new Int32Array(count + 1);
  const bx0 = new Int32Array(count + 1).fill(w);
  const by0 = new Int32Array(count + 1).fill(h);
  const bx1 = new Int32Array(count + 1).fill(-1);
  const by1 = new Int32Array(count + 1).fill(-1);
  for (let i = 0; i < w * h; i++) {
    const l = labels[i];
    if (!l) continue;
    area[l]++;
    const x = i % w;
    const y = (i - x) / w;
    if (x < bx0[l]) bx0[l] = x;
    if (x > bx1[l]) bx1[l] = x;
    if (y < by0[l]) by0[l] = y;
    if (y > by1[l]) by1[l] = y;
  }
  const minArea = BOX_MIN_AREA_FRAC * w * h * 0.5;
  const candidates: BoxFeatures[] = [];
  const seeds: { label: number; shape: RegionShape }[] = [];
  for (let l = 1; l <= count; l++) {
    if (area[l] < minArea) continue;
    if ((bx1[l] - bx0[l] + 1) * (by1[l] - by0[l] + 1) > BOX_MAX_AREA_FRAC * w * h * 2) {
      // Way too big to be a label (the figure itself) — skip the work.
      continue;
    }
    const shape = measureRegion(
      { labels: new Set([l]), x0: bx0[l], y0: by0[l], x1: bx1[l], y1: by1[l] },
      labels,
      cls,
      w,
      h,
      area[l],
    );
    const isBox = isBoxShape(shape.feats);
    candidates.push({ label: l, ...shape.feats, isBox });
    if (isBox) seeds.push({ label: l, shape });
  }

  // Merge fill regions lying inside a seed's hull (strike-through slivers,
  // halves of a split box). A region swallowed by an earlier seed's filled
  // area is skipped as a seed.
  const taken = new Set<number>();
  const boxes: BoxFeatures[] = [];
  const masks: Uint8Array[] = [];
  for (const seed of seeds) {
    if (taken.has(seed.label)) continue;
    const reg: Region = {
      labels: new Set([seed.label]),
      x0: seed.shape.feats.x0,
      y0: seed.shape.feats.y0,
      x1: seed.shape.feats.x1,
      y1: seed.shape.feats.y1,
    };
    const hull = seed.shape.hull;
    // Grow the hull by ~2px so slivers hugging the outline still count.
    const hx0 = Math.max(0, reg.x0 - 3);
    const hy0 = Math.max(0, reg.y0 - 3);
    const hx1 = Math.min(w - 1, reg.x1 + 3);
    const hy1 = Math.min(h - 1, reg.y1 + 3);
    const cx = (reg.x0 + reg.x1 + 1) / 2;
    const cy = (reg.y0 + reg.y1 + 1) / 2;
    const grown: Pt[] = hull.map(([x, y]) => {
      const d = Math.hypot(x - cx, y - cy) || 1;
      return [x + ((x - cx) / d) * 2, y + ((y - cy) / d) * 2];
    });
    for (let l = 1; l <= count; l++) {
      if (l === seed.label || taken.has(l)) continue;
      if (bx1[l] < hx0 || bx0[l] > hx1 || by1[l] < hy0 || by0[l] > hy1) continue;
      let inside = 0;
      for (let y = by0[l]; y <= by1[l]; y++) {
        for (let x = bx0[l]; x <= bx1[l]; x++) {
          if (labels[y * w + x] === l && pointInConvex(grown, x + 0.5, y + 0.5)) inside++;
        }
      }
      if (inside >= BOX_MERGE_INSIDE_FRAC * area[l]) {
        reg.labels.add(l);
        reg.x0 = Math.min(reg.x0, bx0[l]);
        reg.y0 = Math.min(reg.y0, by0[l]);
        reg.x1 = Math.max(reg.x1, bx1[l]);
        reg.y1 = Math.max(reg.y1, by1[l]);
      }
    }
    let total = 0;
    for (const l of reg.labels) total += area[l];
    const shape = reg.labels.size > 1 ? measureRegion(reg, labels, cls, w, h, total) : seed.shape;
    // Global mask of filled(box).
    const m = new Uint8Array(w * h);
    for (let ly = 0; ly < shape.bh; ly++) {
      const gy = shape.y0 + ly;
      if (gy < 0 || gy >= h) continue;
      for (let lx = 0; lx < shape.bw; lx++) {
        const gx = shape.x0 + lx;
        if (gx < 0 || gx >= w) continue;
        if (shape.filled[ly * shape.bw + lx]) m[gy * w + gx] = 1;
      }
    }
    // Every fill label covered by the filled box is consumed.
    for (let i = 0; i < w * h; i++) if (m[i] && labels[i]) taken.add(labels[i]);
    boxes.push({ label: seed.label, ...shape.feats, isBox: true });
    masks.push(m);
  }
  return { boxes, candidates, masks, labels };
}

// Clear every detected label box from `cls` (in place) and return the mask of
// pixels to make transparent.
export function textBoxRemovalMask(
  cls: Uint8Array,
  w: number,
  h: number,
): { remove: Uint8Array; result: BoxRemovalResult } {
  const n = w * h;
  const { boxes, candidates, masks, labels } = detectTextBoxes(cls, w, h);
  const remove = new Uint8Array(n);
  const sw = strokeWidth(cls, w, h);
  const reach = Math.max(3, Math.min(40, Math.round(sw * 2.5)));
  if (!boxes.length) return { remove, result: { boxes, candidates, removedPx: 0, reach } };

  const boxAll = new Uint8Array(n);
  for (const m of masks) for (let i = 0; i < n; i++) if (m[i]) boxAll[i] = 1;
  // Specks of fill a few strokes across (a pinched corner of the box outline)
  // are linework, not figure: they neither protect walls nor survive with an
  // orphaned outline.
  let maxLabel = 0;
  for (let i = 0; i < n; i++) if (labels[i] > maxLabel) maxLabel = labels[i];
  const labelArea = new Int32Array(maxLabel + 1);
  for (let i = 0; i < n; i++) if (labels[i]) labelArea[labels[i]]++;
  const tinyMax = Math.max(12, (2 * sw + 2) * (2 * sw + 2));
  const tiny = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (labels[i] && !boxAll[i] && labelArea[labels[i]] <= tinyMax) tiny[i] = 1;
  // Other fill = real fill not inside any box.
  const other = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (cls[i] === FILL && !boxAll[i] && !tiny[i]) other[i] = 1;
  const dBox = inkDistance(cls, boxAll, w, h, reach);
  const dOther = inkDistance(cls, other, w, h, reach);
  const bgMask = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (cls[i] === BG) bgMask[i] = 1;
  const dBg = inkDistance(cls, bgMask, w, h, reach);
  for (let i = 0; i < n; i++) {
    if (boxAll[i]) remove[i] = 1;
    // Outline ink near the box goes unless it is about as close to other fill
    // as to the box — i.e. a wall shared with the figure. At least the
    // figure-side half of any shared wall always survives, so the figure stays
    // closed; box edges running into the figure keep only a ~stroke-wide stub.
    // Ink deep inside the box (far from the background) is either lettering
    // that touches the outline / a strike-through — swept below once orphaned —
    // or part of the runner drawn IN FRONT of the box (a hand holding the
    // sign), which stays because it is still joined to the runner.
    else if (
      cls[i] === INK &&
      dBox[i] <= reach &&
      dBg[i] <= reach &&
      (dOther[i] === 255 || dOther[i] > dBox[i] + sw)
    )
      remove[i] = 1;
  }

  // Orphan sweep: ink components (8-conn) that touch the removed area and no
  // longer touch any surviving fill are box leftovers.
  const after = new Uint8Array(n);
  for (let i = 0; i < n; i++) after[i] = remove[i] ? BG : cls[i];
  const seen = new Uint8Array(n);
  const stack = new Int32Array(n);
  const comp: number[] = [];
  for (let s = 0; s < n; s++) {
    if ((after[s] !== INK && !tiny[s]) || seen[s]) continue;
    comp.length = 0;
    let touchesRemoved = false;
    let touchesFill = false;
    let sp = 0;
    seen[s] = 1;
    stack[sp++] = s;
    while (sp) {
      const i = stack[--sp];
      comp.push(i);
      const x = i % w;
      const y = (i - x) / w;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const j = ny * w + nx;
          if (remove[j]) touchesRemoved = true;
          if (after[j] === FILL && !tiny[j]) touchesFill = true;
          else if ((after[j] === INK || tiny[j]) && !seen[j]) {
            seen[j] = 1;
            stack[sp++] = j;
          }
        }
      }
    }
    if (touchesRemoved && !touchesFill) for (const i of comp) remove[i] = 1;
  }
  // Restore box fill that kept linework still encloses (the inside of a hand
  // drawn over the box): 4-connected flood from the background through removed
  // pixels; anything removed but unreached is enclosed by surviving ink.
  {
    const open = new Uint8Array(n);
    let sp = 0;
    for (let i = 0; i < n; i++) {
      if (cls[i] === BG) {
        open[i] = 1;
        stack[sp++] = i;
      }
    }
    while (sp) {
      const i = stack[--sp];
      const x = i % w;
      if (x > 0 && !open[i - 1] && remove[i - 1]) { open[i - 1] = 1; stack[sp++] = i - 1; }
      if (x < w - 1 && !open[i + 1] && remove[i + 1]) { open[i + 1] = 1; stack[sp++] = i + 1; }
      if (i >= w && !open[i - w] && remove[i - w]) { open[i - w] = 1; stack[sp++] = i - w; }
      if (i < n - w && !open[i + w] && remove[i + w]) { open[i + w] = 1; stack[sp++] = i + w; }
    }
    for (let i = 0; i < n; i++) if (remove[i] && !open[i] && cls[i] === FILL) remove[i] = 0;
  }
  let removedPx = 0;
  for (let i = 0; i < n; i++) removedPx += remove[i];
  return { remove, result: { boxes, candidates, removedPx, reach } };
}

// Full RGBA → RGBA pass. Returns a new buffer (input untouched) with every
// detected label box cleared to the background: transparent for cut-outs, or
// white when the PNG sits on an opaque white page.
export function removeTextBoxes(
  data: Uint8ClampedArray,
  w: number,
  h: number,
): { data: Uint8ClampedArray<ArrayBuffer>; result: BoxRemovalResult } {
  const n = w * h;
  const cls = classifyRGBA(data, w, h);
  const { remove, result } = textBoxRemovalMask(cls, w, h);
  const out = new Uint8ClampedArray(data);
  if (!result.removedPx) return { data: out, result };
  // Background colour: transparent unless most border pixels are opaque white.
  let border = 0;
  let whiteBorder = 0;
  const sample = (i: number) => {
    const j = i * 4;
    border++;
    if (data[j + 3] >= 128 && data[j] >= 235 && data[j + 1] >= 235 && data[j + 2] >= 235) whiteBorder++;
  };
  for (let x = 0; x < w; x++) {
    sample(x);
    sample((h - 1) * w + x);
  }
  for (let y = 0; y < h; y++) {
    sample(y * w);
    sample(y * w + w - 1);
  }
  const bgWhite = whiteBorder * 2 > border;
  // Anti-aliased fringe: faint (alpha < 128, classed BG) or near-white pixels
  // hugging the removed area belong to the erased outline — clear them too.
  const fringe = new Uint8Array(n);
  for (let pass = 0; pass < 2; pass++) {
    const src = pass === 0 ? remove : fringe.slice();
    for (let i = 0; i < n; i++) {
      if (src[i] || remove[i] || cls[i] !== BG) continue;
      const x = i % w;
      const y = (i - x) / w;
      let near = false;
      for (let dy = -1; dy <= 1 && !near; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx >= 0 && nx < w && src[ny * w + nx]) {
            near = true;
            break;
          }
        }
      }
      if (near) fringe[i] = 1;
    }
  }
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    if (!remove[i] && !fringe[i]) continue;
    if (bgWhite) {
      out[j] = 255;
      out[j + 1] = 255;
      out[j + 2] = 255;
      out[j + 3] = 255;
    } else {
      out[j] = 0;
      out[j + 1] = 0;
      out[j + 2] = 0;
      out[j + 3] = 0;
    }
  }
  return { data: out, result };
}
