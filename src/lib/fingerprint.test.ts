import { describe, expect, it } from 'vitest';
import { outputFingerprints, stableJson } from './fingerprint';
import { defaultEdits, type StoredImage } from '../types';

describe('stableJson', () => {
  it('canonicalizes property order at every depth', () => {
    expect(stableJson({ z: 1, a: { y: 2, x: [3, { b: 4, a: 5 }] } })).toBe(
      stableJson({ a: { x: [3, { a: 5, b: 4 }], y: 2 }, z: 1 }),
    );
  });

  it('preserves meaningful array order and values', () => {
    expect(stableJson({ points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] })).not.toBe(
      stableJson({ points: [{ x: 3, y: 4 }, { x: 1, y: 2 }] }),
    );
  });
});

describe('outputFingerprints', () => {
  const image = (): StoredImage => ({
    id: 'one',
    name: 'Ada Lovelace',
    blob: new Blob(['source']),
    sourceFingerprint: 'known-source',
    edits: defaultEdits(128),
    status: 'accepted',
    order: 1,
  });
  const state = { assets: [], artOrder: 0, artPlace: { cx: 0.5, cy: 0.5, scale: 1, rotation: 0 } };

  it('changes the exact image identity for edits and shared placement', async () => {
    const base = await outputFingerprints(image(), state);
    const edited = image();
    edited.edits = { ...edited.edits, color: '#112233' };
    const editResult = await outputFingerprints(edited, state);
    const movedResult = await outputFingerprints(image(), { ...state, artPlace: { ...state.artPlace, cx: 0.6 } });

    expect(editResult.editFingerprint).not.toBe(base.editFingerprint);
    expect(editResult.imageFingerprint).not.toBe(base.imageFingerprint);
    expect(movedResult.assetFingerprint).not.toBe(base.assetFingerprint);
    expect(movedResult.imageFingerprint).not.toBe(base.imageFingerprint);
  });

  it('reuses the render identity across a rename but invalidates the image identity', async () => {
    const base = await outputFingerprints(image(), state);
    const renamed = { ...image(), name: 'Grace Hopper' };
    const result = await outputFingerprints(renamed, state);
    expect(result.renderFingerprint).toBe(base.renderFingerprint);
    expect(result.imageFingerprint).not.toBe(base.imageFingerprint);
  });

  it('keeps low-resolution preview maintenance out of output identity', async () => {
    const before = await outputFingerprints(image(), state);
    const withThumbnail = { ...image(), thumbnail: new Blob(['tiny preview']) };
    const after = await outputFingerprints(withThumbnail, state);

    expect(after).toEqual(before);
  });
});
