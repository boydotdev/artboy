import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { trimToContent } from './pipeline';

beforeAll(() => {
  vi.stubGlobal('ImageData', class {
    readonly width: number;
    readonly height: number;
    readonly data: Uint8ClampedArray;

    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
      this.data = new Uint8ClampedArray(width * height * 4);
    }
  });
});

afterAll(() => vi.unstubAllGlobals());

function imageWithContent(w: number, h: number): ImageData {
  const img = new ImageData(w, h);
  for (let y = 3; y <= 6; y++) {
    for (let x = 4; x <= 5; x++) img.data[(y * w + x) * 4 + 3] = 255;
  }
  return img;
}

describe('trimToContent', () => {
  it('preserves the existing uniform numeric padding behavior', () => {
    const trimmed = trimToContent(imageWithContent(12, 10), 2);
    expect({ w: trimmed.width, h: trimmed.height }).toEqual({ w: 6, h: 8 });
  });

  it('accepts independent horizontal and vertical padding', () => {
    const trimmed = trimToContent(imageWithContent(12, 10), { x: 3, y: 1 });
    expect({ w: trimmed.width, h: trimmed.height }).toEqual({ w: 8, h: 6 });
  });
});
