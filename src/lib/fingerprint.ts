import type { Asset, Edits, StoredImage } from '../types';
import type { Placement } from './layers';

const enc = new TextEncoder();

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256(value: Blob | string): Promise<string> {
  const bytes = typeof value === 'string' ? enc.encode(value) : new Uint8Array(await value.arrayBuffer());
  return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

// Objects used here contain only arrays, primitives, and plain records. Sorting
// record keys makes fingerprints independent of property insertion order.
export function stableJson(value: unknown): string {
  if (value == null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(rec[key])}`)
    .join(',')}}`;
}

export async function sourceFingerprint(im: Pick<StoredImage, 'blob' | 'sourceFingerprint'>): Promise<string> {
  return im.sourceFingerprint ?? sha256(im.blob);
}

export async function editFingerprint(edits: Edits): Promise<string> {
  return sha256(stableJson(edits));
}

export interface GlobalOutputState {
  assets: Asset[];
  artOrder: number;
  artPlace: Placement;
}

export async function assetFingerprint(state: GlobalOutputState): Promise<string> {
  const assets = await Promise.all(
    [...state.assets]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(async (asset) => ({
        id: asset.id,
        source: asset.sourceFingerprint ?? (await sha256(asset.blob)),
        order: asset.order,
        cx: asset.cx,
        cy: asset.cy,
        scale: asset.scale,
        rotation: asset.rotation,
        visible: asset.visible,
      })),
  );
  return sha256(stableJson({ assets, artOrder: state.artOrder, artPlace: state.artPlace }));
}

export interface OutputFingerprints {
  sourceFingerprint: string;
  editFingerprint: string;
  assetFingerprint: string;
  renderFingerprint: string;
  imageFingerprint: string;
}

export async function outputFingerprints(im: StoredImage, state: GlobalOutputState): Promise<OutputFingerprints> {
  const [source, edits, assets] = await Promise.all([sourceFingerprint(im), editFingerprint(im.edits), assetFingerprint(state)]);
  // Render version changes whenever output semantics change. Names are excluded
  // from renderFingerprint so a rename can reuse the exact same PNG blob.
  // v3: per-scan baked rotation plus asymmetric 60px side / 30px vertical framing.
  const renderFingerprint = await sha256(stableJson({ version: 3, source, edits, assets, dpi: 300, pad: { x: 60, y: 30 } }));
  const imageFingerprint = await sha256(stableJson({ imageId: im.id, name: im.name, renderFingerprint }));
  return {
    sourceFingerprint: source,
    editFingerprint: edits,
    assetFingerprint: assets,
    renderFingerprint,
    imageFingerprint,
  };
}
