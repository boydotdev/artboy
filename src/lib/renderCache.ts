import { createStore, del, get, keys, set } from 'idb-keyval';

const store = createStore('artboy-render-cache', 'renders');
const memory = new Map<string, Blob>();
const MAX_PERSISTED = 80;

interface CachedRender {
  blob: Blob;
  createdAt: number;
}

export async function getCachedRender(fingerprint: string): Promise<Blob | null> {
  const hit = memory.get(fingerprint);
  if (hit) return hit;
  try {
    const rec = await get<CachedRender>(fingerprint, store);
    if (!rec?.blob) return null;
    memory.set(fingerprint, rec.blob);
    return rec.blob;
  } catch {
    return null;
  }
}

export async function putCachedRender(fingerprint: string, blob: Blob): Promise<void> {
  memory.set(fingerprint, blob);
  try {
    await set(fingerprint, { blob, createdAt: Date.now() } satisfies CachedRender, store);
    const all = await keys(store);
    if (all.length <= MAX_PERSISTED) return;
    const records = await Promise.all(
      all.map(async (key) => ({ key, rec: await get<CachedRender>(key, store) })),
    );
    records.sort((a, b) => (a.rec?.createdAt ?? 0) - (b.rec?.createdAt ?? 0));
    for (const old of records.slice(0, all.length - MAX_PERSISTED)) {
      memory.delete(String(old.key));
      await del(old.key, store);
    }
  } catch {
    // Caching is an optimization; quota/private-mode failures never block export.
  }
}
