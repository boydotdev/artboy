// Web Worker that owns all heavy image processing (mask computation + the
// agent's candidate detectors), keeping the main thread responsive. Sources
// (grayscale buffers) are registered once and cached by id; requests reference
// them by srcId so only the small Edits object crosses the boundary per call.
//
// Each source gets a staged MaskPipeline that caches every intermediate of
// computeMasks, so a request re-runs only the stages its edits actually
// changed — and the tap/analyze/seal requests reuse the masks the previous
// 'masks' request already computed instead of starting from the raw scan.
import {
  analyzeAll,
  eraseComponentAt,
  figureCellGrid,
  MaskPipeline,
  minimalPlugStrokes,
  pocketRegionIds,
  rasterizeStrokes,
  tipSealCandidates,
  type GapRegion,
  type Source,
} from './pipeline';
import type { Edits } from '../types';

interface SourceMsg {
  type: 'source';
  srcId: number;
  gray: Uint8ClampedArray;
  w: number;
  h: number;
}
interface ComputeMsg {
  type: 'masks' | 'analyze' | 'seal' | 'fillTap' | 'eraseTap';
  id: number;
  srcId: number;
  edits: Edits;
  x?: number;
  y?: number;
}

const sources = new Map<number, Source>();
const MAX_SOURCES = 2;
// Pipelines hold multi-MB stage caches, so keep far fewer of them than raw
// grayscale sources; LRU by re-insertion.
const pipes = new Map<number, MaskPipeline>();
const MAX_PIPES = 1;

function pipeFor(srcId: number, src: Source): MaskPipeline {
  let pipe = pipes.get(srcId);
  if (pipe) {
    pipes.delete(srcId); // refresh recency
  } else {
    pipe = new MaskPipeline(src);
  }
  pipes.set(srcId, pipe);
  for (const k of pipes.keys()) {
    if (pipes.size <= MAX_PIPES) break;
    if (k !== srcId) {
      pipes.get(k)?.dispose();
      pipes.delete(k);
    }
  }
  return pipe;
}

const wctx = self as unknown as {
  onmessage: ((e: MessageEvent) => void) | null;
  postMessage: (msg: unknown, transfer?: Transferable[]) => void;
};

wctx.onmessage = (e: MessageEvent) => {
  const d = e.data as SourceMsg | ComputeMsg;
  if (d.type === 'source') {
    sources.set(d.srcId, { imageData: null as unknown as ImageData, gray: d.gray, w: d.w, h: d.h });
    while (sources.size > MAX_SOURCES) {
      const oldest = sources.keys().next().value;
      if (oldest === undefined) break;
      sources.delete(oldest);
      pipes.get(oldest)?.dispose();
      pipes.delete(oldest);
    }
    return;
  }
  try {
    const src = sources.get(d.srcId);
    if (!src) throw new Error('source not registered');
    const pipe = pipeFor(d.srcId, src);
    // Cached buffers: copy before transferring, never mutate.
    const masks = pipe.compute(d.edits);
    if (d.type === 'masks') {
      const ink = masks.ink.slice();
      const fill = masks.fill.slice();
      wctx.postMessage({ id: d.id, ink, fill }, [ink.buffer, fill.buffer]);
      return;
    }
    if (d.type === 'seal') {
      // Tip-bridging strategy: the smallest line between two nearby stroke
      // tips that closes a region (see tipSealCandidates) — replaces the old
      // "thicken all lines until the gap seals" morphological sweep.
      wctx.postMessage({ id: d.id, gaps: tipSealCandidates(masks.ink, src.w, src.h, pipe.background()) });
      return;
    }
    if (d.type === 'fillTap') {
      // Tap-to-fill: minimal human-style plugs across the tapped region's
      // leak mouths (see minimalPlugStrokes) — applied as invisible seals.
      // Existing seals join the ink so an already-dammed mouth isn't re-found.
      let ink = masks.ink;
      if (d.edits.seals?.length) {
        ink = masks.ink.slice();
        rasterizeStrokes(src.w, src.h, d.edits.seals, ink);
      }
      wctx.postMessage({
        id: d.id,
        strokes: minimalPlugStrokes(ink, pipe.background(), src.w, src.h, d.x ?? -1, d.y ?? -1),
      });
      return;
    }
    if (d.type === 'eraseTap') {
      // Tap-to-erase: whole detached ink component(s) (see eraseComponentAt).
      wctx.postMessage({ id: d.id, polys: eraseComponentAt(masks, src.w, src.h, d.x ?? -1, d.y ?? -1) });
      return;
    }
    // 'analyze': masks + everything the agent's render needs, in one round trip.
    // Masks stay exact at full res; the detectors run downsampled inside
    // analyzeAll (which owns the magic numbers previously spelled out here).
    // The suggestion-support precomputes (figure grid, pocket regions) are
    // full-image floods, so they run here rather than on the main thread.
    const { w, h } = src;
    let fillPx = 0;
    for (let i = 0; i < masks.fill.length; i++) fillPx += masks.fill[i];
    const { pockets, bare, gaps, strays } = analyzeAll(masks, w, h, pipe.background());
    // Union in the tip-bridging candidates: they find wide-mouthed openings
    // (open wrists/hands) that no close radius seals. Close-based results are
    // kept — sketchy T-junction leaks have no tip pair. Dedupe by proximity.
    const tipGaps = tipSealCandidates(masks.ink, w, h, pipe.background());
    const NEAR = Math.max(24, Math.round(Math.min(w, h) * 0.02));
    let added = 0;
    for (const t of tipGaps) {
      if (added >= 6) break;
      const dup = gaps.some((g: GapRegion) => (g.x - t.x) ** 2 + (g.y - t.y) ** 2 < NEAR * NEAR);
      if (!dup) {
        gaps.push(t);
        added++;
      }
    }
    gaps.sort((a: GapRegion, b: GapRegion) => b.area - a.area);
    const figCells = strays.length ? figureCellGrid(masks.ink, w, h) : undefined;
    const pocketRegions = pockets.length ? pocketRegionIds(masks.fill, w, h, pockets) : undefined;
    const ink = masks.ink.slice();
    const fill = masks.fill.slice();
    wctx.postMessage(
      { id: d.id, ink, fill, fillPx, pockets, bare, gaps, strays, figCells, pocketRegions },
      [ink.buffer, fill.buffer],
    );
  } catch (err) {
    wctx.postMessage({ id: (d as ComputeMsg).id, error: (err as Error).message });
  }
};
