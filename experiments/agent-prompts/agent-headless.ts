// Headless Node port of ../../src/agent.ts — the in-browser agentic loop that
// drives inkfill's editing tools via an OpenRouter vision model. Logic is kept
// IDENTICAL to the browser version (tools, prompts, round loop, finish gate,
// no-op detection, image trimming) so experiment results transfer, with three
// substitutions:
//   - workerClient's analyzeAsync/computeMasksAsync -> local synchronous
//     functions replicating the maskWorker 'analyze' branch exactly.
//   - document.createElement('canvas') -> @napi-rs/canvas createCanvas.
//   - deps gains systemExtra / exampleParts for prompt experiments, plus cost
//     capture and a structured result object.
import { createCanvas, ImageData as NapiImageData } from '@napi-rs/canvas';

// pipeline's renderToImageData does `new ImageData(...)` — shim it for Node
// BEFORE the pipeline import below executes (CJS transpile keeps this order).
(globalThis as any).ImageData = NapiImageData;

import * as fs from 'node:fs';
import {
  bareInkRegions,
  computeMasks,
  cropImageData,
  effectiveCrop,
  enclosedPockets,
  floatingInkComponents,
  gapCandidates,
  renderToImageData,
  type GapRegion,
  type Masks,
  type Source,
} from '../../src/lib/pipeline';
import { buildSuggestions } from '../../src/lib/suggest';
import type { Edits, Stroke } from '../../src/types';

const OR_URL = 'https://openrouter.ai/api/v1/chat/completions';

export interface AgentDeps {
  apiKey: string;
  model: string;
  source: Source;
  initialEdits: Edits;
  commit?: (edits: Edits) => void; // optional live-update hook between rounds
  log: (line: string) => void;
  signal: AbortSignal;
  maxRounds?: number;
  // --- experiment knobs ---
  systemExtra?: string; // appended to systemPrompt() output with a blank line
  exampleParts?: { caption: string; imagePath: string }[]; // exemplar message after system
}

export interface AgentToolCall {
  round: number;
  name: string;
  args: Record<string, unknown>;
  result: string;
}

export interface AgentResult {
  edits: Edits; // final edits
  rounds: number;
  cost: number; // accumulated dollars from OpenRouter usage accounting
  finished: boolean;
  finishReason: string;
  checklist: Record<string, unknown> | null;
  toolCalls: AgentToolCall[];
  log: string[];
  durationMs: number;
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | Array<{ type: string; text?: string; image_url?: { url: string } }> | null;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

const TOOLS = [
  fn('set_contrast', 'How much ink is picked up from the scan. Lower keeps only the darkest lines; higher captures lighter/greyer marks. Adjust if the fill is patchy or the figure outline is broken.', {
    threshold: { type: 'integer', minimum: 1, maximum: 254 },
  }, ['threshold']),
  fn('set_seal_gaps', 'Thicken the linework to bridge small gaps so the orange does not leak out of the figure. 0 is off; use sparingly — too high turns the figure into a blob.', {
    radius: { type: 'integer', minimum: 0, maximum: 4 },
  }, ['radius']),
  fn('set_edge_cleanup', 'Remove scanner shadow and divider/ruled lines along the top & bottom margins. 0 off … 3 max.', {
    level: { type: 'integer', minimum: 0, maximum: 3 },
  }, ['level']),
  fn('set_clear_stray_bits', 'Remove small disconnected ink specks and dashed-line remnants.', {
    enabled: { type: 'boolean' },
  }, ['enabled']),
  fn('reopen', 'Turn wrongly-orange enclosed pockets back into background. Every suspicious enclosed orange pocket is marked with a numbered MAGENTA circle in the image. Pass the numbers of the markers that sit on areas which should be background (the akimbo triangle between a bent arm and the torso, gaps between limbs, etc.). Omit a marker only if it is genuinely part of the figure.', {
    ids: { type: 'array', items: { type: 'integer' } },
  }, ['ids']),
  fn('close_gap', 'Seal detected outline gaps by marker number. Numbered GREEN circles (G1, G2, …) mark unfilled areas whose outline has a small OPENING; passing their numbers seals the opening(s) automatically and the area fills in.', {
    ids: { type: 'array', items: { type: 'integer' } },
  }, ['ids']),
  fn('close_gap_manual', 'Only for gaps with NO green marker: draw a short BLACK line across an opening in the figure outline so the orange fill stops leaking out and the area fills in. points is an array of [x,y] vertices (2 or more) tracing the closing stroke, in the shown-image pixels; size is the line thickness in px (3-6 is typical).', {
    points: { type: 'array', items: { type: 'array', items: { type: 'integer' } } },
    size: { type: 'integer', minimum: 1, maximum: 20 },
  }, ['points']),
  fn('remove_stray', 'Delete floating stray marks / crossed-out labels. Compact ink blobs that are NOT part of the figure are marked with numbered YELLOW squares labelled S1, S2, …. Pass the numbers (just the integers) of the ones that should be deleted. The wanted label box is never marked.', {
    ids: { type: 'array', items: { type: 'integer' } },
  }, ['ids']),
  fn('erase_region', 'Delete everything inside a polygon — for unwanted marks that do NOT have a yellow S-marker. points is an array of [x,y] vertices (image pixels shown to you), at least 3.', {
    points: { type: 'array', items: { type: 'array', items: { type: 'integer' } } },
  }, ['points']),
  fn('finish', 'Call ONLY when every checklist category below is genuinely clear and no clear improvement remains. You must affirm each category honestly. If anything is unresolved, do NOT call finish — keep editing.', {
    checklist: {
      type: 'object',
      description: 'Affirm each category is resolved. Use short values like "clear", "none", or "fixed"; if a category is NOT resolved, say so and do not call finish.',
      properties: {
        akimbo_pockets: { type: 'string', description: 'arms-akimbo / trapped triangular pockets reopened' },
        between_leg_gap: { type: 'string', description: 'the pocket between the legs is background, not orange' },
        open_extremities: { type: 'string', description: 'hands, fingers, feet, leg-tips, ears are all closed and filled' },
        limbs_filled: { type: 'string', description: 'each arm, each leg, torso, head and the label box are solid orange' },
        stray_bits: { type: 'string', description: 'no stray specks, dashes, or ruled-line remnants remain' },
        background_clean: { type: 'string', description: 'background outside the figure is white, not orange' },
      },
      required: ['akimbo_pockets', 'between_leg_gap', 'open_extremities', 'limbs_filled', 'stray_bits', 'background_clean'],
    },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    reason: { type: 'string' },
    justification: { type: 'string', description: 'if any green gap markers or bare unfilled regions remain, name each one and why it is intentionally left (e.g. "G2 is deliberate negative space") — required to finish with defects outstanding' },
  }, ['checklist', 'confidence']),
];

function fn(name: string, description: string, properties: Record<string, unknown>, required: string[]) {
  return { type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } };
}

