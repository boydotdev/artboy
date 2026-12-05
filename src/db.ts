import { createStore, set, get, del, keys } from 'idb-keyval';
import type { Asset, StoredImage } from './types';

// One IndexedDB store; each StoredImage keyed by id. Blobs persist natively.
const store = createStore('artboy-db', 'images');

// Shared assets live in their own database: idb-keyval can't add a second
// object store to an existing DB (it always opens at version 1).
const assetStore = createStore('artboy-assets', 'assets');

export async function saveImage(rec: StoredImage): Promise<void> {
  await set(rec.id, rec, store);
}

export async function loadAll(): Promise<StoredImage[]> {
  const ks = await keys(store);
  const recs = await Promise.all(ks.map((k) => get<StoredImage>(k as IDBValidKey, store)));
  return recs.filter((r): r is StoredImage => !!r).sort((a, b) => a.order - b.order);
}

export async function removeImage(id: string): Promise<void> {
  await del(id, store);
}

export async function saveAsset(rec: Asset): Promise<void> {
  await set(rec.id, rec, assetStore);
}

export async function loadAssets(): Promise<Asset[]> {
  const ks = await keys(assetStore);
  const recs = await Promise.all(ks.map((k) => get<Asset>(k as IDBValidKey, assetStore)));
  return recs.filter((r): r is Asset => !!r).sort((a, b) => a.order - b.order);
}

export async function removeAsset(id: string): Promise<void> {
  await del(id, assetStore);
}
