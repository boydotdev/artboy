// Promise-based client for the mask workers. Two independent worker threads:
// the FOREGROUND worker computes the masks the editor displays (fast, must
// never wait), the BACKGROUND worker runs the full candidate-detector analysis
// (editor suggestions, import triage, the agent) — so a queued batch analysis
// can never starve the interactive render, which is what made big phone-photo
// imports appear to hang with "Processing…" forever.
//
// Sources are registered per channel (tracked via WeakMap) and referenced by
// id; if a worker has evicted a source from its cache, the call transparently
// re-registers and retries once.
//
// The recurring per-edit requests (masks / analyze / seal) are COALESCED
// latest-wins per source: while one is in flight, newer requests replace each
// other in a one-slot queue instead of piling up behind it, so a burst of
// strokes costs one in-flight compute plus one final one — never a backlog of
// stale full-image recomputes. Superseded callers resolve with the newest
// result (the UI's request-counter guards already discard stale responses).
import type { FigureCells, GapRegion, Masks, Source } from './pipeline';
import type { Edits, Stroke } from '../types';

export interface Analysis {
  masks: Masks;
  fillPx: number;
  pockets: { x: number; y: number; area: number }[];
  bare: { x: number; y: number; area: number; x0: number; y0: number; x1: number; y1: number }[];
  gaps: GapRegion[];
  strays: { x: number; y: number; area: number; x0: number; y0: number; x1: number; y1: number }[];
  // Suggestion-support precomputes (full-image floods, done in the worker).
  // Optional: absent when there was nothing to compute them for.
  figCells?: FigureCells;
  pocketRegions?: number[];
}

type PendingEntry = { resolve: (v: unknown) => void; reject: (e: Error) => void };

interface Gate {
  busy: boolean;
  queued: { msg: Record<string, unknown>; entries: PendingEntry[] } | null;
}

interface Channel {
  worker: Worker | null;
  pending: Map<number, PendingEntry>;
  seq: number;
  srcIds: WeakMap<Source, number>;
  nextSrcId: number;
  gates: Map<string, Gate>;
}

const makeChannel = (): Channel => ({
  worker: null,
  pending: new Map(),
  seq: 0,
  srcIds: new WeakMap(),
  nextSrcId: 1,
  gates: new Map(),
});
const fg = makeChannel(); // interactive masks
const bg = makeChannel(); // analysis: suggestions, triage, agent

function getWorker(ch: Channel): Worker {
  if (!ch.worker) {
    ch.worker = new Worker(new URL('./maskWorker.ts', import.meta.url), { type: 'module' });
    ch.worker.onmessage = (e: MessageEvent) => {
      const d = e.data as { id: number; error?: string };
      const p = ch.pending.get(d.id);
      if (!p) return;
      ch.pending.delete(d.id);
      if (d.error) p.reject(new Error(d.error));
      else p.resolve(e.data);
    };
    ch.worker.onerror = (e: ErrorEvent) => {
      const err = new Error(e.message || 'mask worker error');
      for (const p of ch.pending.values()) p.reject(err);
      ch.pending.clear();
      ch.gates.clear();
    };
  }
  return ch.worker;
}

function ensureSource(ch: Channel, src: Source): number {
  let id = ch.srcIds.get(src);
  if (id == null) {
    id = ch.nextSrcId++;
    ch.srcIds.set(src, id);
    const gray = new Uint8ClampedArray(src.gray); // copy: main thread keeps its own
    getWorker(ch).postMessage({ type: 'source', srcId: id, gray, w: src.w, h: src.h }, [gray.buffer]);
  }
  return id;
}

function call<T>(ch: Channel, msg: Record<string, unknown>): Promise<T> {
  const id = ++ch.seq;
  return new Promise<T>((resolve, reject) => {
    ch.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
    getWorker(ch).postMessage({ ...msg, id });
  });
}