function systemPrompt(): string {
  return [
    'You perfect a scanned ink portrait that has been auto-converted into a flat-orange-filled figure with the black linework preserved (shown to you on a white background). The subject is usually a running figure with a rectangular label box of text.',
    '',
    'A GOOD result:',
    '- The figure (body, limbs, head) and the label box are solidly filled orange, with the black lines on top.',
    '- The background outside the figure is white — NOT orange.',
    '- Enclosed pockets that are really background (the gap between an arm and the torso, letter holes) are NOT orange.',
    '- No stray specks or leftover ruled lines floating in the margins.',
    '',
    'PROBLEM A — unfilled regions (under-fill). The fill only works inside a fully CLOSED outline. Check EVERY large region — each arm, each leg, the torso, the head, hands, feet, the label box. Any region showing black lines on bare white/transparent instead of orange has an open outline. GREEN numbered markers (G1, G2, …) show detected gap regions — seal them with close_gap(ids). If a region is unfilled but has no green marker, use close_gap_manual across the opening. A small set_seal_gaps (1–2) can also bridge many hairline gaps at once.',
    '',
    'PROBLEM B — wrongly-filled pockets (over-fill). Numbered MAGENTA circles mark every suspicious enclosed orange pocket (the figure body and label box are NOT marked, so a marker almost always indicates an error): the gap between an arm and the torso, the trapped wedge between arm/body/label, the gap between the two legs — background that wrongly fills orange. Call reopen with the numbers of the markers whose area should be background — usually all of them; skip a number only if that marker clearly sits on a real part of the figure. Do this on every pass until no markers remain.',
    '',
    'PROBLEM C — floating stray marks. Compact ink blobs that are not part of the figure (leftover scribbles, crossed-out labels) are marked with numbered YELLOW squares (S1, S2, …). Call remove_stray with the numbers of the ones that should be deleted. The wanted label box is never marked yellow, so it is safe.',
    '',
    'A cyan coordinate grid is overlaid on every image (lines every 100 px; the blue numbers along the TOP edge are x, along the LEFT edge are y). Coordinates are only needed for close_gap_manual and erase_region — read the nearest gridlines and interpolate. All other tools work by numbered marker.',
    '',
    'INSPECTION-FIRST — on EVERY turn, BEFORE you call any tool, write a short plain-text inspection: enumerate each remaining defect you can see as a brief list of "what + where + which tool fixes it" (e.g. "G2 marks the open left hand → close_gap; marker 3 is an akimbo triangle → reopen; speck top-right near (900,60) → clear_stray_bits"). THEN emit the tool calls for exactly those fixes in the same turn. Never make a tool call you did not first name in your inspection. If you truly see no defects, say so explicitly and call finish.',
    '',
    'VERIFY YOUR LAST CHANGES — from the second turn on I send you TWO images: "PREVIOUS (before your last changes)" and "CURRENT (after your last changes)". Compare them and confirm each fix you intended actually happened. If CURRENT looks identical to PREVIOUS where you expected a change, your last action was a NO-OP — do NOT repeat it; try a different tool, different coordinates, or different marker numbers. I also list what you have applied so far and flag no-ops; never repeat an action that did nothing.',
    '',
    'FINISH GATE — only call finish when the checklist is genuinely all-clear: every large region (each arm, each leg, torso, head, label box) is solid orange (limbs_filled), akimbo/trapped pockets reopened, the between-legs gap is background, every hand/finger/foot/leg-tip/ear closed and filled, no stray bits, and the background white. A finish while green gap markers or bare unfilled regions remain will be REJECTED unless your justification names each remaining one. Fill in the finish checklist honestly; if ANY category is not clear, keep working instead of finishing. Do not call finish on the very first turn — always do at least one real inspection-and-fix pass first.',
    '',
    'Work iteratively: inspect (as text), make a few targeted changes with the tools, then compare the images I send back and continue. Prefer minimal changes. Coordinates are in the pixels of the image shown to you (top-left origin).',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Local synchronous replacements for workerClient's analyzeAsync /
// computeMasksAsync. `analyze` replicates EXACTLY the 'analyze' branch of
// ../../src/lib/maskWorker.ts (same detectors, same magic-number parameters).
// ---------------------------------------------------------------------------

interface Analysis {
  masks: Masks;
  fillPx: number;
  pockets: { x: number; y: number; area: number }[];
  bare: { x: number; y: number; area: number; x0: number; y0: number; x1: number; y1: number }[];
  gaps: GapRegion[];
  strays: { x: number; y: number; area: number; x0: number; y0: number; x1: number; y1: number }[];
}

function analyzeSync(src: Source, edits: Edits): Analysis {
  const masks = computeMasks(src, edits);
  const { w, h } = src;
  const area = w * h;
  let fillPx = 0;
  for (let i = 0; i < masks.fill.length; i++) fillPx += masks.fill[i];
  const bridge = Math.max(16, Math.round(Math.min(w, h) * 0.08));
  const pockets = enclosedPockets(masks, w, h, Math.max(120, Math.round(area * 0.0003)), Math.round(area * 0.1), bridge);
  const bare = bareInkRegions(masks, w, h, Math.max(8, Math.round(Math.min(w, h) * 0.015)), Math.max(400, Math.round(area * 0.001)));
  const gaps = gapCandidates(masks.ink, w, h, Math.max(150, Math.round(area * 0.0004)), Math.round(area * 0.08));
  const strays = floatingInkComponents(masks, w, h, Math.max(50, Math.round(area * 0.00012)), Math.round(area * 0.05));
  return { masks, fillPx, pockets, bare, gaps, strays };
}

function computeMasksSync(src: Source, edits: Edits): Masks {
  return computeMasks(src, edits);
}

function clampInt(v: unknown, lo: number, hi: number): number {
  const n = Math.round(Number(v));
  return Math.max(lo, Math.min(hi, Number.isFinite(n) ? n : lo));
}

// A compact one-liner of a tool call's arguments, for the running action history.
function argSummary(name: string, args: Record<string, unknown>): string {
  switch (name.replace(/^set_/, '')) {
    case 'reopen':
    case 'remove_stray':
    case 'close_gap':
      return `ids=[${(Array.isArray(args.ids) ? args.ids : []).join(',')}]`;
    case 'close_gap_manual': {
      const pts = Array.isArray(args.points) ? (args.points as unknown[]) : [];
      const p0 = Array.isArray(pts[0]) ? `@(${(pts[0] as unknown[])[0]},${(pts[0] as unknown[])[1]})` : '';
      return `${pts.length}pts${p0}`;
    }
    case 'erase_region':
      return `${Array.isArray(args.points) ? args.points.length : 0}pts`;
    case 'contrast':
      return `t=${args.threshold}`;
    case 'seal_gaps':
      return `r=${args.radius}`;
    case 'edge_cleanup':
      return `lvl=${args.level}`;
    case 'clear_stray_bits':
      return `${args.enabled}`;
    default:
      return '';
  }
}

// True when a tool's result string reports it did nothing (no-op) — so we can
// tell the model not to repeat the same call.
function isNoop(result: string): boolean {
  return result === 'no matching markers' || result.startsWith('error') || /no change|changed nothing|no fill change|bad points/i.test(result);
}

// Drop every image block from prior user messages except the pinned references
// (the ORIGINAL SCAN + any exemplar images), along with the caption text blocks
// that belonged to the stripped images — so history never references images
// that no longer exist. The freshly-pushed turn carries the previous+current pair.
const ORPHAN_CAPTION = /^(PREVIOUS \(|CURRENT \(|CURRENT auto-filled|Updated result)/;
function trimOldImages(messages: ChatMessage[], keepUrls: Set<string>): void {
  for (const m of messages) {
    if (m.role === 'user' && Array.isArray(m.content)) {
      m.content = m.content.filter((b) => {
        if (b.type === 'image_url') return b.image_url != null && keepUrls.has(b.image_url.url);
        if (b.type === 'text' && typeof b.text === 'string' && ORPHAN_CAPTION.test(b.text)) return false;
        return true;
      });
    }
  }
}

// Render the raw source scan (NO fill) to a downscaled PNG data URL, so the model
// can judge which enclosed areas are truly background vs part of the figure.
function renderOriginalScan(source: Source, maxSide: number): string {
  // Sources built headlessly may carry a plain {data,width,height} object;
  // napi's putImageData needs a real NapiImageData instance.
  const raw = source.imageData;
  const img = raw instanceof (NapiImageData as any) ? raw : new NapiImageData(new Uint8ClampedArray(raw.data), raw.width, raw.height);
  const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
  const sw = Math.max(1, Math.round(img.width * scale));
  const sh = Math.max(1, Math.round(img.height * scale));
  const src = createCanvas(img.width, img.height);
  src.getContext('2d').putImageData(img as any, 0, 0);
  const dst = createCanvas(sw, sh);
  const ctx = dst.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, sw, sh);
  ctx.drawImage(src, 0, 0, sw, sh);
  return dst.toDataURL('image/png');
}

// Ground truth: how many pixels are currently filled orange.
function fillCount(masks: Masks): number {
  let n = 0;
  for (let i = 0; i < masks.fill.length; i++) n += masks.fill[i];
  return n;
}

// Render the current result (cropped) to a downscaled data URL for the model.
// Identical drawing code to the browser version; analysis runs synchronously here.
async function renderForModel(source: Source, edits: Edits, maxSide: number) {
  const analysis = analyzeSync(source, edits);
  const { masks } = analysis;
  const fillPx = analysis.fillPx;
  let img = renderToImageData(masks, source.w, source.h, edits.color);
  const crop = effectiveCrop(edits, source.w, source.h);
  const rect = crop ?? { x: 0, y: 0, w: source.w, h: source.h };
  if (crop) img = cropImageData(img, rect);

  const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
  const sw = Math.max(1, Math.round(img.width * scale));
  const sh = Math.max(1, Math.round(img.height * scale));
  const src = createCanvas(img.width, img.height);
  src.getContext('2d').putImageData(img as any, 0, 0);
  const dst = createCanvas(sw, sh);
  const ctx = dst.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, sw, sh);
  ctx.drawImage(src, 0, 0, sw, sh);

  // Labeled coordinate grid so the model can read off precise x,y.
  const step = 100;
  ctx.font = 'bold 11px monospace';
  ctx.textBaseline = 'top';
  const label = (t: string, lx: number, ly: number) => {
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(255,255,255,0.9)';
    ctx.strokeText(t, lx, ly);
    ctx.fillStyle = '#0077cc';
    ctx.fillText(t, lx, ly);
  };
  ctx.lineWidth = 1;
  for (let x = 0; x <= sw; x += step) {
    ctx.strokeStyle = 'rgba(0,160,255,0.35)';
    ctx.beginPath();
    ctx.moveTo(x + 0.5, 0);
    ctx.lineTo(x + 0.5, sh);
    ctx.stroke();
    label(String(x), x + 2, 2);
  }
  for (let y = 0; y <= sh; y += step) {
    ctx.strokeStyle = 'rgba(0,160,255,0.35)';
    ctx.beginPath();
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(sw, y + 0.5);
    ctx.stroke();
    if (y > 0) label(String(y), 2, y + 2);
  }

  // Suggestions: the shared filtered/numbered candidate lists (same logic as
  // the interactive editor's markers and import triage — see lib/suggest.ts).
  const sugg = buildSuggestions(analysis as any, source.w, source.h, crop);

  // Set-of-Mark: number every suspicious enclosed orange pocket, and hand the
  // model a menu (reopen by number) instead of asking it to guess coordinates.
  const pocketMap: Record<number, { x: number; y: number }> = {};
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const p of sugg.pockets) {
    const mx = ((p.x - rect.x) * sw) / rect.w;
    const my = ((p.y - rect.y) * sh) / rect.h;
    pocketMap[p.id] = { x: p.x, y: p.y };
    ctx.beginPath();
    ctx.arc(mx, my, 11, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(224,0,224,0.92)';
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 13px sans-serif';
    ctx.fillText(String(p.id), mx, my + 0.5);
  }
  // Bare unfilled-linework regions: drawn-but-unfilled areas (an arm the fill
  // never reached). Used for the METRICS line and the finish gate.
  const bare = analysis.bare;

  // Set-of-Mark for gaps: number each region that would fill if a small opening
  // in its outline were sealed, and hand the model ready-made closing strokes
  // (close_gap by number) instead of asking it to guess coordinates.
  const gapMap: Record<number, Stroke[]> = {};
  for (const g of sugg.gaps) {
    const mx = ((g.x - rect.x) * sw) / rect.w;
    const my = ((g.y - rect.y) * sh) / rect.h;
    gapMap[g.id] = g.strokes;
    ctx.beginPath();
    ctx.arc(mx, my, 11, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(0,170,60,0.95)';
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 12px sans-serif';
    ctx.fillText('G' + g.id, mx, my + 0.5);
  }

  // Set-of-Mark for erase: number compact floating ink blobs (stray marks,
  // crossed-out labels); the shared filter already spared the label box, label
  // text, and unfilled limbs.
  const strayMap: Record<number, { x0: number; y0: number; x1: number; y1: number }> = {};
  for (const s of sugg.strays) {
    const mx = ((s.x - rect.x) * sw) / rect.w;
    const my = ((s.y - rect.y) * sh) / rect.h;
    strayMap[s.id] = { x0: s.x0, y0: s.y0, x1: s.x1, y1: s.y1 };
    ctx.beginPath();
    ctx.rect(mx - 12, my - 9, 24, 18);
    ctx.fillStyle = 'rgba(240,190,0,0.95)';
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#5a4500';
    ctx.stroke();
    ctx.fillStyle = '#000';
    ctx.font = 'bold 12px sans-serif';
    ctx.fillText('S' + s.id, mx, my + 0.5);
  }
  ctx.textAlign = 'left';

  return {
    url: dst.toDataURL('image/png'),
    shownW: sw,
    shownH: sh,
    rect,
    pockets: pocketMap,
    strays: strayMap,
    gaps: gapMap,
    fillPx,
    bareCount: sugg.bareCount,
    bareLargest: bare[0]?.area ?? 0,
  };
}

// Map a coordinate from the shown (cropped, downscaled) image to full-image pixels.
function toNative(x: number, y: number, rect: { x: number; y: number; w: number; h: number }, shownW: number, shownH: number) {
  return { x: Math.round(rect.x + (x * rect.w) / shownW), y: Math.round(rect.y + (y * rect.h) / shownH) };
}

function applyTool(
  name: string,
  args: Record<string, unknown>,
  e: Edits,
  rect: { x: number; y: number; w: number; h: number },
  shownW: number,
  shownH: number,
  pockets: Record<number, { x: number; y: number }>,
  strays: Record<number, { x0: number; y0: number; x1: number; y1: number }>,
  gaps: Record<number, Stroke[]>,
): string {
  // Tolerate the model dropping the "set_" prefix (a common inconsistency).
  switch (name.replace(/^set_/, '')) {
    case 'contrast':
      e.threshold = clampInt(args.threshold, 1, 254);
      return `contrast = ${e.threshold}`;
    case 'seal_gaps':
      e.closeRadius = clampInt(args.radius, 0, 4);
      return `seal gaps = ${e.closeRadius}`;
    case 'edge_cleanup':
      e.edgeClean = clampInt(args.level, 0, 3);
      return `edge cleanup = ${e.edgeClean}`;
    case 'clear_stray_bits':
      e.despeckle = !!args.enabled;
      return `clear stray bits = ${e.despeckle}`;
    case 'reopen': {
      const ids = Array.isArray(args.ids) ? (args.ids as number[]) : [];
      const done: number[] = [];
      for (const raw of ids) {
        const p = pockets[Number(raw)];
        if (p) {
          e.reopens = [...e.reopens, p];
          done.push(Number(raw));
        }
      }
      return done.length ? `reopened marker(s) ${done.join(', ')}` : 'no matching markers';
    }
    case 'remove_stray': {
      const ids = Array.isArray(args.ids) ? (args.ids as number[]) : [];
      const done: number[] = [];
      for (const raw of ids) {
        const b = strays[Number(raw)];
        if (b) {
          const pad = 2;
          e.erases = [
            ...(e.erases ?? []),
            [
              { x: b.x0 - pad, y: b.y0 - pad },
              { x: b.x1 + pad, y: b.y0 - pad },
              { x: b.x1 + pad, y: b.y1 + pad },
              { x: b.x0 - pad, y: b.y1 + pad },
            ],
          ];
          done.push(Number(raw));
        }
      }
      return done.length ? `removed stray S${done.join(', S')}` : 'no matching markers';
    }
    case 'close_gap': {
      const ids = Array.isArray(args.ids) ? (args.ids as number[]) : [];
      const done: number[] = [];
      for (const raw of ids) {
        const strokes = gaps[Number(raw)];
        if (strokes) {
          e.strokes = [...e.strokes, ...strokes];
          done.push(Number(raw));
        }
      }
      return done.length ? `sealed G${done.join(', G')}` : 'no matching markers';
    }
    case 'close_gap_manual': {
      const pts = (args.points as [number, number][]) || [];
      if (pts.length < 2) return 'error: need at least 2 points';
      if (!pts.every((p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]))) return 'error: bad points';
      const size = Math.max(1, Math.round(clampInt(args.size ?? 4, 1, 20) * (rect.w / shownW)));
      e.strokes = [...e.strokes, { points: pts.map(([x, y]) => toNative(x, y, rect, shownW, shownH)), size }];
      return `drew a ${pts.length}-point closing stroke`;
    }
    case 'erase_region': {
      const pts = (args.points as [number, number][]) || [];
      if (pts.length < 3) return 'error: need at least 3 points';
      if (!pts.every((p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]))) return 'error: bad points';
      e.erases = [...(e.erases ?? []), pts.map(([x, y]) => toNative(x, y, rect, shownW, shownH))];
      return `erased region of ${pts.length} points`;
    }
    default:
      return `unknown tool: ${name}`;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function chat(apiKey: string, model: string, messages: ChatMessage[], signal: AbortSignal) {
  // Up to 2 retries with backoff for transient failures (429/5xx/network);
  // 4xx auth/validation errors and aborts fail immediately.
  const backoff = [1500, 3000];
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(OR_URL, {
        method: 'POST',
        signal,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://art.boy.dev',
          'X-Title': 'Artboy',
        },
        body: JSON.stringify({ model, messages, tools: TOOLS, tool_choice: 'auto', temperature: 0.2, usage: { include: true } }),
      });
    } catch (err) {
      if (signal.aborted || attempt >= backoff.length) throw err;
      await sleep(backoff[attempt]); // network hiccup → retry
      continue;
    }
    if (res.ok) return res.json();
    const body = (await res.text()).slice(0, 300);
    if ((res.status === 429 || res.status >= 500) && attempt < backoff.length && !signal.aborted) {
      await sleep(backoff[attempt]);
      continue;
    }
    throw new Error(`OpenRouter ${res.status}: ${body}`);
  }
}

