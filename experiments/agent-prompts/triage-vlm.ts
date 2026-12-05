// One-shot VLM triage of detector markers: render the marked image once, ask
// gemma-3-27b which markers are real defects, score verdicts vs the human GT.
import * as fs from 'node:fs';
import { PNG } from 'pngjs';
import { createCanvas, ImageData as NID } from '@napi-rs/canvas';
(globalThis as any).ImageData = NID;
import {
  bareInkRegions, computeMasks, cropImageData, enclosedPockets,
  floatingInkComponents, gapCandidates, renderToImageData, toGray, type Source,
} from '../../src/lib/pipeline';
import { buildSuggestions } from '../../src/lib/suggest';
import { defaultEdits } from '../../src/types';

const KEY = fs.readFileSync(process.env.HOME + '/.config/inkfill-or-key', 'utf8').trim();
const MODEL_ID = process.argv[2] || 'google/gemma-3-27b-it';
const meta = JSON.parse(fs.readFileSync('out/meta.json', 'utf8'));

const PROMPT = `This is a scanned ink portrait auto-converted to an orange-filled figure (black linework kept, white background). Markers flag POSSIBLE defects, but many are false alarms:
- MAGENTA numbered circles: enclosed orange pockets that MIGHT need reopening to background. Reopen ONLY areas that are clearly background trapped by the figure (the wedge between a bent arm and torso, the space between two legs) — NOT shading, clothing folds, or interior details of the figure or label box.
- YELLOW squares (S#): ink blobs that MIGHT be strays to delete. Delete ONLY clearly unwanted marks (leftover ruled-line fragments, crossed-out scribbles). The artist ALWAYS KEEPS the hand-written date/signature (small handwriting near the bottom) and all figure/label linework.
- GREEN circles (G#): outline gaps that would be sealed so the region fills orange. Seal ONLY if the region obviously should be solid orange (part of the figure or label box).
Be conservative: when unsure, do nothing. Reply with ONLY strict JSON: {"reopen":[...magenta numbers...],"erase":[...S numbers...],"seal":[...G numbers...]}`;

async function ask(dataUrl: string): Promise<{ reopen: number[]; erase: number[]; seal: number[] }> {
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', 'X-Title': 'Artboy' },
    body: JSON.stringify({ model: MODEL_ID, max_tokens: 200, temperature: 0,
      messages: [{ role: 'user', content: [{ type: 'text', text: PROMPT }, { type: 'image_url', image_url: { url: dataUrl } }] }] }),
  });
  const j: any = await res.json();
  const txt: string = j.choices?.[0]?.message?.content ?? '';
  const m = txt.match(/\{[\s\S]*\}/);
  const norm = (a: any[]) => (a ?? []).map((v) => parseInt(String(v).replace(/[^0-9]/g, ''), 10)).filter((n) => Number.isFinite(n));
  try { const o = JSON.parse(m ? m[0] : txt); return { reopen: norm(o.reopen), erase: norm(o.erase), seal: norm(o.seal) }; }
  catch { console.log('  PARSE FAIL:', txt.slice(0, 120)); return { reopen: [], erase: [], seal: [] }; }
}

