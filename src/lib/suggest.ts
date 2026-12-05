// Turn a raw worker Analysis into concrete, apply-ready suggestions — the same
// filtering the Auto-fix agent uses to place its markers, shared so the
// interactive editor and import-time triage never diverge from it.
import { figureCellGrid, pocketRegionIds, type FigureCells } from './pipeline';
import type { Analysis } from './workerClient';
import type { CropRect, Stroke } from '../types';

// Marker caps, matching the agent's render (legibility, and diminishing returns
// beyond these: the recompute after applying a few reveals the rest anyway).
const MAX_POCKETS = 24;
const MAX_GAPS = 12;
const MAX_STRAYS = 16;

// At most this many pocket markers per connected fill region. Measured against
// the expert session: every scan's pockets landed in ONE fill component, and
// clean scans (no reopens at all) still sprayed 7-10 markers. Two per region is
// enough to start; the recompute after applying them reveals any others.
const MAX_POCKETS_PER_REGION = 2;

// Stray filters (all thresholds tuned on the 8-scan expert session, see
// experiments/agent-prompts/detector-eval.ts):
// - a run of >= TEXT_ROW_MIN small blobs aligned in a horizontal row is text
//   (label lettering inside an unfilled box, handwriting) — never a stray.
const TEXT_ROW_MIN = 3;
// - the artist's hand-written date/signature lives in the bottom-left band;
//   real strays never did (erased leg pieces sat center-bottom, x > 0.5w).
const HAND_BAND_Y = 0.75; // band = center y > 75% of height…
const HAND_BAND_X = 0.48; // …and center x < 48% of width
// - small blobs touching the main figure are drawing details (hatching
//   fragments, limb pieces); genuinely erased blobs were either clearly
//   separated, big (crossed-out labels >= ~0.11% of the image), or
//   divider-line remnants spanning much of the width.
const FIG_TOUCH_PX = 8; // "touching" = figure ink within ~this many px
const KEEP_AREA_FRAC = 0.0011; // big enough to keep even when touching
const DIVIDER_WIDTH_FRAC = 0.4; // bbox width >= this frac of w = divider-like

// Crossout detector thresholds — GEOMETRIC only, no model calls. A crossed-out
// label box is a horizontal cluster of small letter-blobs struck through by one
// long, thin, roughly-straight stroke (a diagonal, or a full-width horizontal
// slash THROUGH the letters). These are CONSERVATIVE on purpose: there is no
// live crossout trace to tune against yet, so err toward precision — missing a
// real crossout just leaves the artist's existing manual erase, whereas falsely
// erasing an un-struck box destroys work. All values are trace-tunable.
const CROSSOUT_MIN_LETTERS = 4; // struck box = >= this many letter-blobs (besides the stroke)
const CROSSOUT_LEN_FRAC = 0.7; // strike length & horiz. coverage >= this fraction of the letter cluster width
const CROSSOUT_MAX_THICK_FRAC = 0.5; // strike avg thickness <= this fraction of letter height (a stroke, not a bar)
const CROSSOUT_STRIKE_LO = 0.15; // strike y-center must fall within [lo,hi] of the letters' vertical band…
const CROSSOUT_STRIKE_HI = 0.85; // …i.e. a strike-THROUGH, not an under/overline (off the text baseline)
const CROSSOUT_MIN_LEN_VS_LETTER = 2; // strike clearly longer than a single letter (not just a wide glyph)
const MAX_CROSSOUTS = 2; // at most this many crossout markers (usually 0–1)

export interface GapSuggestion {
  id: number;
  x: number;
  y: number;
  strokes: Stroke[]; // ready-to-apply closing strokes (one per gap mouth)
  tip?: boolean; // tip-bridging candidate: tap-to-apply only, never bulk-applied
}
export interface PocketSuggestion {
  id: number;
  x: number;
  y: number;
}
export interface StraySuggestion {
  id: number;
  x: number;
  y: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

// A crossout carries the same geometry as a stray (a bbox + marker point); its
// apply erases the whole struck label box via strayErasePolygon.
export type CrossoutSuggestion = StraySuggestion;

export interface Suggestions {
  gaps: GapSuggestion[];
  pockets: PocketSuggestion[];
  strays: StraySuggestion[];
  crossouts: CrossoutSuggestion[]; // crossed-out label boxes (tap to erase the struck box)
  bareCount: number; // unfilled-linework regions (no one-click fix; triage signal)
  total: number; // gaps + pockets + strays + crossouts + bareCount
}

const inRect = (x: number, y: number, r: CropRect) =>
  x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h;

// A real stray reject-mark sits on white BACKGROUND; label text sits on the
// orange box. Sample a ring just outside the blob and keep it only if the
// surroundings are mostly background (not fill) — this spares the label text.
function onBackground(
  b: { x0: number; y0: number; x1: number; y1: number },
  analysis: Analysis,
  w: number,
  h: number,
): boolean {
  const { ink, fill } = analysis.masks;
  let orange = 0;
  let bg = 0;
  const pad = 3;
  const sample = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const i = y * w + x;
    if (ink[i]) return;
    if (fill[i]) orange++;
    else bg++;
  };
  for (let x = b.x0 - pad; x <= b.x1 + pad; x++) { sample(x, b.y0 - pad); sample(x, b.y1 + pad); }
  for (let y = b.y0 - pad; y <= b.y1 + pad; y++) { sample(b.x0 - pad, y); sample(b.x1 + pad, y); }
  return bg > orange;
}

