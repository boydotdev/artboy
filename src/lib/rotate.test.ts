import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { defaultEdits, type Edits } from '../types';
import { rotateEditsCW, rotateImageDataCW } from './rotate';

class ImageDataStub {
  readonly data: Uint8ClampedArray;

  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.data = new Uint8ClampedArray(width * height * 4);
  }
}

const edits = (overrides: Partial<Edits> = {}): Edits => ({
  ...defaultEdits(128),
  ...overrides,
});

describe('rotateImageDataCW', () => {
  beforeAll(() => vi.stubGlobal('ImageData', ImageDataStub));
  afterAll(() => vi.unstubAllGlobals());

  it('swaps dimensions and maps every pixel clockwise', () => {
    const src = new ImageData(3, 2);
    [1, 2, 3, 4, 5, 6].forEach((value, index) => {
      src.data[index * 4] = value;
      src.data[index * 4 + 3] = 255;
    });

    const rotated = rotateImageDataCW(src);

    expect([rotated.width, rotated.height]).toEqual([2, 3]);
    expect(Array.from(rotated.data).filter((_, index) => index % 4 === 0)).toEqual([4, 1, 5, 2, 6, 3]);
    expect(Array.from(rotated.data).filter((_, index) => index % 4 === 3)).toEqual([255, 255, 255, 255, 255, 255]);
  });
});

describe('rotateEditsCW', () => {
  it('maps every point-bearing edit around the old image height', () => {
    const rotated = rotateEditsCW(
      edits({
        strokes: [{ points: [{ x: 2, y: 3 }], size: 4 }],
        seals: [{ points: [{ x: 4, y: 5 }], size: 6 }],
        reopens: [{ x: 6, y: 7 }],
        erases: [[{ x: 8, y: 1 }]],
        cutouts: [[{ x: 3, y: 4 }]],
        paints: [{ points: [{ x: 5, y: 6 }], size: 7 }],
        unpaints: [{ points: [{ x: 7, y: 8 }], size: 9 }],
      }),
      10,
    );

    expect(rotated.strokes).toEqual([{ points: [{ x: 6, y: 2 }], size: 4 }]);
    expect(rotated.seals).toEqual([{ points: [{ x: 4, y: 4 }], size: 6 }]);
    expect(rotated.reopens).toEqual([{ x: 2, y: 6 }]);
    expect(rotated.erases).toEqual([[{ x: 8, y: 8 }]]);
    expect(rotated.cutouts).toEqual([[{ x: 5, y: 3 }]]);
    expect(rotated.paints).toEqual([{ points: [{ x: 3, y: 5 }], size: 7 }]);
    expect(rotated.unpaints).toEqual([{ points: [{ x: 1, y: 7 }], size: 9 }]);
  });

  it('remaps edge crops clockwise', () => {
    const rotated = rotateEditsCW(
      edits({ edgeCrop: { top: 10, right: 20, bottom: 30, left: 40 } }),
      100,
    );

    expect(rotated.edgeCrop).toEqual({ top: 40, right: 10, bottom: 20, left: 30 });
  });

  it('rotates the crop rectangle and swaps its dimensions', () => {
    const rotated = rotateEditsCW(
      edits({ cropRect: { x: 20, y: 30, w: 40, h: 50 } }),
      200,
    );

    expect(rotated.cropRect).toEqual({ x: 120, y: 20, w: 50, h: 40 });
  });

  it('rotates graft source pixels and its translation vector', () => {
    const rotated = rotateEditsCW(
      edits({ grafts: [{ src: [{ x: 12, y: 34 }], dx: 7, dy: -11 }] }),
      100,
    );

    expect(rotated.grafts).toEqual([{ src: [{ x: 65, y: 12 }], dx: 11, dy: 7 }]);
  });
});
