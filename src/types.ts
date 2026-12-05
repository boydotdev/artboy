export type Point = { x: number; y: number };
export type Stroke = { points: Point[]; size: number };
// Graft ("Move part") edit: lift a detached ink component and stamp it
// elsewhere. `src` = the component's member pixel coords in image space (as
// captured at lift time); `dx,dy` = translation from pick origin to drop point.
// computeMasks removes the source ink (like a cutout) and re-stamps it at
// src + (dx,dy), then seals & re-fills. Storing the full member list is the
// most faithful (the part is an arbitrary shape) and fully reconstructable.
export type Graft = { src: Point[]; dx: number; dy: number };
export type CropRect = { x: number; y: number; w: number; h: number };
export type EdgeCrop = { top: number; right: number; bottom: number; left: number };
export const NO_EDGES: EdgeCrop = { top: 0, right: 0, bottom: 0, left: 0 };

export interface Edits {
  threshold: number; // 0–255; ink where gray < threshold
  closeRadius: number; // morphological close radius (auto-bridge gaps), 0 = off
  strokes: Stroke[]; // Border-tool strokes (black ink), applied pre-flood to close gaps
  seals?: Stroke[]; // invisible flood dams (tap-to-fill / seal markers): block the background flood like strokes but render as FILL, not ink — the linework is never touched
  reopens: Point[]; // points reopened back to background
  erases: Point[][]; // freehand lasso polygons; everything inside is cleared to transparent
  cutouts?: Point[][]; // Cut-tool polygons removed from the SOURCE ink (pre-flood): the fill recomputes as if the marks inside were never drawn
  paints?: Stroke[]; // Color-brush strokes: fill on paper wherever they touch
  unpaints?: Stroke[]; // Color-eraser strokes: remove fill (linework untouched)
  grafts?: Graft[]; // Graft-tool moves: detached ink parts lifted & re-stamped elsewhere
  cropRect: CropRect | null; // freeform export region in image px; null = full image
  edgeCrop: EdgeCrop; // pixels shaved off each edge (composes with cropRect)
  edgeClean: number; // edge-cleanup strength (0 = off … 3 = max): shadow bands + ruled lines
  despeckle: boolean; // remove small disconnected ink specks / dashed-line remnants
  color: string; // fill hex, e.g. "#F26B21"
}

export type Status = 'pending' | 'accepted';

// Import-time triage: detected-issue counts from the auto-pass (see
// lib/suggest.ts). total === 0 means the auto-fill looks clean.
export interface TriageCounts {
  gaps: number;
  pockets: number;
  strays: number;
  bare: number;
  total: number;
}

export interface StoredImage {
  id: string;
  name: string;
  blob: Blob;
  thumbnail?: Blob; // persistent low-resolution preview; never mount the full source in batch grids
  edits: Edits;
  status: Status;
  order: number;
  importedAt?: number; // epoch ms of the import action (absent on legacy records)
  sessionId?: string; // shared by every record of one import action (absent on legacy records)
  triage?: TriageCounts; // set once the background triage pass has run
  autoAccepted?: boolean; // accepted by triage (zero issues), not by a human
  sourceFingerprint?: string; // sha256 of the exact working source blob
  acceptedFingerprint?: string; // exact output identity at the last acceptance
  changedSinceAccept?: boolean; // an edit/name/global-layer change invalidated acceptance
}

// A shared asset: an image (background, frame, signature) composited into
// EVERY piece, behind or in front of the artwork depending on stack order.
// Placement is canvas-relative so one setup fits every scan size (see
// lib/layers.ts). Higher `order` = nearer the front; the artwork layer's own
// order lives in localStorage ('artboy:artwork_order', default 0), and each
// newly added asset goes behind everything already in the stack.
export interface Asset {
  id: string;
  name: string;
  blob: Blob;
  order: number;
  cx: number; // center x as a fraction of the export canvas (0.5 = centered)
  cy: number;
  scale: number; // 1 = exactly covers the canvas (aspect preserved)
  rotation: number; // clockwise degrees around the layer center
  visible: boolean;
  sourceFingerprint?: string; // sha256 of the exact asset blob
}

export const DEFAULT_COLOR = '#F26B21';

export function defaultEdits(threshold: number): Edits {
  // closeRadius 0 by default: on real gestural scans, closing fattens the ink
  // into a blob and shrinks the fill. Bump it only to bridge stubborn gaps.
  return {
    threshold,
    closeRadius: 0,
    strokes: [],
    seals: [],
    reopens: [],
    erases: [],
    cutouts: [],
    paints: [],
    unpaints: [],
    grafts: [],
    cropRect: null,
    edgeCrop: { ...NO_EDGES },
    edgeClean: 2,
    despeckle: false,
    color: DEFAULT_COLOR,
  };
}