const clone = (e: Edits): Edits => (typeof structuredClone === 'function' ? structuredClone(e) : JSON.parse(JSON.stringify(e)));

export async function runAgent(deps: AgentDeps): Promise<AgentResult> {
  const { apiKey, model, source, initialEdits, signal } = deps;
  const t0 = Date.now();
  const logLines: string[] = [];
  const log = (line: string) => {
    logLines.push(line);
    deps.log(line);
  };
  const commit = deps.commit ?? (() => {});
  const maxRounds = deps.maxRounds ?? 10;
  const edits = clone(initialEdits);
  const MAX = 1024;

  let cost = 0;
  let roundsDone = 0;
  const toolCalls: AgentToolCall[] = [];
  const result = (finished: boolean, finishReason: string, checklist: Record<string, unknown> | null): AgentResult => ({
    edits: clone(edits),
    rounds: roundsDone,
    cost,
    finished,
    finishReason,
    checklist,
    toolCalls,
    log: logLines,
    durationMs: Date.now() - t0,
  });

  let view = await renderForModel(source, edits, MAX);
  const originalScanUrl = renderOriginalScan(source, MAX); // pinned reference; stays in context
  const pinnedUrls = new Set<string>([originalScanUrl]); // survive trimOldImages
  const history: string[] = []; // compact record of every applied action across rounds
  let prevFillPx = view.fillPx; // ground truth for the per-round METRICS delta
  let finishRejections = 0; // finish gate: accept unconditionally after 2 rejections
  let textOnlyStreak = 0; // end the run only after 2 consecutive turns with no tool calls

  const metricsLine = (delta: number | null) =>
    `METRICS: filled px ${view.fillPx}${delta != null ? ` (delta ${delta >= 0 ? '+' : ''}${delta} since last round)` : ''}; G-gap markers: ${Object.keys(view.gaps).length}; magenta pocket markers: ${Object.keys(view.pockets).length}; yellow stray markers: ${Object.keys(view.strays).length}; bare unfilled-linework regions: ${view.bareCount} (largest ~${view.bareLargest}px)`;

  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt() + (deps.systemExtra ? '\n\n' + deps.systemExtra : '') },
  ];

  // Experiment knob: one exemplar user message straight after the system message
  // (BEFORE the "CURRENT auto-filled result" message). Its images are pinned so
  // they survive image-trimming across rounds.
  if (deps.exampleParts && deps.exampleParts.length) {
    const parts: Array<{ type: string; text?: string; image_url?: { url: string } }> = [];
    for (const p of deps.exampleParts) {
      parts.push({ type: 'text', text: p.caption });
      const url = 'data:image/png;base64,' + fs.readFileSync(p.imagePath).toString('base64');
      pinnedUrls.add(url);
      parts.push({ type: 'image_url', image_url: { url } });
    }
    messages.push({ role: 'user', content: parts });
  }

  messages.push({
    role: 'user',
    content: [
      { type: 'text', text: `CURRENT auto-filled result, shown at ${view.shownW}×${view.shownH}px with a 100px coordinate grid and numbered markers: GREEN circles (G1, G2, …) on detected outline-gap regions, MAGENTA circles on suspicious enclosed orange pockets, YELLOW squares (S1, S2, …) on stray marks.` },
      { type: 'image_url', image_url: { url: view.url } },
      { type: 'text', text: metricsLine(null) },
      { type: 'text', text: 'ORIGINAL SCAN — the source drawing; use it to judge which enclosed areas are truly background (should be transparent) vs part of the figure (should be orange).' },
      { type: 'image_url', image_url: { url: originalScanUrl } },
      { type: 'text', text: 'First do an inspection pass — enumerate the defects you see as text (what + where + which tool) — then make targeted tool calls. Do not call finish on this first turn.' },
    ],
  });

  for (let round = 0; round < maxRounds; round++) {
    if (signal.aborted) {
      log('Stopped.');
      return result(false, 'aborted', null);
    }
    log(`Thinking… (round ${round + 1})`);
    const resp = await chat(apiKey, model, messages, signal);
    if (typeof resp?.usage?.cost === 'number') cost += resp.usage.cost;
    roundsDone = round + 1;
    const msg = resp?.choices?.[0]?.message as ChatMessage | undefined;
    if (!msg) {
      log('No response from the model.');
      return result(false, 'no-response', null);
    }
    messages.push(msg);
    if (typeof msg.content === 'string' && msg.content.trim()) log(`💬 ${msg.content.trim().slice(0, 400)}`);

    const calls = msg.tool_calls ?? [];
    if (!calls.length) {
      textOnlyStreak += 1;
      if (textOnlyStreak >= 2) {
        log('Model stopped (two consecutive turns with no tool calls).');
        return result(false, 'text-only', null);
      }
      log('No tool calls — nudging the model to act.');
      messages.push({ role: 'user', content: 'You wrote an inspection but made no tool calls — emit the tool calls now, or call finish with the checklist.' });
      continue;
    }
    textOnlyStreak = 0;

    let finished: { reason: string; checklist: Record<string, unknown>; confidence: unknown } | null = null;
    let pushedBackFinish = false;
    let rejectedFinish: string | null = null;
    const noops: string[] = [];

    for (const call of calls) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.function.arguments || '{}');
      } catch {
        /* ignore malformed args */
      }

      if (call.function.name === 'finish') {
        if (round === 0) {
          // Push back once: don't accept a premature finish before any inspection.
          pushedBackFinish = true;
          const pb = 'Not so fast — this is the first round and you have not fixed anything yet. Do a proper inspection pass FIRST: enumerate every remaining defect (akimbo/trapped pockets, the between-legs gap, open hands/fingers/feet/leg-tips/ears, stray bits, orange background) and fix them with tools. Only call finish once the checklist is genuinely all-clear.';
          messages.push({ role: 'tool', tool_call_id: call.id, content: pb });
          log('• finish → pushed back (inspect first)');
          toolCalls.push({ round: round + 1, name: 'finish', args, result: 'pushed back (inspect first)' });
          continue;
        }
        // Enforced finish gate: reject while detected defects remain, unless the
        // model justifies them — but never reject more than twice (no infinite loops).
        const gapCount = Object.keys(view.gaps).length;
        const justification = typeof args.justification === 'string' ? args.justification.trim() : '';
        if ((gapCount > 0 || view.bareCount > 0) && finishRejections < 2 && !justification) {
          finishRejections += 1;
          rejectedFinish = `finish rejected: ${gapCount} green gap markers and ${view.bareCount} bare unfilled regions remain — seal them with close_gap(ids) or justify each one`;
          messages.push({ role: 'tool', tool_call_id: call.id, content: rejectedFinish });
          log(`• finish → rejected (${gapCount} gap markers, ${view.bareCount} bare regions remain)`);
          toolCalls.push({ round: round + 1, name: 'finish', args, result: rejectedFinish });
          continue;
        }
        finished = {
          reason: String(args.reason ?? '') + (justification ? ` [justified: ${justification}]` : ''),
          checklist: (args.checklist as Record<string, unknown>) ?? {},
          confidence: args.confidence,
        };
        messages.push({ role: 'tool', tool_call_id: call.id, content: 'ok' });
        toolCalls.push({ round: round + 1, name: 'finish', args, result: 'ok' });
        continue;
      }

      // Ground-truth per-call delta for the two coordinate tools: did the
      // stroke/polygon actually change the fill?
      const bareName = call.function.name.replace(/^set_/, '');
      const wantsDelta = bareName === 'close_gap_manual' || bareName === 'erase_region';
      const beforeFill = wantsDelta ? fillCount(computeMasksSync(source, edits)) : 0;
      let result2 = applyTool(call.function.name, args, edits, view.rect, view.shownW, view.shownH, view.pockets, view.strays, view.gaps);
      if (wantsDelta && !result2.startsWith('error')) {
        const d = fillCount(computeMasksSync(source, edits)) - beforeFill;
        result2 +=
          d !== 0
            ? ` (${d > 0 ? '+' : ''}${d} px filled)`
            : ' (no fill change — the stroke likely missed the gap; retry with different coordinates or a bigger size)';
      }
      log(`• ${call.function.name} → ${result2}`);
      const label = `${call.function.name}(${argSummary(call.function.name, args)})`;
      history.push(`R${round + 1} ${label} → ${result2}`);
      if (isNoop(result2)) noops.push(`${label} did nothing ("${result2}")`);
      messages.push({ role: 'tool', tool_call_id: call.id, content: result2 });
      toolCalls.push({ round: round + 1, name: call.function.name, args, result: result2 });
    }

    commit(clone(edits)); // live-update hook (no-op headlessly unless provided)

    if (finished) {
      const c = finished.checklist;
      const cl = ['akimbo_pockets', 'between_leg_gap', 'open_extremities', 'limbs_filled', 'stray_bits', 'background_clean']
        .map((k) => `${k}=${c[k] ?? '?'}`)
        .join(', ');
      log(`☑ Checklist: ${cl}${finished.confidence != null ? `; confidence ${finished.confidence}` : ''}`);
      log(`✓ Done${finished.reason ? `: ${finished.reason}` : ''}`);
      return result(true, finished.reason, finished.checklist);
    }

    const prevUrl = view.url; // the render the model just acted on → becomes "PREVIOUS"
    view = await renderForModel(source, edits, MAX);
    const fillDelta = view.fillPx - prevFillPx;
    prevFillPx = view.fillPx;

    // Keep token cost bounded: drop every prior render, keeping only the pinned
    // references; the previous+current pair below carries the visual state.
    trimOldImages(messages, pinnedUrls);

    const parts: Array<{ type: string; text?: string; image_url?: { url: string } }> = [
      { type: 'text', text: 'PREVIOUS (before your last changes):' },
      { type: 'image_url', image_url: { url: prevUrl } },
      {
        type: 'text',
        text: `CURRENT (after your last changes), ${view.shownW}×${view.shownH}px. Markers are recomputed — sealed gaps and reopened pockets are gone and any remaining ones are re-numbered. Compare the two images: verify each intended fix actually happened; if CURRENT looks identical to PREVIOUS where you expected a change, that action was a no-op — do not repeat it.`,
      },
      { type: 'image_url', image_url: { url: view.url } },
      { type: 'text', text: metricsLine(fillDelta) },
    ];
    if (history.length) {
      parts.push({ type: 'text', text: `SO FAR you have applied: ${history.slice(-24).join('; ')}. Do not repeat actions that had no effect.` });
    }
    if (noops.length) {
      parts.push({ type: 'text', text: `NO-OP WARNING — these calls changed nothing; use a different tool, coordinates, or marker numbers: ${noops.join('; ')}.` });
    }
    if (pushedBackFinish) {
      parts.push({ type: 'text', text: 'You tried to finish without inspecting. Do the inspection pass now and fix what remains before finishing.' });
    }
    if (rejectedFinish) {
      parts.push({ type: 'text', text: `${rejectedFinish}.${finishRejections >= 2 ? ' Your next finish will be accepted — but only leave defects you can justify.' : ''}` });
    }
    parts.push({ type: 'text', text: 'Inspect first (list remaining defects as text), then act — or call finish WITH the checklist only if every category is genuinely clear.' });

    messages.push({ role: 'user', content: parts });
  }
  log('Reached the round limit.');
  return result(false, 'round-limit', null);
}
