// Worker for the batch text-box remover: decode a PNG, clear its label boxes,
// re-encode it, and make a small preview — all off the main thread so a
// 1000-image batch never janks the page. Requires OffscreenCanvas (2D); the
// client falls back to main-thread processing where it is missing.
import { processTextBoxImage, type TextBoxJobResult } from './textBoxJob';

interface Req {
  id: number;
  blob: Blob;
}

self.onmessage = async (e: MessageEvent<Req>) => {
  const { id, blob } = e.data;
  try {
    const result: TextBoxJobResult = await processTextBoxImage(blob);
    (self as unknown as Worker).postMessage({ id, ok: true, result });
  } catch (err) {
    (self as unknown as Worker).postMessage({ id, ok: false, error: (err as Error).message || String(err) });
  }
};
