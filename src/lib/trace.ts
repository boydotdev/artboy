// Session recorder ("trace mode"): captures everything about a run — uploads,
// splits, auto-crop decisions, every edit (with the full edit record after it),
// OCR attempts, exports — so a session can be replayed and studied offline.
// Because the pipeline is deterministic (original blob + Edits → result), the
// trace doesn't need per-step bitmaps: the event log + blobs reconstruct the
// product at every step exactly.
//
// Storage: its own IndexedDB store, appended per event, so a reload never
// loses a recording. Export = one ZIP (events.jsonl + blobs/ + meta.json).
import { createStore, set, get, del, keys } from 'idb-keyval';
import JSZip from 'jszip';

const store = createStore('artboy-trace', 'trace');
const FLAG = 'artboy:trace';

export const traceEnabled = (): boolean => localStorage.getItem(FLAG) === '1';
export const setTraceEnabled = (on: boolean): void => localStorage.setItem(FLAG, on ? '1' : '0');

let seq = 0;
let seqReady: Promise<void> | null = null;
// Writes chain so event order in the store matches the order things happened.
let chain: Promise<unknown> = Promise.resolve();

function initSeq(): Promise<void> {
  if (!seqReady) {
    seqReady = keys(store).then((ks) => {
      for (const k of ks) {
        const m = /^ev-(\d+)$/.exec(String(k));
        if (m) seq = Math.max(seq, parseInt(m[1], 10));
        const b = /^blob-(\d+)$/.exec(String(k));
        if (b) seq = Math.max(seq, parseInt(b[1], 10));
      }
    });
  }
  return seqReady;
}

const pad = (n: number) => String(n).padStart(6, '0');

// Record one event. Fire-and-forget; a no-op unless trace mode is on.
// Identical back-to-back events within a second are dropped: React StrictMode
// double-invokes state updaters in dev, which would otherwise log every edit
// twice (a repeated *real* action always differs — another point, another
// stroke — so it still records).
let lastSig = '';
let lastAt = 0;
export function trace(type: string, data: unknown): void {
  if (!traceEnabled()) return;
  const t = Date.now();
  const sig = type + JSON.stringify(data ?? null);
  if (sig === lastSig && t - lastAt < 1000) return;
  lastSig = sig;
  lastAt = t;
  chain = chain
    .then(async () => {
      await initSeq();
      const n = ++seq;
      await set(`ev-${pad(n)}`, { n, t, type, data }, store);
    })
    .catch(() => {});
}

// Record a binary artifact (an upload, a split half, a cut result, a final
// PNG) plus an event pointing at it.
export function traceBlob(kind: string, name: string, blob: Blob, extra?: Record<string, unknown>): void {
  if (!traceEnabled()) return;
  const t = Date.now();
  chain = chain
    .then(async () => {
      await initSeq();
      const n = ++seq;
      const key = `blob-${pad(n)}`;
      await set(key, blob, store);
      await set(`ev-${pad(n)}`, { n, t, type: 'blob', data: { kind, name, key, size: blob.size, mime: blob.type, ...extra } }, store);
    })
    .catch(() => {});
}

export async function traceCount(): Promise<number> {
  const ks = await keys(store);
  return ks.filter((k) => String(k).startsWith('ev-')).length;
}

const extFor = (mime: string) => (mime.includes('jpeg') ? '.jpg' : mime.includes('zip') ? '.zip' : '.png');

export async function exportTraceZip(): Promise<Blob> {
  await chain; // let in-flight writes land
  const ks = (await keys(store)).map(String).sort();
  const zip = new JSZip();
  const events: unknown[] = [];
  const sourceBlobKeys = new Set<string>();
  const storedBlobKeys = ks.filter((k) => k.startsWith('blob-'));
  for (const k of ks) {
    if (!k.startsWith('ev-')) continue;
    const v = await get<{ type?: string; data?: { kind?: string; key?: string } }>(k, store);
    if (v == null) continue;
    events.push(v);
    // Uploads are the only irreducible images. Splits, cuts and finals are
    // deterministic products of the upload + event log; packing every copy
    // made real sessions hundreds of MB and briefly doubled that in memory.
    if (v.type === 'blob' && v.data?.kind === 'upload' && v.data.key) sourceBlobKeys.add(v.data.key);
  }
  for (const k of sourceBlobKeys) {
    const v = await get<Blob>(k, store);
    if (v) zip.file(`blobs/${k}${extFor(v.type ?? '')}`, v);
  }
  zip.file('events.jsonl', events.map((e) => JSON.stringify(e)).join('\n'));
  zip.file(
    'meta.json',
    JSON.stringify(
      {
        exported: new Date().toISOString(),
        ua: navigator.userAgent,
        url: location.href,
        events: events.length,
        sourceBlobs: sourceBlobKeys.size,
        omittedDerivedBlobs: storedBlobKeys.length - sourceBlobKeys.size,
        note: 'Derived split, cut and final images are reconstructed from source uploads plus events.',
      },
      null,
      2,
    ),
  );
  const output = await zip.generateAsync({ type: 'blob' });
  // Once a valid compact archive exists, reclaim legacy derived blobs left by
  // older versions. Their event metadata remains, so replay is unaffected.
  for (const k of storedBlobKeys) if (!sourceBlobKeys.has(k)) await del(k, store);
  return output;
}

export async function clearTrace(): Promise<void> {
  await chain;
  const ks = await keys(store);
  for (const k of ks) await del(k, store);
  seq = 0;
  seqReady = Promise.resolve();
}
