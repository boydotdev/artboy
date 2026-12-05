// Masks cache — the fix for the "Processing…" spinner when flipping between
// scans. Masks are a pure function of (source, pipeline-relevant edits), so
// once computed they can be served instead of re-running the ~10-pass pipeline
// on every image switch:
//
//  - in-memory LRU (byte-budgeted): instant flips between recently viewed scans
//  - IndexedDB, gzip-compressed: instant-ish flips for every finished scan,
//    across evictions and reloads (binary masks gzip to a few hundred KB)
//
// Both layers key on pipelineKey(edits, sourceFingerprint); source replacement
// or any pipeline-relevant edit produces a new key, so a hit is always exact.
// Color/crop changes don't invalidate.
import { createStore, set, get, del } from 'idb-keyval';
import type { Masks } from './pipeline';
import type { Edits } from '../types';

// Own database: idb-keyval can't add a second store to an existing DB.
const store = createStore('artboy-masks', 'masks');

// The slice of Edits that computeMasks actually reads.
export function pipelineKey(e: Edits, sourceFingerprint = 'legacy-source'): string {
  return JSON.stringify([
    sourceFingerprint,
    e.threshold,
    e.closeRadius,
    typeof e.edgeClean === 'number' ? e.edgeClean : 2,
    e.despeckle ? 1 : 0,
    e.strokes,
    e.seals ?? [],
    e.reopens,
    e.erases ?? [],
    e.cutouts ?? [],
    e.paints ?? [],
    e.unpaints ?? [],
    e.grafts ?? [],
  ]);
}

// --- In-memory layer ---------------------------------------------------------

const mem = new Map<string, { key: string; masks: Masks }>();
const MEM_BUDGET = 48 << 20; // total bytes of cached masks (2 bytes/px/image)

export function memGet(id: string, key: string): Masks | null {
  const hit = mem.get(id);
  if (!hit || hit.key !== key) return null;
  mem.delete(id); // refresh recency
  mem.set(id, hit);
  return hit.masks;
}

export function memPut(id: string, key: string, masks: Masks): void {
  mem.delete(id);
  mem.set(id, { key, masks });
  let bytes = 0;
  for (const v of mem.values()) bytes += v.masks.ink.length * 2;
  for (const k of mem.keys()) {
    if (bytes <= MEM_BUDGET || k === id) break;
    bytes -= mem.get(k)!.masks.ink.length * 2;
    mem.delete(k);
  }
}

export function memDrop(id: string): void {
  mem.delete(id);
}

// --- Persistent layer ----------------------------------------------------------

interface StoredMasks {
  key: string;
  w: number;
  h: number;
  ink: Blob;
  fill: Blob;
  raw?: boolean; // stored uncompressed (browser without CompressionStream)
}

const canZip = typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined';

function pack(m: Uint8Array): Promise<Blob> {
  const blob = new Blob([m as unknown as BlobPart]);
  if (!canZip) return Promise.resolve(blob);
  return new Response(blob.stream().pipeThrough(new CompressionStream('gzip'))).blob();
}

async function unpack(b: Blob, raw: boolean | undefined): Promise<Uint8Array> {
  const plain = raw || !canZip ? b : await new Response(b.stream().pipeThrough(new DecompressionStream('gzip'))).blob();
  return new Uint8Array(await plain.arrayBuffer());
}

export async function idbGetMasks(id: string, key: string, w: number, h: number): Promise<Masks | null> {
  try {
    const rec = await get<StoredMasks>(id, store);
    if (!rec || rec.key !== key || rec.w !== w || rec.h !== h) return null;
    const [ink, fill] = await Promise.all([unpack(rec.ink, rec.raw), unpack(rec.fill, rec.raw)]);
    if (ink.length !== w * h || fill.length !== w * h) return null;
    return { ink, fill };
  } catch {
    return null; // cache miss on any failure — the pipeline recomputes
  }
}

// Debounced per image: rapid edits shouldn't gzip 2 full masks per stroke.
const putTimers = new Map<string, ReturnType<typeof setTimeout>>();
let writeTail = Promise.resolve();

async function storeMasks(id: string, key: string, w: number, h: number, masks: Masks): Promise<void> {
  // Encode sequentially. Two simultaneous CompressionStreams temporarily hold
  // both full masks and increase the peak precisely when a large batch is
  // already under pressure.
  const ink = await pack(masks.ink);
  const fill = await pack(masks.fill);
  await set(id, { key, w, h, ink, fill, raw: !canZip } satisfies StoredMasks, store);
}

function enqueueWrite(work: () => Promise<void>): Promise<void> {
  const queued = writeTail.then(work, work);
  writeTail = queued.catch(() => {});
  return queued;
}

export function idbPutMasks(id: string, key: string, w: number, h: number, masks: Masks): void {
  const t = putTimers.get(id);
  if (t) clearTimeout(t);
  putTimers.set(
    id,
    setTimeout(async () => {
      putTimers.delete(id);
      await enqueueWrite(() => storeMasks(id, key, w, h, masks)).catch(() => {
        /* cache write failure is harmless */
      });
    }, 1200),
  );
}

// Batch triage calls this awaited form item-by-item. That prevents dozens of
// full-resolution mask pairs from accumulating behind delayed compression.
export async function idbPutMasksNow(id: string, key: string, w: number, h: number, masks: Masks): Promise<void> {
  const timer = putTimers.get(id);
  if (timer) clearTimeout(timer);
  putTimers.delete(id);
  await enqueueWrite(() => storeMasks(id, key, w, h, masks)).catch(() => {
    /* cache write failure is harmless */
  });
}

export function idbDropMasks(id: string): void {
  const t = putTimers.get(id);
  if (t) clearTimeout(t);
  putTimers.delete(id);
  void del(id, store).catch(() => {});
}