// Never offer an unfilled limb for deletion: a stray whose bbox substantially
// overlaps a bare unfilled-linework region is part of the drawing.
function overlapsBare(
  s: { x0: number; y0: number; x1: number; y1: number },
  bare: Analysis['bare'],
): boolean {
  const sArea = (s.x1 - s.x0 + 1) * (s.y1 - s.y0 + 1);
  for (const b of bare) {
    const iw = Math.min(s.x1, b.x1) - Math.max(s.x0, b.x0) + 1;
    const ih = Math.min(s.y1, b.y1) - Math.max(s.y0, b.y0) + 1;
    if (iw > 0 && ih > 0 && iw * ih >= 0.3 * sArea) return true;
  }
  return false;
}

// figureCellGrid and pocketRegionIds moved to pipeline.ts: they are full-image
// floods, so the analyze worker computes them next to the masks and ships the
// small results in the Analysis; buildSuggestions falls back to computing them
// locally only for analyses that arrive without them.

// Does the figure come within ~FIG_TOUCH_PX of this bbox? (checks the bbox
// cells plus a one-cell ring, i.e. up to ~8-16px out — coarse on purpose).
function touchesFigure(
  b: { x0: number; y0: number; x1: number; y1: number },
  fig: FigureCells,
): boolean {
  const { cells, gw, gh } = fig;
  const pad = Math.ceil(FIG_TOUCH_PX / 8);
  const cx0 = Math.max(0, Math.floor(b.x0 / 8) - pad);
  const cy0 = Math.max(0, Math.floor(b.y0 / 8) - pad);
  const cx1 = Math.min(gw - 1, Math.floor(b.x1 / 8) + pad);
  const cy1 = Math.min(gh - 1, Math.floor(b.y1 / 8) + pad);
  for (let y = cy0; y <= cy1; y++)
    for (let x = cx0; x <= cx1; x++) if (cells[y * gw + x]) return true;
  return false;
}

// Cluster the raw stray candidates into horizontal text rows: blobs whose
// bboxes overlap vertically (>= 40% of the smaller height) and sit within
// 1.6x their height of each other horizontally chain into one row — the
// signature of lettering and handwriting. Returns each candidate's row size.
function textRowGroups(strays: Analysis['strays']): number[][] {
  const n = strays.length;
  const parent = strays.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = strays[i];
      const b = strays[j];
      const ah = a.y1 - a.y0 + 1;
      const bh = b.y1 - b.y0 + 1;
      const vOverlap = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) + 1;
      if (vOverlap < 0.4 * Math.min(ah, bh)) continue;
      const hGap = Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1);
      if (hGap > 1.6 * Math.max(ah, bh)) continue;
      parent[find(i)] = find(j);
    }
  }
  const groups = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    (groups.get(r) ?? groups.set(r, []).get(r)!).push(i);
  }
  return [...groups.values()];
}

function textRowSizes(strays: Analysis['strays']): number[] {
  const size = new Array<number>(strays.length).fill(0);
  for (const g of textRowGroups(strays)) for (const i of g) size[i] = g.length;
  return size;
}