// Coalescing call: at most one request per gate key in flight; newer calls
// overwrite the single queued slot and every superseded waiter settles with
// the newest computation's result.
function callGated<T>(ch: Channel, key: string, msg: Record<string, unknown>): Promise<T> {
  let gate = ch.gates.get(key);
  if (!gate) ch.gates.set(key, (gate = { busy: false, queued: null }));
  const g = gate;
  const send = (m: Record<string, unknown>, entries: PendingEntry[]) => {
    const id = ++ch.seq;
    const settle = () => {
      const q = g.queued;
      if (q) {
        g.queued = null;
        send(q.msg, q.entries);
      } else {
        g.busy = false;
      }
    };
    ch.pending.set(id, {
      resolve: (v) => {
        settle();
        for (const en of entries) en.resolve(v);
      },
      reject: (err) => {
        settle();
        for (const en of entries) en.reject(err);
      },
    });
    getWorker(ch).postMessage({ ...m, id });
  };
  return new Promise<T>((resolve, reject) => {
    const entry: PendingEntry = { resolve: resolve as (v: unknown) => void, reject };
    if (g.busy) {
      if (g.queued) {
        g.queued.msg = msg;
        g.queued.entries.push(entry);
      } else {
        g.queued = { msg, entries: [entry] };
      }
      return;
    }
    g.busy = true;
    send(msg, [entry]);
  });
}

async function withSource<T>(ch: Channel, src: Source, run: (srcId: number) => Promise<T>): Promise<T> {
  try {
    return await run(ensureSource(ch, src));
  } catch (err) {
    if ((err as Error).message === 'source not registered') {
      ch.srcIds.delete(src); // worker evicted it — re-register and retry once
      return run(ensureSource(ch, src));
    }
    throw err;
  }
}

export function computeMasksAsync(src: Source, edits: Edits): Promise<Masks> {
  return withSource(fg, src, async (srcId) => {
    const r = await callGated<{ ink: Uint8Array; fill: Uint8Array }>(fg, `masks:${srcId}`, { type: 'masks', srcId, edits });
    return { ink: r.ink, fill: r.fill };
  });
}

export function analyzeAsync(src: Source, edits: Edits): Promise<Analysis> {
  return withSource(bg, src, async (srcId) => {
    const r = await callGated<Analysis & { ink: Uint8Array; fill: Uint8Array }>(bg, `analyze:${srcId}`, {
      type: 'analyze',
      srcId,
      edits,
    });
    return {
      masks: { ink: r.ink, fill: r.fill },
      fillPx: r.fillPx,
      pockets: r.pockets,
      bare: r.bare,
      gaps: r.gaps,
      strays: r.strays,
      figCells: r.figCells,
      pocketRegions: r.pocketRegions,
    };
  });
}

// The curated high-precision detector only: unfilled regions behind hairline
// outline gaps (the label sign, an arm), with ready-to-apply closing strokes.
export function sealAsync(src: Source, edits: Edits): Promise<GapRegion[]> {
  return withSource(bg, src, async (srcId) => {
    const r = await callGated<{ gaps: GapRegion[] }>(bg, `seal:${srcId}`, { type: 'seal', srcId, edits });
    return r.gaps;
  });
}

// Tap-to-fill: locally seal the unfilled spot around (x, y); resolves with the
// closing strokes to apply, or null when nothing seals there. On the fg
// channel — it's a direct user action awaiting a response.
export function fillTapAsync(src: Source, edits: Edits, x: number, y: number): Promise<Stroke[] | null> {
  return withSource(fg, src, async (srcId) => {
    const r = await call<{ strokes: Stroke[] | null }>(fg, { type: 'fillTap', srcId, edits, x, y });
    return r.strokes;
  });
}

// Tap-to-erase: erase polygons for the detached ink component at (x, y) —
// plus, when it's a line-like divider band, its fellow fragments. Null when
// not safely erasable (figure-sized, or on the fill).
export function eraseTapAsync(src: Source, edits: Edits, x: number, y: number): Promise<{ x: number; y: number }[][] | null> {
  return withSource(fg, src, async (srcId) => {
    const r = await call<{ polys: { x: number; y: number }[][] | null }>(fg, { type: 'eraseTap', srcId, edits, x, y });
    return r.polys;
  });
}