(async () => {
  const tot = { pTP: 0, pFP: 0, pFN: 0, sTP: 0, sFP: 0, sFN: 0, rawPTP: 0, rawPFP: 0, rawSTP: 0, rawSFP: 0 };
  for (const m of meta) {
    const png = PNG.sync.read(fs.readFileSync(m.blob));
    let img = new NID(new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), png.width, png.height) as unknown as ImageData;
    if (m.cut) img = cropImageData(img, m.cut);
    const src: Source = { imageData: img, gray: toGray(img), w: img.width, h: img.height };
    const { w, h } = src; const area = w * h;
    const masks = computeMasks(src, defaultEdits(m.threshold));
    const bridge = Math.max(16, Math.round(Math.min(w, h) * 0.08));
    const pockets = enclosedPockets(masks, w, h, Math.max(120, Math.round(area * 0.0003)), Math.round(area * 0.1), bridge);
    const bare = bareInkRegions(masks, w, h, Math.max(8, Math.round(Math.min(w, h) * 0.015)), Math.max(400, Math.round(area * 0.001)));
    const gaps = gapCandidates(masks.ink, w, h, Math.max(150, Math.round(area * 0.0004)), Math.round(area * 0.08));
    const strays = floatingInkComponents(masks, w, h, Math.max(50, Math.round(area * 0.00012)), Math.round(area * 0.05));
    let fillPx = 0; for (let i = 0; i < masks.fill.length; i++) fillPx += masks.fill[i];
    const sugg = buildSuggestions({ masks, ink: masks.ink, fill: masks.fill, fillPx, pockets, bare, gaps, strays } as any, w, h, null);

    // render marked image at 1024
    const scale = Math.min(1, 1024 / Math.max(w, h));
    const sw = Math.round(w * scale), sh = Math.round(h * scale);
    const full = createCanvas(w, h); full.getContext('2d').putImageData(renderToImageData(masks, w, h, '#F26B21') as any, 0, 0);
    const c = createCanvas(sw, sh); const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, sw, sh); ctx.drawImage(full, 0, 0, sw, sh);
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const disc = (x: number, y: number, fill: string, label: string, textC: string) => {
      ctx.beginPath(); ctx.arc(x * scale, y * scale, 11, 0, Math.PI * 2); ctx.fillStyle = fill; ctx.fill();
      ctx.lineWidth = 1.5; ctx.strokeStyle = '#fff'; ctx.stroke();
      ctx.fillStyle = textC; ctx.font = 'bold 12px sans-serif'; ctx.fillText(label, x * scale, y * scale + 0.5);
    };
    for (const p of sugg.pockets) disc(p.x, p.y, 'rgba(224,0,224,0.92)', String(p.id), '#fff');
    for (const g of sugg.gaps) disc(g.x, g.y, 'rgba(0,170,60,0.95)', 'G' + g.id, '#fff');
    for (const s of sugg.strays) {
      ctx.beginPath(); ctx.rect(s.x * scale - 12, s.y * scale - 9, 24, 18);
      ctx.fillStyle = 'rgba(240,190,0,0.95)'; ctx.fill(); ctx.lineWidth = 1.5; ctx.strokeStyle = '#5a4500'; ctx.stroke();
      ctx.fillStyle = '#000'; ctx.font = 'bold 12px sans-serif'; ctx.fillText('S' + s.id, s.x * scale, s.y * scale + 0.5);
    }
    const verdict = await ask(c.toDataURL('image/png'));

    // GT matching (same logic as detector-eval)
    const comp = new Int32Array(w * h); let nc = 0; const stack: number[] = [];
    for (let i = 0; i < masks.fill.length; i++) {
      if (masks.fill[i] !== 1 || comp[i]) continue;
      const id = ++nc; comp[i] = id; stack.length = 0; stack.push(i);
      while (stack.length) {
        const cc = stack.pop()!; const x = cc % w;
        for (const n of [cc - 1, cc + 1, cc - w, cc + w]) {
          if (n < 0 || n >= comp.length) continue;
          if ((n === cc - 1 && x === 0) || (n === cc + 1 && x === w - 1)) continue;
          if (masks.fill[n] === 1 && !comp[n]) { comp[n] = id; stack.push(n); }
        }
      }
    }
    const compAt = (x: number, y: number) => (x >= 0 && y >= 0 && x < w && y < h ? comp[y * w + x] : 0);
    const e = m.finalEdits;
    const reopenComps = new Set((e.reopens ?? []).map((p: any) => compAt(Math.round(p.x), Math.round(p.y))).filter((cc: number) => cc > 0));
    const eb = (e.erases ?? []).map((poly: any) => ({ x0: Math.min(...poly.map((p: any) => p.x)), y0: Math.min(...poly.map((p: any) => p.y)), x1: Math.max(...poly.map((p: any) => p.x)), y1: Math.max(...poly.map((p: any) => p.y)) }));
    const ov = (a: any, b: any) => Math.min(a.x1, b.x1) > Math.max(a.x0, b.x0) && Math.min(a.y1, b.y1) > Math.max(a.y0, b.y0);

    let line = `${m.slug.slice(0, 22).padEnd(22)}`;
    for (const p of sugg.pockets) {
      const gt = reopenComps.has(compAt(p.x, p.y));
      const kept = verdict.reopen.includes(p.id);
      if (gt) tot.rawPTP++; else tot.rawPFP++;
      if (kept && gt) tot.pTP++; else if (kept && !gt) tot.pFP++; else if (!kept && gt) tot.pFN++;
    }
    for (const s of sugg.strays) {
      const gt = eb.some((b: any) => ov(s, b));
      const kept = verdict.erase.includes(s.id);
      if (gt) tot.rawSTP++; else tot.rawSFP++;
      if (kept && gt) tot.sTP++; else if (kept && !gt) tot.sFP++; else if (!kept && gt) tot.sFN++;
    }
    line += ` markers ${sugg.pockets.length}P/${sugg.strays.length}S -> VLM kept reopen=[${verdict.reopen}] erase=[${verdict.erase}] seal=[${verdict.seal}]`;
    console.log(line);
  }
  const pr = (tp: number, fp: number, fn: number) => `precision ${(tp / Math.max(1, tp + fp)).toFixed(2)} recall ${(tp / Math.max(1, tp + fn)).toFixed(2)} (TP${tp}/FP${fp}/FN${fn})`;
  console.log('\nPOCKETS raw detector: precision', (tot.rawPTP / Math.max(1, tot.rawPTP + tot.rawPFP)).toFixed(2), '-> with VLM filter:', pr(tot.pTP, tot.pFP, tot.pFN));
  console.log('STRAYS  raw detector: precision', (tot.rawSTP / Math.max(1, tot.rawSTP + tot.rawSFP)).toFixed(2), '-> with VLM filter:', pr(tot.sTP, tot.sFP, tot.sFN));
})();
