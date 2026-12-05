// Handwriting/text OCR to auto-name imported scans. Tesseract.js runs entirely
// in its own worker (off the main thread), created lazily and reused for the
// session. Recognition of hand-lettered ink surrounded by sketch lines is
// imperfect — we keep only reasonably-confident word tokens so that a scan where
// nothing reads cleanly keeps its original name rather than getting garbage.
import { createWorker, PSM, type Worker } from 'tesseract.js';

let workerP: Promise<Worker> | null = null;

function getWorker(): Promise<Worker> {
  if (!workerP) {
    workerP = createWorker('eng').then(async (w) => {
      // Sparse text: find as much text as possible across the page.
      await w.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT });
      return w;
    });
  }
  return workerP;
}

// Keep letters, numbers and a little punctuation; strip anything unsafe for a
// filename; collapse whitespace; cap length; upper-case (house naming style).
function sanitize(s: string): string {
  return s
    .replace(/[\r\n]+/g, ' ')
    .replace(/[^\p{L}\p{N} .,'’\-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
    .replace(/[ .]+$/, '')
    .toUpperCase();
}

interface OcrWord {
  text: string;
  confidence: number;
}

// v7 nests words in blocks → paragraphs → lines → words (data.words is empty).
function flattenWords(data: unknown): OcrWord[] {
  const out: OcrWord[] = [];
  const blocks = (data as { blocks?: unknown[] }).blocks ?? [];
  for (const b of blocks as { paragraphs?: unknown[] }[]) {
    for (const p of b.paragraphs ?? []) {
      for (const l of (p as { lines?: unknown[] }).lines ?? []) {
        for (const w of (l as { words?: OcrWord[] }).words ?? []) out.push(w);
      }
    }
  }
  return out;
}

// Recognize an image and return its text as a single line, in reading order,
// filtered to reasonably-confident, non-trivial word tokens. '' when nothing
// usable is found (caller then keeps the existing filename).
// requireWord: when true (auto-naming a whole scan), only accept results that
// contain a real 3+ letter word so noise doesn't clobber the clean name. Set
// false when the user has deliberately drawn a box around text — then take
// whatever confident text is there (including bare numbers/years).
export async function ocrFilename(image: Blob | HTMLCanvasElement, requireWord = true): Promise<string> {
  const worker = await getWorker();
  const { data } = await worker.recognize(image, {}, { blocks: true });
  const minConf = requireWord ? 55 : 40;
  const words = flattenWords(data).filter(
    (w) => w.confidence >= minConf && w.text.trim().length >= 1 && /[\p{L}\p{N}]/u.test(w.text),
  );
  const text = sanitize(words.map((w) => w.text.trim()).join(' '));
  return requireWord && !/\p{L}{3,}/u.test(text) ? '' : text;
}

// --- Vision-model OCR (OpenRouter) ---------------------------------------
// Tesseract can't read hand-lettering; a vision model can. When the user has
// an OpenRouter key (the same one the Auto-fix agent uses), OCR goes through
// a vision model instead, with Tesseract as the offline fallback.
//
// Model: gemma-3-27b-it. Benchmarked 2026-07-04 against a slate of cheap
// vision models on 7 labelled test scans — it read all 7 names correctly with
// the prompt below (matching Sonnet), at ~0.003¢/read (~67× cheaper than
// claude-sonnet-5) and ~750ms (~4.7× faster). The smaller gemma-3-12b was
// cheaper still but couldn't read the hardest scan ("Meb Keflezighi"), and
// ministral-8b started guessing "Priscilla" for "Priscah" — a world-knowledge
// substitution we specifically prompt against.
const OCR_MODEL = 'google/gemma-3-27b-it';
const OR_URL = 'https://openrouter.ai/api/v1/chat/completions';

// What to extract. 'name': auto-naming a whole scan — the person's name only
// (a label may also carry facts like "winner in 2010", which don't belong in
// a filename). 'region': the user boxed exactly the text they want.
//
// Both prompts are deliberately world-knowledge-free: faithful, letter-for-
// letter transcription of the ink, NOT best-guess correction against known
// people. The tool is for portraits of anyone (elite runners or regular
// folks), so the model must never "fix" a name it thinks it recognizes.
export type OcrMode = 'name' | 'region';

const PROMPTS: Record<OcrMode, string> = {
  name: 'This is a scanned hand-lettered label from an ink portrait drawing. Read the person’s full NAME and transcribe it exactly as written, letter for letter. The name may be written across two or more lines — include every part of it. Look carefully at each letter. Reply with ONLY the name on one line; do not include places, years, or descriptions (e.g. "winner in 2010"), and leave out any country name or abbreviation that appears on the runner’s jersey or clothing (e.g. "USA", "KEN", "GBR", "ETH"); do not correct spelling or guess based on anyone you might recognize — copy the letters as drawn; ignore crossed-out text. Reply with nothing if no legible name.',
  region: 'Transcribe the hand-lettered text in this image exactly as written, letter for letter. Look carefully at each letter. Copy the letters as drawn; do not correct spelling or guess based on anyone you might recognize; ignore crossed-out text. Reply with ONLY the transcription on one line, no quotes or commentary. Reply with nothing if no legible text.',
};

// Render the input to a data URL: canvases as-is (already a tight crop),
// blobs downscaled to ~1400px JPEG so a whole phone photo stays cheap.
async function toDataUrl(image: Blob | HTMLCanvasElement): Promise<string> {
  if (image instanceof HTMLCanvasElement) return image.toDataURL('image/png');
  const bmp = await createImageBitmap(image);
  const scale = Math.min(1, 1400 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(bmp.width * scale));
  c.height = Math.max(1, Math.round(bmp.height * scale));
  try {
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(bmp, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.85);
  } finally {
    bmp.close?.();
    c.width = 0;
    c.height = 0;
  }
}

export async function ocrVision(image: Blob | HTMLCanvasElement, apiKey: string, mode: OcrMode): Promise<string> {
  const url = await toDataUrl(image);
  const res = await fetch(OR_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://art.boy.dev',
      'X-Title': 'Artboy',
    },
    body: JSON.stringify({
      model: OCR_MODEL,
      max_tokens: 100,
      temperature: 0,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: PROMPTS[mode] },
            { type: 'image_url', image_url: { url } },
          ],
        },
      ],
    }),
  });
  if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${(await res.text()).slice(0, 120)}`);
  const j = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  return sanitize(String(j.choices?.[0]?.message?.content ?? ''));
}

// The one OCR entry point: vision model when a key is available (its verdict
// is final — it reads handwriting far better than Tesseract, so an empty
// answer means "no text", not "try worse OCR"); Tesseract only when there is
// no key or the network call itself failed.
export async function ocrSmart(
  image: Blob | HTMLCanvasElement,
  apiKey: string,
  requireWord = true,
  mode: OcrMode = 'region',
): Promise<{ text: string; via: 'vision' | 'tesseract' }> {
  if (apiKey) {
    try {
      return { text: await ocrVision(image, apiKey, mode), via: 'vision' };
    } catch {
      /* network/auth failure → offline fallback below */
    }
  }
  return { text: await ocrFilename(image, requireWord), via: 'tesseract' };
}