// GEOMETRIC crossout detector. For each horizontal cluster of small blobs (a
// label box, via textRowGroups), take the longest member as the strike
// candidate and the rest as letters, then require the strike to be:
//   - LONG: length & horizontal coverage >= CROSSOUT_LEN_FRAC of the letters' width,
//   - THIN: avg thickness (area / length) <= CROSSOUT_MAX_THICK_FRAC of letter height,
//   - OVERLAID / OFF-BASELINE: its vertical center sits inside the letters' middle
//     band (a strike-through, not an under/overline),
//   - clearly longer than any single letter.
// The returned bbox is the WHOLE struck box (letters + stroke) so the apply
// erases the rejected box entirely, leaving the surviving box for OCR/auto-name.
// A survivor guard drops any candidate whose box overlaps another text cluster.
function crossoutCandidates(strays: Analysis['strays']): StraySuggestion[] {
  const groups = textRowGroups(strays).filter((g) => g.length >= CROSSOUT_MIN_LETTERS + 1);
  // Letter-cluster bbox per group (excluding its longest member) — used both to
  // test each candidate and as the survivor guard against nuking a second box.
  const clusters = groups.map((g) => {
    let sc = g[0];
    let scLen = -1;
    for (const i of g) {
      const b = strays[i];
      const len = Math.max(b.x1 - b.x0 + 1, b.y1 - b.y0 + 1);
      if (len > scLen) { scLen = len; sc = i; }
    }
    const letters = g.filter((i) => i !== sc);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const i of letters) {
      const b = strays[i];
      x0 = Math.min(x0, b.x0); y0 = Math.min(y0, b.y0);
      x1 = Math.max(x1, b.x1); y1 = Math.max(y1, b.y1);
    }
    return { g, sc, letters, lx0: x0, ly0: y0, lx1: x1, ly1: y1 };
  });

  const out: StraySuggestion[] = [];
  for (let ci = 0; ci < clusters.length; ci++) {
    const c = clusters[ci];
    if (c.letters.length < CROSSOUT_MIN_LETTERS) continue;
    const stroke = strays[c.sc];
    const letterW = c.lx1 - c.lx0 + 1;
    const heights = c.letters.map((i) => strays[i].y1 - strays[i].y0 + 1).sort((a, b) => a - b);
    const letterH = heights[heights.length >> 1];

    const sbw = stroke.x1 - stroke.x0 + 1;
    const sbh = stroke.y1 - stroke.y0 + 1;
    const strokeLen = Math.max(sbw, sbh);
    const strokeThick = stroke.area / strokeLen; // orientation-independent avg width of the mark
    const strokeCY = (stroke.y0 + stroke.y1) / 2;

    if (strokeLen < CROSSOUT_LEN_FRAC * letterW) continue; // long ≈ box width
    if (strokeLen < CROSSOUT_MIN_LEN_VS_LETTER * letterH) continue; // not just a wide glyph
    if (strokeThick > CROSSOUT_MAX_THICK_FRAC * letterH) continue; // thin (a pen stroke, not a filled bar)
    const bandLo = c.ly0 + CROSSOUT_STRIKE_LO * (c.ly1 - c.ly0);
    const bandHi = c.ly0 + CROSSOUT_STRIKE_HI * (c.ly1 - c.ly0);
    if (strokeCY < bandLo || strokeCY > bandHi) continue; // strike-THROUGH, off baseline
    const hOverlap = Math.min(stroke.x1, c.lx1) - Math.max(stroke.x0, c.lx0);
    if (hOverlap < CROSSOUT_LEN_FRAC * letterW) continue; // actually crosses the letters

    // Whole struck box = union of every group member (letters + stroke).
    let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
    for (const i of c.g) {
      const b = strays[i];
      bx0 = Math.min(bx0, b.x0); by0 = Math.min(by0, b.y0);
      bx1 = Math.max(bx1, b.x1); by1 = Math.max(by1, b.y1);
    }
    // Survivor guard: never let the erase box swallow a DIFFERENT text cluster.
    const boxArea = (bx1 - bx0 + 1) * (by1 - by0 + 1);
    let clash = false;
    for (let cj = 0; cj < clusters.length; cj++) {
      if (cj === ci) continue;
      const o = clusters[cj];
      const iw = Math.min(bx1, o.lx1) - Math.max(bx0, o.lx0);
      const ih = Math.min(by1, o.ly1) - Math.max(by0, o.ly0);
      if (iw > 0 && ih > 0 && iw * ih > 0.3 * boxArea) { clash = true; break; }
    }
    if (clash) continue;

    out.push({
      id: out.length + 1,
      x: Math.round((bx0 + bx1) / 2),
      y: Math.round((by0 + by1) / 2),
      x0: bx0, y0: by0, x1: bx1, y1: by1,
    });
  }
  out.sort((a, b) => (b.x1 - b.x0) * (b.y1 - b.y0) - (a.x1 - a.x0) * (a.y1 - a.y0));
  return out.slice(0, MAX_CROSSOUTS).map((c, i) => ({ ...c, id: i + 1 }));
}

