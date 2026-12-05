// Worker: analyze Book-mode drawings off the main thread (see analyze.ts).
import { analyzeImage, type AnalyzedAsset } from './analyze';

interface Req {
  id: number;
  blob: Blob;
  thumbEdge: number;
}

self.onmessage = async (e: MessageEvent<Req>) => {
  const { id, blob, thumbEdge } = e.data;
  try {
    const result: AnalyzedAsset = await analyzeImage(blob, thumbEdge);
    (self as unknown as Worker).postMessage({ id, ok: true, result }, [result.cov.buffer]);
  } catch (err) {
    (self as unknown as Worker).postMessage({ id, ok: false, error: (err as Error).message || String(err) });
  }
};
