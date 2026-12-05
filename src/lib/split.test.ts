import { afterEach, describe, expect, it, vi } from 'vitest';
import { splitTwoPerPage } from './split';

class ImageDataStub {
  readonly data: Uint8ClampedArray;

  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.data = new Uint8ClampedArray(width * height * 4);
  }
}

class CanvasStub {
  width = 0;
  height = 0;
  readonly drawImage = vi.fn();
  readonly putImageData = vi.fn();
  readonly context = {
    drawImage: this.drawImage,
    putImageData: this.putImageData,
    getImageData: (_x: number, _y: number, width: number, height: number) => new ImageData(width, height),
  };

  getContext() {
    return this.context;
  }

  toBlob(callback: (blob: Blob | null) => void) {
    callback(new Blob(['png'], { type: 'image/png' }));
  }
}

describe('scan splitting resources', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('releases the decoder and every decode/encoder canvas after splitting', async () => {
    const canvases: CanvasStub[] = [];
    const bitmap = { width: 6, height: 8, close: vi.fn() };
    vi.stubGlobal('ImageData', ImageDataStub);
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(bitmap));
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag !== 'canvas') throw new Error(`Unexpected element: ${tag}`);
        const canvas = new CanvasStub();
        canvases.push(canvas);
        return canvas;
      },
    });

    const parts = await splitTwoPerPage(new Blob(['scan'], { type: 'image/png' }));

    expect(parts).toHaveLength(2);
    expect(bitmap.close).toHaveBeenCalledOnce();
    expect(canvases).toHaveLength(3);
    expect(canvases.every((canvas) => canvas.width === 0 && canvas.height === 0)).toBe(true);
  });
});
