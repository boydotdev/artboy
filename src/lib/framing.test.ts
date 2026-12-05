import { describe, expect, it } from 'vitest';
import { defaultEdits } from '../types';
import { fitArtworkCrop, offsetEditsForCrop } from './framing';

function masks(w: number, h: number) {
  return { ink: new Uint8Array(w * h), fill: new Uint8Array(w * h) };
}

function mark(mask: Uint8Array, w: number, x: number, y: number) {
  mask[y * w + x] = 1;
}

describe('fitArtworkCrop', () => {
  it('ignores isolated scan-edge ink when choosing horizontal bounds', () => {
    const w = 200;
    const h = 120;
    const { ink, fill } = masks(w, h);
    for (let y = 5; y <= 110; y++) {
      mark(ink, w, 2, y);
      mark(fill, w, 2, y); // fill masks can overlap black ink in the pipeline
    }
    mark(fill, w, 80, 30);
    mark(fill, w, 119, 90);

    expect(fitArtworkCrop(ink, fill, w, h, 10, 0)).toEqual({ x: 70, y: 5, w: 60, h: 106 });
  });

  it('applies 60px side padding and 30px vertical padding independently', () => {
    const w = 260;
    const h = 200;
    const { ink, fill } = masks(w, h);
    mark(fill, w, 80, 70);
    mark(fill, w, 120, 110);
    mark(ink, w, 100, 40);
    mark(ink, w, 100, 140);

    expect(fitArtworkCrop(ink, fill, w, h, 60, 30)).toEqual({ x: 20, y: 10, w: 161, h: 161 });
  });

  it('falls back to visible ink for horizontal bounds when there is no fill', () => {
    const w = 80;
    const h = 60;
    const { ink, fill } = masks(w, h);
    mark(ink, w, 20, 10);
    mark(ink, w, 40, 30);

    expect(fitArtworkCrop(ink, fill, w, h, 5, 6)).toEqual({ x: 15, y: 4, w: 31, h: 33 });
  });

  it('clamps padding at every image edge', () => {
    const w = 100;
    const h = 80;
    const { ink, fill } = masks(w, h);
    mark(fill, w, 3, 2);
    mark(fill, w, 97, 78);

    expect(fitArtworkCrop(ink, fill, w, h, 60, 30)).toEqual({ x: 0, y: 0, w, h });
  });

  it('returns null when no processed artwork is visible', () => {
    const { ink, fill } = masks(20, 10);
    expect(fitArtworkCrop(ink, fill, 20, 10, 60, 30)).toBeNull();
  });
});

describe('offsetEditsForCrop', () => {
  it('shifts every point-bearing correction while leaving graft translation relative', () => {
    const edits = {
      ...defaultEdits(128),
      strokes: [{ points: [{ x: 12, y: 23 }], size: 2 }],
      seals: [{ points: [{ x: 14, y: 25 }], size: 3 }],
      reopens: [{ x: 16, y: 27 }],
      erases: [[{ x: 18, y: 29 }]],
      cutouts: [[{ x: 20, y: 31 }]],
      paints: [{ points: [{ x: 22, y: 33 }], size: 4 }],
      unpaints: [{ points: [{ x: 24, y: 35 }], size: 5 }],
      grafts: [{ src: [{ x: 26, y: 37 }], dx: 7, dy: -9 }],
    };

    const shifted = offsetEditsForCrop(edits, 10, 20);

    expect(shifted.strokes[0].points[0]).toEqual({ x: 2, y: 3 });
    expect(shifted.seals?.[0].points[0]).toEqual({ x: 4, y: 5 });
    expect(shifted.reopens[0]).toEqual({ x: 6, y: 7 });
    expect(shifted.erases?.[0][0]).toEqual({ x: 8, y: 9 });
    expect(shifted.cutouts?.[0][0]).toEqual({ x: 10, y: 11 });
    expect(shifted.paints?.[0].points[0]).toEqual({ x: 12, y: 13 });
    expect(shifted.unpaints?.[0].points[0]).toEqual({ x: 14, y: 15 });
    expect(shifted.grafts?.[0]).toEqual({ src: [{ x: 16, y: 17 }], dx: 7, dy: -9 });
  });
});
