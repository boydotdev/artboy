import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class ImageDataStub {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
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

function stubCanvasDocument(canvases: CanvasStub[]) {
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`Unexpected element: ${tag}`);
      const canvas = new CanvasStub();
      canvases.push(canvas);
      return canvas;
    },
  });
}

describe('blob decoding resources', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('ImageData', ImageDataStub);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('closes ImageBitmap and releases the decode canvas immediately', async () => {
    const canvases: CanvasStub[] = [];
    stubCanvasDocument(canvases);
    const bitmap = { width: 4, height: 3, close: vi.fn() };
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(bitmap));
    const { decode } = await import('./pipeline');

    const source = await decode(new Blob(['valid image'], { type: 'image/png' }));

    expect({ w: source.w, h: source.h }).toEqual({ w: 4, h: 3 });
    expect(canvases[0].drawImage).toHaveBeenCalledWith(bitmap, 0, 0);
    expect(bitmap.close).toHaveBeenCalledOnce();
    expect({ width: canvases[0].width, height: canvases[0].height }).toEqual({ width: 0, height: 0 });
  });

  it('falls back to an image element and avoids the rejected bitmap path for the rest of the session', async () => {
    const canvases: CanvasStub[] = [];
    const images: Array<{
      naturalWidth: number;
      naturalHeight: number;
      width: number;
      height: number;
      decoding: string;
      onload: (() => void) | null;
      onerror: (() => void) | null;
      src: string;
      removeAttribute: ReturnType<typeof vi.fn>;
    }> = [];
    const createObjectURL = vi.fn(() => `blob:test-${images.length}`);
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag === 'canvas') {
          const canvas = new CanvasStub();
          canvases.push(canvas);
          return canvas;
        }
        if (tag === 'img') {
          const image = {
            naturalWidth: 5,
            naturalHeight: 2,
            width: 0,
            height: 0,
            decoding: '',
            onload: null as (() => void) | null,
            onerror: null as (() => void) | null,
            removeAttribute: vi.fn(),
            _src: '',
            get src() {
              return this._src;
            },
            set src(value: string) {
              this._src = value;
              queueMicrotask(() => this.onload?.());
            },
          };
          images.push(image);
          return image;
        }
        throw new Error(`Unexpected element: ${tag}`);
      },
    });
    const createBitmap = vi.fn().mockRejectedValue(new DOMException('Blob decoder unavailable'));
    vi.stubGlobal('createImageBitmap', createBitmap);
    const { decode } = await import('./pipeline');

    const sources = [];
    for (let index = 0; index < 44; index++) {
      sources.push(await decode(new Blob([`image-${index}`], { type: 'image/png' })));
    }

    expect(sources.every((source) => source.w === 5 && source.h === 2)).toBe(true);
    expect(createBitmap).toHaveBeenCalledOnce();
    expect(createObjectURL).toHaveBeenCalledTimes(44);
    expect(revokeObjectURL).toHaveBeenCalledTimes(44);
    expect(images.every((image) => image.removeAttribute.mock.calls.some(([name]) => name === 'src'))).toBe(true);
    expect(canvases.every((canvas) => canvas.width === 0 && canvas.height === 0)).toBe(true);
  });

  it('releases the PNG encoder canvas as soon as encoding completes', async () => {
    const canvases: CanvasStub[] = [];
    stubCanvasDocument(canvases);
    const { exportPNG } = await import('./pipeline');

    const blob = await exportPNG(new ImageData(6, 7));

    expect(blob.type).toBe('image/png');
    expect({ width: canvases[0].width, height: canvases[0].height }).toEqual({ width: 0, height: 0 });
  });

  it('encodes only a bounded preview canvas for a full-resolution thumbnail', async () => {
    const canvases: CanvasStub[] = [];
    stubCanvasDocument(canvases);
    const { thumbnailPNG } = await import('./pipeline');

    await thumbnailPNG(new ImageData(400, 200), 100);

    const preview = canvases[0].putImageData.mock.calls[0][0] as ImageData;
    expect({ width: preview.width, height: preview.height }).toEqual({ width: 100, height: 50 });
    expect({ width: canvases[0].width, height: canvases[0].height }).toEqual({ width: 0, height: 0 });
  });

  it('releases both canvases for every preview in a 44-image migration batch', async () => {
    const canvases: CanvasStub[] = [];
    stubCanvasDocument(canvases);
    const bitmap = { width: 400, height: 200, close: vi.fn() };
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(bitmap));
    const { thumbnailPNGFromBlob } = await import('./pipeline');

    for (let index = 0; index < 44; index++) {
      await thumbnailPNGFromBlob(new Blob([`image-${index}`], { type: 'image/png' }), 100);
    }

    expect(bitmap.close).toHaveBeenCalledTimes(44);
    expect(canvases).toHaveLength(88);
    expect(canvases.every((canvas) => canvas.width === 0 && canvas.height === 0)).toBe(true);
  });
});