// Build the filtered, numbered suggestion lists from a worker analysis.
// `rect` (the effective export crop) drops suggestions outside the region that
// will ever be exported; ids are assigned after all filtering, so they are
// stable handles into the returned arrays.
export function buildSuggestions(analysis: Analysis, w: number, h: number, rect?: CropRect | null): Suggestions {
  const r = rect ?? { x: 0, y: 0, w, h };

  const gaps: GapSuggestion[] = [];
  for (const g of analysis.gaps) {
    if (!inRect(g.x, g.y, r)) continue;
    gaps.push({ id: gaps.length + 1, x: g.x, y: g.y, strokes: g.strokes, tip: g.tip });
    if (gaps.length >= MAX_GAPS) break;
  }

  // Crossouts first: a struck label box is erased whole, so any stray/pocket
  // marker landing inside it is redundant and gets dropped below.
  const crossouts = crossoutCandidates(analysis.strays)
    .filter((c) => inRect(c.x, c.y, r))
    .map((c, i) => ({ ...c, id: i + 1 }));
  const inCrossout = (x: number, y: number) =>
    crossouts.some((c) => x >= c.x0 - 2 && x <= c.x1 + 2 && y >= c.y0 - 2 && y <= c.y1 + 2);

  // Strays before pockets: pocket markers inside a suggested stray's bbox are
  // dropped (the erase already removes that blob's enclosed fill).
  const rowSize = textRowSizes(analysis.strays);
  let fig: FigureCells | null = analysis.figCells ?? null;
  const strays: StraySuggestion[] = [];
  for (let i = 0; i < analysis.strays.length; i++) {
    const s = analysis.strays[i];
    // Box-like only when the ink densely fills a WIDE bbox — thin diagonal
    // ruled fragments (tiny fill ratio) still qualify.
    const bw = s.x1 - s.x0 + 1;
    const bh = s.y1 - s.y0 + 1;
    if (s.area / (bw * bh) > 0.25 && bw > 0.35 * w) continue; // the label box → keep
    if (overlapsBare(s, analysis.bare)) continue; // part of an unfilled limb → keep
    if (!onBackground(s, analysis, w, h)) continue; // label text on the orange box → keep
    // Divider-line remnants (very wide, thin) are always real strays; skip the
    // text/handwriting/figure-detail exemptions for them.
    if (bw < DIVIDER_WIDTH_FRAC * w) {
      if (rowSize[i] >= TEXT_ROW_MIN) continue; // lettering / text row → keep
      const cx = (s.x0 + s.x1) / 2;
      const cy = (s.y0 + s.y1) / 2;
      if (cy > HAND_BAND_Y * h && cx < HAND_BAND_X * w) continue; // date/signature → keep
      if (s.area < KEEP_AREA_FRAC * w * h) {
        fig ??= figureCellGrid(analysis.masks.ink, w, h);
        if (touchesFigure(s, fig)) continue; // small figure-adjacent detail → keep
      }
    }
    if (!inRect(s.x, s.y, r)) continue;
    if (inCrossout(s.x, s.y)) continue; // the crossout erase already removes this
    strays.push({ id: strays.length + 1, x: s.x, y: s.y, x0: s.x0, y0: s.y0, x1: s.x1, y1: s.y1 });
    if (strays.length >= MAX_STRAYS) break;
  }

  const regionIds = analysis.pockets.length
    ? (analysis.pocketRegions ?? pocketRegionIds(analysis.masks.fill, w, h, analysis.pockets))
    : [];
  const perRegion = new Map<number, number>();
  const pockets: PocketSuggestion[] = [];
  for (let i = 0; i < analysis.pockets.length; i++) {
    const p = analysis.pockets[i];
    if (!inRect(p.x, p.y, r)) continue;
    if (inCrossout(p.x, p.y)) continue; // struck box erase handles this pocket
    // Inside a suggested stray's erase bbox → the erase handles it.
    if (strays.some((s) => p.x >= s.x0 - 2 && p.x <= s.x1 + 2 && p.y >= s.y0 - 2 && p.y <= s.y1 + 2)) continue;
    // Cap markers per fill region (candidates arrive largest-first, so this
    // keeps each region's biggest pockets).
    const seen = perRegion.get(regionIds[i]) ?? 0;
    if (seen >= MAX_POCKETS_PER_REGION) continue;
    perRegion.set(regionIds[i], seen + 1);
    pockets.push({ id: pockets.length + 1, x: p.x, y: p.y });
    if (pockets.length >= MAX_POCKETS) break;
  }

  let bareCount = 0;
  for (const b of analysis.bare) if (inRect(b.x, b.y, r)) bareCount++;

  return {
    gaps,
    pockets,
    strays,
    crossouts,
    bareCount,
    total: gaps.length + pockets.length + strays.length + crossouts.length + bareCount,
  };
}

// The erase polygon a stray suggestion applies (bbox + small pad), matching the
// agent's remove_stray.
export function strayErasePolygon(s: StraySuggestion): { x: number; y: number }[] {
  const pad = 2;
  return [
    { x: s.x0 - pad, y: s.y0 - pad },
    { x: s.x1 + pad, y: s.y0 - pad },
    { x: s.x1 + pad, y: s.y1 + pad },
    { x: s.x0 - pad, y: s.y1 + pad },
  ];
}
