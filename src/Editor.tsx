import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { ART_ID, assetRect, drawAssetLayers, pointInLayer, rectCorners, rotationFromDrag, unionBounds, type Composition, type LiveOverride } from './lib/layers';
import type { Masks, Source } from './lib/pipeline';
import { liftComponentAt } from './lib/pipeline';
import type { Suggestions } from './lib/suggest';
import type { CropRect, Edits, Graft, Point, Stroke } from './types';

export type Tool = 'fix' | 'border' | 'reopen' | 'erase' | 'cut' | 'paint' | 'unpaint' | 'crop' | 'ocr' | 'graft' | 'move' | 'rotate' | 'pan';

export type SuggestionKind = 'gap' | 'pocket' | 'stray' | 'crossout';

type CropMode = 'move' | 'new' | 'n' | 's' | 'e' | 'w' | 'nw' | 'ne' | 'sw' | 'se';

interface EditorProps {
  source: Source | null;
  hasImage: boolean;
  masks: Masks | null;
  edits: Edits;
  tool: Tool;
  brushSize: number;
  showOriginal: boolean;
  cropRect: CropRect | null;
  suggestions: Suggestions | null;
  // The layer composition for this image. It also exists for bare artwork so
  // artwork transforms use the same live path as shared assets.
  composition: Composition | null;
  selectedLayerId: string | null; // an asset id, or ART_ID for the artwork
  selectedLayerRotation: number;
  onLayerMove: (id: string, cx: number, cy: number) => void;
  onLayerResize: (id: string, cx: number, cy: number, scale: number) => void;
  onLayerRotate: (id: string, rotation: number) => void;
  onLayerSelect: (id: string) => void;
  // While masks are recomputing, keep the base canvas blank instead of showing
  // the raw scan (used for accepted images so flipping through them never
  // flashes the unprocessed original).
  blankUntilProcessed: boolean;
  onApplySuggestion: (kind: SuggestionKind, id: number) => void;
  onAddStroke: (s: Stroke) => void;
  onPaint: (s: Stroke) => void;
  onUnpaint: (s: Stroke) => void;
  onReopen: (p: Point) => void;
  onFix: (p: Point) => void;
  onErase: (poly: Point[]) => void;
  onEraseTap: (p: Point) => void;
  onCutout: (poly: Point[]) => void;
  onGraft: (g: Graft) => void;
  onCutDraftChange: (active: boolean) => void; // a cut polygon is in progress (App suppresses Space-accept)
  onSetCrop: (r: CropRect | null) => void;
  onOcrRegion: (r: CropRect) => void;
  onDoubleTapPan: () => void;
}

interface View {
  s: number;
  tx: number;
  ty: number;
}

function artworkTransform(r: CropRect, crop: CropRect, rotation: number): string {
  const s = r.w / crop.w;
  return `translate(${r.x + r.w / 2}px, ${r.y + r.h / 2}px) rotate(${rotation}deg) scale(${s}) translate(${-crop.x - crop.w / 2}px, ${-crop.y - crop.h / 2}px)`;
}

function normRect(a: Point, b: Point): CropRect {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(a.x - b.x),
    h: Math.abs(a.y - b.y),
  };
}

export const Editor = memo(function Editor({
  source,
  hasImage,
  masks,
  edits,
  tool,
  brushSize,
  showOriginal,
  cropRect,
  suggestions,
  composition,
  selectedLayerId,
  selectedLayerRotation,
  onLayerMove,
  onLayerResize,
  onLayerRotate,
  onLayerSelect,
  blankUntilProcessed,
  onApplySuggestion,
  onAddStroke,
  onPaint,
  onUnpaint,
  onReopen,
  onFix,
  onErase,
  onEraseTap,
  onCutout,
  onGraft,
  onCutDraftChange,
  onSetCrop,
  onOcrRegion,
  onDoubleTapPan,
}: EditorProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const baseRef = useRef<HTMLCanvasElement>(null);
  const cropCanvasRef = useRef<HTMLCanvasElement>(null);
  const marksRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  // Shared-layer canvases (composition-canvas space) on either side of the
  // artwork, plus the two transform groups that place the artwork's canvases
  // (base | cropc+marks+overlay) into that space.
  const compBelowRef = useRef<HTMLCanvasElement>(null);
  const compAboveRef = useRef<HTMLCanvasElement>(null);
  const artGroupARef = useRef<HTMLDivElement>(null);
  const artGroupBRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const rotateChipRef = useRef<HTMLDivElement>(null);
  // The view lives OUTSIDE React state: pan/zoom/pinch mutate viewRef and
  // write the stage transform directly — a pure compositor operation, no
  // re-render, no canvas repaint. The screen-space chrome canvases (markers +
  // crop dim, which don't ride the stage transform) repaint via one rAF.
  const viewRef = useRef<View>({ s: 1, tx: 0, ty: 0 });
  // Always-fresh handles, declared early so applyView's rAF can call them.
  const drawMarksRef = useRef<() => void>(() => {});
  const drawCropRef = useRef<() => void>(() => {});
  const chromeRaf = useRef(0);
  const scheduleChrome = useCallback(() => {
    if (chromeRaf.current) return;
    chromeRaf.current = requestAnimationFrame(() => {
      chromeRaf.current = 0;
      drawMarksRef.current();
      drawCropRef.current();
    });
  }, []);
  const applyView = useCallback(() => {
    const st = stageRef.current;
    if (st) {
      const v = viewRef.current;
      st.style.transform = `translate(${v.tx}px, ${v.ty}px) scale(${v.s})`;
    }
    scheduleChrome();
  }, [scheduleChrome]);

  const drawing = useRef<Point[] | null>(null);
  const drawKind = useRef<'border' | 'erase' | 'paint' | 'unpaint'>('border');
  const cropDrag = useRef<{ mode: CropMode; startImg: Point; startBox: CropRect } | null>(null);
  const liveCrop = useRef<CropRect | null>(null);
  const ocrStart = useRef<Point | null>(null);
  // Cut tool: committed polygon vertices (image space) placed click-by-click,
  // plus the live cursor for the rubber-band segment to the next vertex.
  const polyPts = useRef<Point[]>([]);
  const polyCursor = useRef<Point | null>(null);
  const panning = useRef<{ x: number; y: number; tx: number; ty: number } | null>(null);
  const spaceDown = useRef(false);
  // Graft tool: the lifted component's ghost bitmap (bbox-sized, painted once at
  // pick time), its bbox origin, the pick point, and its member pixels — dragged
  // as a translucent overlay and committed as a Graft edit on drop.
  const grafting = useRef<{ members: Point[]; downImg: Point; ghost: HTMLCanvasElement; ox: number; oy: number } | null>(null);
  // Layer dragging (any asset, or the artwork itself under the Move tool):
  // the live uncommitted position, read by drawComp (and by the artwork
  // transform groups) mid-drag; commits as one onLayerMove on release.
  const layerDrag = useRef<{ id: string; start: Point; cx0: number; cy0: number; cx: number; cy: number; W: number; H: number } | null>(null);
  // Corner-handle resize (Move tool, selected layer): scales about the OPPOSITE
  // corner, which stays put. anchor = that corner (world px); d0 = anchor→handle
  // distance at grab; w0/h0 = rect size at grab (scale s0); sx/sy = the sign of
  // (handle − anchor) per axis, so live center = anchor + (sx·w/2, sy·h/2).
  // Commits as one onLayerResize on release.
  const layerResize = useRef<{
    id: string;
    anchor: Point;
    d0: number;
    s0: number;
    w0: number;
    h0: number;
    vx: number;
    vy: number;
    cx: number;
    cy: number;
    scale: number;
    W: number;
    H: number;
  } | null>(null);
  // Rotate is a scrub gesture, not a baked pixel operation. Right/up add
  // clockwise degrees; left/down subtract them. The selected layer redraws on
  // every pointer move and only the final angle is persisted on release.
  const layerRotate = useRef<{ id: string; startX: number; startY: number; rotation0: number; rotation: number } | null>(null);

  // Animated wheel zoom: the pending eased-toward view target (see the wheel
  // effect below).
  const zoomAnim = useRef<{ target: View; raf: number } | null>(null);
  const stopZoomAnim = useCallback(() => {
    if (zoomAnim.current) {
      cancelAnimationFrame(zoomAnim.current.raf);
      zoomAnim.current = null;
    }
  }, []);

  // Multi-touch bookkeeping (client coords, one entry per active pointer).
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  // Pinch snapshot taken when the second finger lands (avoids incremental drift).
  const pinch = useRef<{ dist: number; mid: Point; view: View } | null>(null);
  // A touch that may become a Reopen or marker tap (committed on up if it
  // didn't drift/pinch). When it lands on a suggestion marker, `marker` says
  // which fix to apply instead of a raw reopen.
  const pendingTap = useRef<{ id: number; x: number; y: number; marker?: { kind: SuggestionKind; mid: number } } | null>(null);
  // After a multi-finger gesture, ignore leftover finger(s) until all are lifted.
  const suppress = useRef(false);
  // Double-tap (touch) detection: last completed tap + current pointer-down info.
  const lastTapUp = useRef<{ t: number; x: number; y: number } | null>(null);
  const downAt = useRef<{ t: number; x: number; y: number } | null>(null);

  // The artwork's export region (image space) — the piece that gets placed
  // onto the composition canvas.
  const cropR = useMemo<CropRect>(
    () => cropRect ?? { x: 0, y: 0, w: source?.w ?? 1, h: source?.h ?? 1 },
    [cropRect, source],
  );
  // Artwork display factor: world px per artwork px. 1 when there's no
  // composition (world = image space, exactly the pre-layers editor).
  const af = composition ? composition.artRect.w / cropR.w : 1;
  // Effective screen scale of artwork content (zoom × placement): image-space
  // screen-constant UI sizes (live-tool dashes, cut vertices) divide by this.
  // A function (not a render value) so pan/zoom — which never re-render — is
  // always reflected.
  const afRef = useRef(1);
  afRef.current = af;
  const esNow = useCallback(() => viewRef.current.s * afRef.current, []);
  // CSS transform that places the artwork's canvases (drawn in image space)
  // so the crop-rect origin lands at the artRect origin in world space.
  const artT = composition ? artworkTransform(composition.artRect, cropR, composition.artRotation) : 'none';
  // Live world-space placement of the artwork's image origin — mirrors artT,
  // and is updated by mid-drag/resize transform writes so the screen-space
  // chrome stays glued to the artwork while it moves.
  const liveArtRef = useRef({ cx: 0, cy: 0, s: 1, rotation: 0 });
  liveArtRef.current = composition
    ? {
        cx: composition.artRect.x + composition.artRect.w / 2,
        cy: composition.artRect.y + composition.artRect.h / 2,
        s: af,
        rotation: composition.artRotation,
      }
    : { cx: cropR.x + cropR.w / 2, cy: cropR.y + cropR.h / 2, s: 1, rotation: 0 };

  // Image → screen coordinates (through the live art placement and the view).
  const imgToScreen = useCallback((x: number, y: number): Point => {
    const la = liveArtRef.current;
    const v = viewRef.current;
    const a = (la.rotation * Math.PI) / 180;
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    const dx = (x - cropR.x - cropR.w / 2) * la.s;
    const dy = (y - cropR.y - cropR.h / 2) * la.s;
    const wx = la.cx + dx * cos - dy * sin;
    const wy = la.cy + dx * sin + dy * cos;
    return { x: wx * v.s + v.tx, y: wy * v.s + v.ty };
  }, [cropR]);

  // Fit the view to the placement frame (or the bare artwork). Deliberately
  // NOT the union bbox: the union changes as layers are dragged around, and
  // the view must never jump under a drag.
  useLayoutEffect(() => {
    if (!source) return;
    const vp = viewportRef.current;
    if (!vp) return;
    const W = composition?.FW ?? source.w;
    const H = composition?.FH ?? source.h;
    const pad = 24;
    const s = Math.min((vp.clientWidth - pad * 2) / W, (vp.clientHeight - pad * 2) / H, 1);
    stopZoomAnim();
    viewRef.current = { s, tx: (vp.clientWidth - W * s) / 2, ty: (vp.clientHeight - H * s) / 2 };
    applyView();
  }, [source, composition?.FW, composition?.FH, stopZoomAnim, applyView]);

  // Size the artwork canvases to the image (which also clears them; the draw
  // effects below all depend on `source` and repaint right after).
  useEffect(() => {
    if (!source) return;
    for (const c of [baseRef.current, overlayRef.current]) {
      if (c) {
        c.width = source.w;
        c.height = source.h;
      }
    }
  }, [source]);

  // The chrome canvases (markers + crop dim) are SCREEN-SPACE: viewport-sized
  // instead of image-sized (an image-res chrome layer costs ~50MB of backing
  // store per canvas on a 12MP scan and forced a full-image repaint per zoom
  // frame). They sit outside the stage transform and repaint via one cheap rAF.
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const size = () => {
      const dpr = window.devicePixelRatio || 1;
      for (const c of [marksRef.current, cropCanvasRef.current]) {
        if (!c) continue;
        c.width = Math.max(1, Math.round(vp.clientWidth * dpr));
        c.height = Math.max(1, Math.round(vp.clientHeight * dpr));
      }
      scheduleChrome();
    };
    size();
    const ro = new ResizeObserver(size);
    ro.observe(vp);
    return () => ro.disconnect();
  }, [scheduleChrome]);

  // Base layer: masks result (or original scan when toggled). While masks are
  // recomputing the raw scan normally stands in — except for accepted images
  // (blankUntilProcessed), which stay blank until the processed render lands.
  //
  // The masks render is split into two cached bitmap layers — the black ink
  // and the fill (kept tinted to the current color via a 'source-in' fill) —
  // composited onto the base with two drawImage calls. New masks rebuild the
  // layers (one Uint32 pass each); a color-only change re-tints and
  // re-composites without touching pixels in JS, so dragging the color picker
  // is a pure GPU operation instead of a full-image per-pixel re-render.
  const inkLayer = useRef<HTMLCanvasElement | null>(null);
  const fillLayer = useRef<HTMLCanvasElement | null>(null);
  const layersFor = useRef<Masks | null>(null);
  const layerColor = useRef('');
  const layerScratch = useRef<ImageData | null>(null);

  useEffect(() => {
    const base = baseRef.current;
    if (!base || !source) return;
    const ctx = base.getContext('2d')!;
    if (masks && !showOriginal) {
      const { w, h } = source;
      if (layersFor.current !== masks) {
        const size = (c: HTMLCanvasElement | null) => {
          const cv = c ?? document.createElement('canvas');
          if (cv.width !== w) cv.width = w;
          if (cv.height !== h) cv.height = h;
          return cv;
        };
        inkLayer.current = size(inkLayer.current);
        fillLayer.current = size(fillLayer.current);
        let img = layerScratch.current;
        if (!img || img.width !== w || img.height !== h) img = layerScratch.current = new ImageData(w, h);
        const px = new Uint32Array(img.data.buffer);
        const { ink, fill } = masks;
        for (let i = 0; i < px.length; i++) px[i] = ink[i] === 1 ? 0xff000000 : 0;
        inkLayer.current.getContext('2d')!.putImageData(img, 0, 0);
        for (let i = 0; i < px.length; i++) px[i] = fill[i] === 1 && ink[i] !== 1 ? 0xffffffff : 0;
        fillLayer.current.getContext('2d')!.putImageData(img, 0, 0);
        layersFor.current = masks;
        layerColor.current = ''; // force a re-tint below
      }
      if (layerColor.current !== edits.color) {
        const f = fillLayer.current!.getContext('2d')!;
        f.globalCompositeOperation = 'source-in';
        f.fillStyle = edits.color;
        f.fillRect(0, 0, w, h);
        f.globalCompositeOperation = 'source-over';
        layerColor.current = edits.color;
      }
      ctx.clearRect(0, 0, base.width, base.height);
      ctx.drawImage(fillLayer.current!, 0, 0);
      ctx.drawImage(inkLayer.current!, 0, 0);
    } else if (showOriginal || !blankUntilProcessed) ctx.putImageData(source.imageData, 0, 0);
    else ctx.clearRect(0, 0, base.width, base.height);
  }, [source, masks, edits.color, showOriginal, blankUntilProcessed]);

  // Shared layers: assets behind the artwork on one canvas, assets in front
  // on another. The canvas is infinite — both canvases cover the union bbox
  // of every layer (live drag included), so nothing ever clips while dragging.
  const compBoundsRef = useRef<CropRect | null>(null);
  const drawComp = useCallback(() => {
    const cb = compBelowRef.current;
    const ca = compAboveRef.current;
    if (!cb || !ca) return;
    if (!composition || !source || showOriginal) {
      for (const c of [cb, ca]) {
        c.width = 0;
        c.height = 0;
      }
      compBoundsRef.current = null;
      return;
    }
    const { FW, FH, below, above, artRect, artRotation } = composition;
    const d = layerDrag.current;
    const z = layerResize.current;
    const r = layerRotate.current;
    const rotatingAsset = r && r.id !== ART_ID ? [...below, ...above].find((l) => l.id === r.id) : null;
    const ov: LiveOverride | undefined = z && z.id !== ART_ID
      ? { id: z.id, cx: z.cx, cy: z.cy, scale: z.scale }
      : d && d.id !== ART_ID
        ? { id: d.id, cx: d.cx, cy: d.cy }
        : r && rotatingAsset
          ? { id: r.id, cx: rotatingAsset.cx, cy: rotatingAsset.cy, rotation: r.rotation }
          : undefined;
    const liveArt =
      z && z.id === ART_ID
        ? { x: z.cx * FW - (z.w0 * z.scale) / (2 * z.s0), y: z.cy * FH - (z.h0 * z.scale) / (2 * z.s0), w: (z.w0 * z.scale) / z.s0, h: (z.h0 * z.scale) / z.s0 }
        : d && d.id === ART_ID
          ? { x: d.cx * FW - artRect.w / 2, y: d.cy * FH - artRect.h / 2, w: artRect.w, h: artRect.h }
          : artRect;
    const liveArtRotation = r?.id === ART_ID ? r.rotation : artRotation;
    const b = unionBounds(composition, liveArt, ov, liveArtRotation);
    // Reassigning canvas width/height — even to the same value — clears and
    // reallocates the (potentially ~50MB) backing store, so skip it when the
    // bounds haven't changed (every zoom frame, most drag frames).
    const prevB = compBoundsRef.current;
    const resized = !prevB || prevB.w !== b.w || prevB.h !== b.h;
    for (const c of [cb, ca]) {
      if (resized) {
        c.width = b.w;
        c.height = b.h;
      }
      if (!prevB || prevB.x !== b.x || prevB.y !== b.y) {
        c.style.left = `${b.x}px`;
        c.style.top = `${b.y}px`;
      }
    }
    compBoundsRef.current = b;
    const full = { x: 0, y: 0, w: FW, h: FH };
    const draw = (c: HTMLCanvasElement, layers: typeof below) => {
      const ctx = c.getContext('2d')!;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      if (!resized) ctx.clearRect(0, 0, c.width, c.height);
      ctx.translate(-b.x, -b.y);
      drawAssetLayers(ctx, layers, full, ov);
      return ctx;
    };
    draw(cb, below);
    const ctxA = draw(ca, above);
    // Move and Rotate outline the current layer. Move adds corner handles;
    // Rotate keeps the outline clean so the scrub gesture can start anywhere.
    if ((tool === 'move' || tool === 'rotate') && selectedLayerId) {
      let rr: CropRect | null = null;
      let rotation = 0;
      if (selectedLayerId === ART_ID) {
        rr = liveArt;
        rotation = liveArtRotation;
      } else {
        const l = [...below, ...above].find((x) => x.id === selectedLayerId);
        if (l) {
          const p = ov && ov.id === l.id
            ? { ...l, cx: ov.cx, cy: ov.cy, scale: ov.scale ?? l.scale, rotation: ov.rotation ?? l.rotation }
            : l;
          rr = assetRect(p, l.w, l.h, full);
          rotation = p.rotation;
        }
      }
      if (rr) {
        const vs = viewRef.current.s;
        ctxA.strokeStyle = tool === 'rotate' ? '#F26B21' : '#4da3ff';
        ctxA.lineWidth = Math.max(1.5, 2 / vs);
        ctxA.setLineDash([7 / vs, 5 / vs]);
        const corners = rectCorners(rr, rotation);
        ctxA.beginPath();
        ctxA.moveTo(corners[0].x, corners[0].y);
        for (const p of corners.slice(1)) ctxA.lineTo(p.x, p.y);
        ctxA.closePath();
        ctxA.stroke();
        ctxA.setLineDash([]);
        if (tool === 'move') {
          const hs = 9 / vs;
          ctxA.fillStyle = '#4da3ff';
          for (const p of corners) ctxA.fillRect(p.x - hs / 2, p.y - hs / 2, hs, hs);
        }
      }
    }
    if (rotateChipRef.current && tool === 'rotate') {
      const id = selectedLayerId ?? ART_ID;
      const angle = r?.id === id
        ? r.rotation
        : id === ART_ID
          ? artRotation
          : selectedLayerRotation;
      rotateChipRef.current.textContent = `${angle > 0 ? '+' : ''}${angle.toFixed(1)}° · drag ↑ or → clockwise`;
    }
  }, [composition, source, showOriginal, tool, selectedLayerId, selectedLayerRotation]);

  useEffect(() => {
    drawComp();
  }, [drawComp]);

  // Always-fresh handle so mid-drag moves can repaint without going stale.
  const drawCompRef = useRef(drawComp);
  drawCompRef.current = drawComp;

  // Suggestion markers: green = outline gap (tap to seal), magenta = suspicious
  // enclosed pocket (tap to reopen), yellow = stray mark (tap to erase), cyan X =
  // crossed-out label box (tap to erase the whole struck box). Drawn in SCREEN
  // space on a viewport-sized canvas (fixed pixel sizes, no zoom division);
  // marker positions map through imgToScreen.
  const drawMarks = useCallback(() => {
    const c = marksRef.current;
    if (!c) return;
    const ctx = c.getContext('2d')!;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const vw = c.width / dpr;
    const vh = c.height / dpr;
    ctx.clearRect(0, 0, vw, vh);
    if (!suggestions || showOriginal || !source) return;
    const r = 11;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const disc = (ix: number, iy: number, fill: string, label: string, text: string) => {
      const p = imgToScreen(ix, iy);
      if (p.x < -24 || p.y < -24 || p.x > vw + 24 || p.y > vh + 24) return;
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = '#fff';
      ctx.stroke();
      ctx.fillStyle = text;
      ctx.font = 'bold 12px sans-serif';
      ctx.fillText(label, p.x, p.y + 0.5);
    };
    const box = (x0: number, y0: number, x1: number, y1: number, color: string) => {
      const a = imgToScreen(x0 - 2, y0 - 2);
      const b = imgToScreen(x1 + 3, y1 + 3);
      if (b.x < 0 || b.y < 0 || a.x > vw || a.y > vh) return;
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = color;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
      ctx.setLineDash([]);
    };
    for (const g of suggestions.gaps) disc(g.x, g.y, 'rgba(0,170,60,0.95)', 'G' + g.id, '#fff');
    for (const p of suggestions.pockets) disc(p.x, p.y, 'rgba(224,0,224,0.92)', String(p.id), '#fff');
    for (const st of suggestions.strays) {
      // Outline the whole blob so it's obvious what would be erased.
      box(st.x0, st.y0, st.x1, st.y1, 'rgba(240,190,0,0.95)');
      disc(st.x, st.y, 'rgba(240,190,0,0.95)', 'S' + st.id, '#000');
    }
    for (const co of suggestions.crossouts) {
      // Outline the whole struck box — apply erases everything inside it.
      box(co.x0, co.y0, co.x1, co.y1, 'rgba(0,180,200,0.95)');
      disc(co.x, co.y, 'rgba(0,180,200,0.95)', 'X' + co.id, '#000');
    }
  }, [source, suggestions, showOriginal, imgToScreen]);
  drawMarksRef.current = drawMarks;

  useEffect(() => {
    drawMarks();
  }, [drawMarks]);

  // Which marker (if any) sits under an image-space point.
  const hitSuggestion = useCallback(
    (p: Point): { kind: SuggestionKind; mid: number } | null => {
      if (!suggestions || showOriginal) return null;
      const rr = (16 / esNow()) ** 2;
      let best: { kind: SuggestionKind; mid: number } | null = null;
      let bd = rr;
      const consider = (kind: SuggestionKind, mid: number, x: number, y: number) => {
        const d = (p.x - x) ** 2 + (p.y - y) ** 2;
        if (d <= bd) {
          bd = d;
          best = { kind, mid };
        }
      };
      for (const g of suggestions.gaps) consider('gap', g.id, g.x, g.y);
      for (const pk of suggestions.pockets) consider('pocket', pk.id, pk.x, pk.y);
      for (const st of suggestions.strays) consider('stray', st.id, st.x, st.y);
      for (const co of suggestions.crossouts) consider('crossout', co.id, co.x, co.y);
      return best;
    },
    [suggestions, showOriginal, esNow],
  );

  // Crop layer: dim outside the export rect. With the Crop tool active it
  // becomes an interactive box with edge + corner handles; otherwise it just
  // shows the current export region. Drawn in SCREEN space (viewport-sized
  // canvas, fixed pixel sizes): the dim is an even-odd ring between the
  // image's screen rect and the box's screen rect.
  const drawCrop = useCallback(() => {
    const c = cropCanvasRef.current;
    if (!c) return;
    const ctx = c.getContext('2d')!;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, c.width / dpr, c.height / dpr);
    if (!source) return;
    const isCrop = tool === 'crop';
    const box = liveCrop.current ?? cropRect ?? (isCrop ? { x: 0, y: 0, w: source.w, h: source.h } : null);
    if (!box) return;
    const screenCorners = (r: CropRect) => [
      imgToScreen(r.x, r.y),
      imgToScreen(r.x + r.w, r.y),
      imgToScreen(r.x + r.w, r.y + r.h),
      imgToScreen(r.x, r.y + r.h),
    ];
    const imagePts = screenCorners({ x: 0, y: 0, w: source.w, h: source.h });
    const boxPts = screenCorners(box);
    const path = (pts: Point[]) => {
      ctx.moveTo(pts[0].x, pts[0].y);
      for (const p of pts.slice(1)) ctx.lineTo(p.x, p.y);
      ctx.closePath();
    };
    ctx.fillStyle = 'rgba(10, 12, 16, 0.5)';
    ctx.beginPath();
    path(imagePts);
    path(boxPts);
    ctx.fill('evenodd');
    ctx.strokeStyle = '#F26B21';
    ctx.lineWidth = 2;
    const strokeBox = () => {
      ctx.beginPath();
      path(boxPts);
      ctx.stroke();
    };
    if (isCrop) {
      ctx.setLineDash([]);
      strokeBox();
      const hs = 9;
      ctx.fillStyle = '#F26B21';
      const mid = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
      const handles = [...boxPts, mid(boxPts[0], boxPts[1]), mid(boxPts[1], boxPts[2]), mid(boxPts[2], boxPts[3]), mid(boxPts[3], boxPts[0])];
      for (const p of handles) ctx.fillRect(p.x - hs, p.y - hs, hs * 2, hs * 2);
    } else {
      ctx.setLineDash([8, 6]);
      strokeBox();
    }
  }, [source, cropRect, tool, imgToScreen]);
  drawCropRef.current = drawCrop;

  useEffect(() => {
    drawCrop();
  }, [drawCrop]);

  const cropModeAt = useCallback(
    (p: Point, box: CropRect): CropMode => {
      const th = 16 / esNow();
      const l = Math.abs(p.x - box.x) <= th;
      const r = Math.abs(p.x - (box.x + box.w)) <= th;
      const t = Math.abs(p.y - box.y) <= th;
      const b = Math.abs(p.y - (box.y + box.h)) <= th;
      const inX = p.x >= box.x - th && p.x <= box.x + box.w + th;
      const inY = p.y >= box.y - th && p.y <= box.y + box.h + th;
      if ((l || r) && (t || b) && inX && inY) return ((t ? 'n' : 's') + (l ? 'w' : 'e')) as CropMode;
      if ((l || r) && inY) return l ? 'w' : 'e';
      if ((t || b) && inX) return t ? 'n' : 's';
      if (p.x > box.x && p.x < box.x + box.w && p.y > box.y && p.y < box.y + box.h) return 'move';
      return 'new';
    },
    [esNow],
  );

  const applyCropDrag = useCallback(
    (p: Point): CropRect => {
      const d = cropDrag.current!;
      const W = source!.w;
      const H = source!.h;
      const MIN = 10;
      if (d.mode === 'new') {
        const b = normRect(d.startImg, p);
        const x0 = Math.max(0, Math.min(b.x, W));
        const y0 = Math.max(0, Math.min(b.y, H));
        const x1 = Math.max(x0, Math.min(b.x + b.w, W));
        const y1 = Math.max(y0, Math.min(b.y + b.h, H));
        return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
      }
      if (d.mode === 'move') {
        const dx = p.x - d.startImg.x;
        const dy = p.y - d.startImg.y;
        return {
          x: Math.max(0, Math.min(W - d.startBox.w, d.startBox.x + dx)),
          y: Math.max(0, Math.min(H - d.startBox.h, d.startBox.y + dy)),
          w: d.startBox.w,
          h: d.startBox.h,
        };
      }
      let x0 = d.startBox.x;
      let y0 = d.startBox.y;
      let x1 = d.startBox.x + d.startBox.w;
      let y1 = d.startBox.y + d.startBox.h;
      if (d.mode.includes('w')) x0 = Math.max(0, Math.min(p.x, x1 - MIN));
      if (d.mode.includes('e')) x1 = Math.min(W, Math.max(p.x, x0 + MIN));
      if (d.mode.includes('n')) y0 = Math.max(0, Math.min(p.y, y1 - MIN));
      if (d.mode.includes('s')) y1 = Math.min(H, Math.max(p.y, y0 + MIN));
      return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    },
    [source],
  );

  // Viewport rect, cached: getBoundingClientRect is a forced-layout read and
  // sat inside every pointermove. It only changes on resize/scroll, so cache
  // it and invalidate there (plus a refresh on every pointerdown for safety).
  const vpRectRef = useRef<DOMRect | null>(null);
  const vpRect = useCallback((): DOMRect => {
    return (vpRectRef.current ??= viewportRef.current!.getBoundingClientRect());
  }, []);
  useEffect(() => {
    const invalidate = () => {
      vpRectRef.current = null;
    };
    window.addEventListener('resize', invalidate);
    window.addEventListener('scroll', invalidate, true);
    return () => {
      window.removeEventListener('resize', invalidate);
      window.removeEventListener('scroll', invalidate, true);
    };
  }, []);

  // Client → world (composition canvas) coordinates.
  const toWorld = useCallback(
    (clientX: number, clientY: number): Point => {
      const rect = vpRect();
      const v = viewRef.current;
      return { x: (clientX - rect.left - v.tx) / v.s, y: (clientY - rect.top - v.ty) / v.s };
    },
    [vpRect],
  );

  // Client → artwork image coordinates (what every edit tool works in).
  const toImage = useCallback(
    (clientX: number, clientY: number): Point => {
      const w = toWorld(clientX, clientY);
      if (!composition) return w;
      const la = liveArtRef.current;
      const a = (-la.rotation * Math.PI) / 180;
      const cos = Math.cos(a);
      const sin = Math.sin(a);
      const dx = w.x - la.cx;
      const dy = w.y - la.cy;
      return {
        x: cropR.x + cropR.w / 2 + (dx * cos - dy * sin) / la.s,
        y: cropR.y + cropR.h / 2 + (dx * sin + dy * cos) / la.s,
      };
    },
    [toWorld, composition, cropR],
  );

  // Wheel / trackpad zoom. Two fixes over the naive per-event step:
  //  - The step scales with deltaY (exp), so a trackpad's stream of tiny
  //    events zooms by finger travel instead of 12% × dozens of events.
  //  - Events move a TARGET view; a rAF loop eases the real view toward it
  //    (lerp, log-space for scale), so wheel notches feel smooth, not steppy.
  // A trackpad pinch arrives as ctrl+wheel; the browser's default for that is
  // page zoom, so the listener is attached natively with passive:false (React
  // 17+ delegates onWheel passively — preventDefault would be ignored) and the
  // canvas takes the gesture itself, at a higher gain to match OS pinch feel.
  const animateZoom = useCallback(() => {
    const step = () => {
      const a = zoomAnim.current;
      if (!a) return;
      const v = viewRef.current;
      const t = a.target;
      if (Math.abs(Math.log(t.s / v.s)) < 0.004 && Math.abs(t.tx - v.tx) < 0.5 && Math.abs(t.ty - v.ty) < 0.5) {
        zoomAnim.current = null;
        viewRef.current = t;
        applyView();
        drawCompRef.current(); // settle: zoom-dependent chrome (Move outline)
        return;
      }
      const k = 0.35; // per-frame ease toward the target
      viewRef.current = { s: v.s * Math.pow(t.s / v.s, k), tx: v.tx + (t.tx - v.tx) * k, ty: v.ty + (t.ty - v.ty) * k };
      applyView();
      a.raf = requestAnimationFrame(step);
    };
    zoomAnim.current!.raf = requestAnimationFrame(step);
  }, [applyView]);

  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp || !source) return;
    const onWheelNative = (e: WheelEvent) => {
      e.preventDefault();
      const rect = vpRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 16; // lines → px
      else if (e.deltaMode === 2) dy *= vp.clientHeight; // pages → px
      const gain = e.ctrlKey ? 0.01 : 0.0015; // pinch vs scroll
      // Chain from the pending target so rapid ticks accumulate exactly.
      const from = zoomAnim.current?.target ?? viewRef.current;
      const s = Math.min(20, Math.max(0.05, from.s * Math.exp(-dy * gain)));
      const k = s / from.s;
      const target = { s, tx: cx - (cx - from.tx) * k, ty: cy - (cy - from.ty) * k };
      if (zoomAnim.current) zoomAnim.current.target = target;
      else {
        zoomAnim.current = { target, raf: 0 };
        animateZoom();
      }
    };
    vp.addEventListener('wheel', onWheelNative, { passive: false });
    return () => {
      vp.removeEventListener('wheel', onWheelNative);
      stopZoomAnim();
    };
  }, [source, animateZoom, stopZoomAnim, vpRect]);

  // Live stroke preview, drawn INCREMENTALLY: only the segments added since
  // the last call are stroked (no full-canvas clear + full-path restroke per
  // pointermove — that was O(stroke length) per event on an image-sized
  // canvas). Round caps/joins make per-segment strokes of an opaque color
  // visually identical to one continuous path.
  const strokeDrawn = useRef(0); // index of the last point already stroked
  const drawLiveStroke = useCallback(() => {
    const overlay = overlayRef.current;
    const pts = drawing.current;
    if (!overlay || !pts || !pts.length) return;
    const ctx = overlay.getContext('2d')!;
    // Live preview color matches what the stroke will do: Border and Color
    // both land in the fill color; the Color eraser is checker-gray.
    const c = drawKind.current === 'unpaint' ? 'rgba(160,167,178,0.9)' : edits.color;
    ctx.strokeStyle = c;
    ctx.fillStyle = c;
    ctx.lineWidth = brushSize;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (strokeDrawn.current === 0) {
      ctx.clearRect(0, 0, overlay.width, overlay.height);
      ctx.beginPath();
      ctx.arc(pts[0].x, pts[0].y, brushSize / 2, 0, Math.PI * 2);
      ctx.fill();
    }
    if (pts.length > 1 && strokeDrawn.current < pts.length - 1) {
      ctx.beginPath();
      const from = Math.max(0, strokeDrawn.current);
      ctx.moveTo(pts[from].x, pts[from].y);
      for (let i = from + 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.stroke();
    }
    strokeDrawn.current = pts.length - 1;
  }, [brushSize, edits.color]);

  const drawLiveErase = useCallback(() => {
    const overlay = overlayRef.current;
    const pts = drawing.current;
    if (!overlay || !pts || !pts.length) return;
    const ctx = overlay.getContext('2d')!;
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.closePath();
    ctx.fillStyle = 'rgba(229, 57, 53, 0.22)';
    ctx.fill();
    const s = esNow();
    ctx.strokeStyle = '#e53935';
    ctx.lineWidth = Math.max(1.5, 2 / s);
    ctx.setLineDash([7 / s, 5 / s]);
    ctx.stroke();
  }, [esNow]);

  const drawLiveOcr = useCallback(
    (cur: Point) => {
      const overlay = overlayRef.current;
      if (!overlay || !ocrStart.current) return;
      const ctx = overlay.getContext('2d')!;
      ctx.clearRect(0, 0, overlay.width, overlay.height);
      const r = normRect(ocrStart.current, cur);
      ctx.fillStyle = 'rgba(0, 119, 204, 0.14)';
      ctx.fillRect(r.x, r.y, r.w, r.h);
      const s = esNow();
      ctx.strokeStyle = '#0077cc';
      ctx.lineWidth = Math.max(1.5, 2 / s);
      ctx.setLineDash([7 / s, 5 / s]);
      ctx.strokeRect(r.x, r.y, r.w, r.h);
    },
    [esNow],
  );

  const clearOverlay = () => {
    const o = overlayRef.current;
    if (o) o.getContext('2d')!.clearRect(0, 0, o.width, o.height);
  };

  // Graft ghost: draw the lifted part's bitmap translated by (offX,offY) in
  // image space, translucent, with a dashed bbox so the drop target is clear.
  const drawGraftGhost = useCallback((offX: number, offY: number) => {
    const overlay = overlayRef.current;
    const g = grafting.current;
    if (!overlay || !g) return;
    const ctx = overlay.getContext('2d')!;
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    const dx = g.ox + offX;
    const dy = g.oy + offY;
    ctx.save();
    ctx.globalAlpha = 0.6;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(g.ghost, dx, dy);
    ctx.restore();
    const s = esNow();
    ctx.strokeStyle = '#0aa84f';
    ctx.lineWidth = Math.max(1.5, 2 / s);
    ctx.setLineDash([7 / s, 5 / s]);
    ctx.strokeRect(dx, dy, g.ghost.width, g.ghost.height);
    ctx.setLineDash([]);
  }, [esNow]);

  // Cut tool: draw the in-progress polygon — translucent red interior, vertex
  // dots, and (for mouse hover) a rubber-band edge to the cursor. The first
  // vertex is drawn larger as the "click here to close" target.
  const drawLivePoly = useCallback(() => {
    const overlay = overlayRef.current;
    if (!overlay) return;
    const ctx = overlay.getContext('2d')!;
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    const pts = polyPts.current;
    if (!pts.length) return;
    const s = esNow();
    const path = polyCursor.current ? [...pts, polyCursor.current] : pts;
    ctx.beginPath();
    ctx.moveTo(path[0].x, path[0].y);
    for (let i = 1; i < path.length; i++) ctx.lineTo(path[i].x, path[i].y);
    ctx.closePath();
    ctx.fillStyle = 'rgba(229, 57, 53, 0.18)';
    ctx.fill();
    ctx.strokeStyle = '#e53935';
    ctx.lineWidth = Math.max(1.5, 2 / s);
    ctx.setLineDash([]);
    ctx.stroke();
    const r = 4 / s;
    for (let i = 0; i < pts.length; i++) {
      ctx.beginPath();
      ctx.arc(pts[i].x, pts[i].y, i === 0 ? r * 1.7 : r, 0, Math.PI * 2);
      ctx.fillStyle = i === 0 ? '#fff' : '#e53935';
      ctx.fill();
      ctx.lineWidth = 1.5 / s;
      ctx.strokeStyle = '#e53935';
      ctx.stroke();
    }
  }, [esNow]);

  // Commit the polygon as a source-level cutout: the region's ink is removed
  // BEFORE the flood, so the fill recomputes as if it was never drawn.
  const commitPoly = useCallback(() => {
    const pts = polyPts.current;
    polyPts.current = [];
    polyCursor.current = null;
    onCutDraftChange(false);
    clearOverlay();
    if (pts.length >= 3) onCutout(pts.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) })));
  }, [onCutout, onCutDraftChange]);

  const cancelPoly = useCallback(() => {
    polyPts.current = [];
    polyCursor.current = null;
    onCutDraftChange(false);
    clearOverlay();
  }, [onCutDraftChange]);

  // Always-fresh handles so the keydown effect can commit/redraw without going stale.
  const commitPolyRef = useRef(commitPoly);
  commitPolyRef.current = commitPoly;
  const cancelPolyRef = useRef(cancelPoly);
  cancelPolyRef.current = cancelPoly;
  const drawLivePolyRef = useRef(drawLivePoly);
  drawLivePolyRef.current = drawLivePoly;
  const onCutDraftChangeRef = useRef(onCutDraftChange);
  onCutDraftChangeRef.current = onCutDraftChange;

  // Abandon any in-progress one-finger action without committing it.
  const cancelActiveGesture = () => {
    drawing.current = null;
    cropDrag.current = null;
    liveCrop.current = null;
    ocrStart.current = null;
    panning.current = null;
    pendingTap.current = null;
    grafting.current = null;
    if (layerDrag.current || layerResize.current || layerRotate.current) {
      layerDrag.current = null;
      layerResize.current = null;
      layerRotate.current = null;
      // Drop the live drag from the preview (incl. a mid-drag artwork shift).
      for (const g of [artGroupARef.current, artGroupBRef.current]) if (g) g.style.transform = artT;
      liveArtRef.current = composition
        ? {
            cx: composition.artRect.x + composition.artRect.w / 2,
            cy: composition.artRect.y + composition.artRect.h / 2,
            s: af,
            rotation: composition.artRotation,
          }
        : { cx: cropR.x + cropR.w / 2, cy: cropR.y + cropR.h / 2, s: 1, rotation: 0 };
      scheduleChrome();
      drawCompRef.current();
    }
    polyPts.current = [];
    polyCursor.current = null;
    onCutDraftChangeRef.current(false);
    clearOverlay();
    drawCropRef.current();
  };

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (!source) return;
      // A manual gesture takes over the view: land any in-flight wheel zoom.
      stopZoomAnim();
      vpRectRef.current = viewportRef.current!.getBoundingClientRect();
      (e.target as Element).setPointerCapture(e.pointerId);
      pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

      // Second finger down: start a pinch/two-finger-pan and drop any tool action.
      if (pointers.current.size === 2) {
        cancelActiveGesture();
        const [a, b] = [...pointers.current.values()];
        pinch.current = {
          dist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
          mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
          view: { ...viewRef.current },
        };
        return;
      }
      if (pointers.current.size > 2) return;

      // Single pointer. Ignore a leftover finger from a just-ended pinch.
      if (suppress.current) return;

      // Double-tap on touch selects the Pan tool and starts panning immediately.
      if (e.pointerType !== 'mouse') {
        const now = Date.now();
        const lt = lastTapUp.current;
        if (tool !== 'cut' && lt && now - lt.t < 300 && Math.hypot(e.clientX - lt.x, e.clientY - lt.y) < 30) {
          lastTapUp.current = null;
          downAt.current = null;
          onDoubleTapPan();
          panning.current = { x: e.clientX, y: e.clientY, tx: viewRef.current.tx, ty: viewRef.current.ty };
          return;
        }
        downAt.current = { t: now, x: e.clientX, y: e.clientY };
      }

      const isPan = tool === 'pan' || spaceDown.current || e.button === 1 || e.button === 2;
      if (isPan) {
        panning.current = { x: e.clientX, y: e.clientY, tx: viewRef.current.tx, ty: viewRef.current.ty };
        return;
      }
      const p = toImage(e.clientX, e.clientY);
      const pw = toWorld(e.clientX, e.clientY);
      if (tool === 'rotate' && composition) {
        const id = selectedLayerId ?? ART_ID;
        const rotation0 = id === ART_ID ? composition.artRotation : selectedLayerRotation;
        onLayerSelect(id);
        layerRotate.current = { id, startX: e.clientX, startY: e.clientY, rotation0, rotation: rotation0 };
        return;
      }
      // Layer dragging. The Move tool grabs whatever layer is FRONT-MOST under
      // the pointer (the artwork included); a corner handle of the selected
      // layer beats everything and starts a resize. Under every other tool
      // except Crop, a press on an asset OUTSIDE the artwork drags it directly
      // (click the background, move the background); presses over the artwork
      // always belong to the active tool.
      if (composition && (tool === 'move' || tool !== 'crop')) {
        const { FW, FH, below, above, artRect } = composition;
        const full = { x: 0, y: 0, w: FW, h: FH };
        // Corner handles of the selected layer (Move tool only — that's when
        // they're drawn). Checked before body hits: a handle may overlap
        // another layer, and grabbing it must win.
        if (tool === 'move' && selectedLayerId) {
          let rr: CropRect | null = null;
          let s0 = 1;
          let rotation = 0;
          if (selectedLayerId === ART_ID) {
            rr = artRect;
            rotation = composition.artRotation;
            // Invert assetRect: the artwork's committed scale from its rect.
            s0 = artRect.w / (cropR.w * Math.min(FW / cropR.w, FH / cropR.h));
          } else {
            const l = [...below, ...above].find((x) => x.id === selectedLayerId);
            if (l) {
              rr = assetRect(l, l.w, l.h, full);
              s0 = l.scale;
              rotation = l.rotation;
            }
          }
          if (rr && rr.w > 0 && rr.h > 0) {
            const tol = (e.pointerType === 'touch' ? 24 : 12) / viewRef.current.s;
            const corners = rectCorners(rr, rotation);
            for (let i = 0; i < corners.length; i++) {
              const handle = corners[i];
              if (Math.hypot(pw.x - handle.x, pw.y - handle.y) > tol) continue;
              const anchor = corners[(i + 2) % 4];
              const center = { x: rr.x + rr.w / 2, y: rr.y + rr.h / 2 };
              layerResize.current = {
                id: selectedLayerId,
                anchor,
                d0: Math.hypot(handle.x - anchor.x, handle.y - anchor.y),
                s0,
                w0: rr.w,
                h0: rr.h,
                vx: center.x - anchor.x,
                vy: center.y - anchor.y,
                cx: (rr.x + rr.w / 2) / FW,
                cy: (rr.y + rr.h / 2) / FH,
                scale: s0,
                W: FW,
                H: FH,
              };
              return;
            }
          }
        }
        if (tool === 'move' || !pointInLayer(pw, artRect, composition.artRotation)) {
          type Hit = { id: string; r: CropRect; cx: number; cy: number; rotation: number };
          const stack: Hit[] = [
            ...below.map((l) => ({ id: l.id, r: assetRect(l, l.w, l.h, full), cx: l.cx, cy: l.cy, rotation: l.rotation })),
            ...(tool === 'move'
              ? [{ id: ART_ID, r: artRect, cx: (artRect.x + artRect.w / 2) / FW, cy: (artRect.y + artRect.h / 2) / FH, rotation: composition.artRotation }]
              : []),
            ...above.map((l) => ({ id: l.id, r: assetRect(l, l.w, l.h, full), cx: l.cx, cy: l.cy, rotation: l.rotation })),
          ]; // back → front
          let hit: Hit | null = null;
          for (let i = stack.length - 1; i >= 0 && !hit; i--) if (pointInLayer(pw, stack[i].r, stack[i].rotation)) hit = stack[i];
          if (hit) {
            onLayerSelect(hit.id);
            layerDrag.current = { id: hit.id, start: pw, cx0: hit.cx, cy0: hit.cy, cx: hit.cx, cy: hit.cy, W: FW, H: FH };
            return;
          }
        }
      }
      if (tool === 'move') {
        // Nothing under the pointer (or no layers at all): pan.
        panning.current = { x: e.clientX, y: e.clientY, tx: viewRef.current.tx, ty: viewRef.current.ty };
        return;
      }
      // A tap on a suggestion marker applies that fix, under any edit tool.
      if (tool === 'fix' || tool === 'reopen' || tool === 'border' || tool === 'erase' || tool === 'paint' || tool === 'unpaint') {
        const hit = hitSuggestion(p);
        if (hit) {
          // Mouse applies on down; touch defers to up (like Reopen taps) so a
          // pinch that starts here doesn't misfire a suggestion.
          if (e.pointerType === 'mouse') onApplySuggestion(hit.kind, hit.mid);
          else pendingTap.current = { id: e.pointerId, x: e.clientX, y: e.clientY, marker: hit };
          return;
        }
      }
      if (tool === 'fix' || tool === 'reopen') {
        // Mouse commits on down (desktop parity); touch defers to up so a
        // two-finger pinch that starts here doesn't leave a stray reopen.
        if (e.pointerType === 'mouse') (tool === 'fix' ? onFix : onReopen)({ x: Math.round(p.x), y: Math.round(p.y) });
        else pendingTap.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
      } else if (tool === 'crop') {
        const box = cropRect ?? { x: 0, y: 0, w: source.w, h: source.h };
        const mode = cropModeAt(p, box);
        cropDrag.current = { mode, startImg: p, startBox: mode === 'new' ? { x: p.x, y: p.y, w: 0, h: 0 } : box };
        liveCrop.current = cropDrag.current.startBox;
        drawCrop();
      } else if (tool === 'border' || tool === 'paint' || tool === 'unpaint') {
        drawKind.current = tool;
        drawing.current = [p];
        strokeDrawn.current = 0;
        drawLiveStroke();
      } else if (tool === 'erase') {
        drawKind.current = 'erase';
        drawing.current = [p];
        drawLiveErase();
      } else if (tool === 'cut') {
        // Click-to-place vertices. Clicking the first vertex (generous
        // screen-constant target) closes & cuts; X or Enter also commit.
        const pts = polyPts.current;
        if (pts.length >= 3 && Math.hypot(p.x - pts[0].x, p.y - pts[0].y) <= 22 / esNow()) {
          commitPoly();
          return;
        }
        pts.push(p);
        polyCursor.current = p;
        onCutDraftChange(true);
        drawLivePoly();
      } else if (tool === 'ocr') {
        ocrStart.current = p;
        drawLiveOcr(p);
      } else if (tool === 'graft') {
        // Lift the detached ink component under the tap. No-op if there's no
        // grabbable part there (empty paper, the figure, or on-fill text).
        if (!masks) return;
        const lifted = liftComponentAt(masks, source.w, source.h, p.x, p.y);
        if (!lifted) return;
        const bw = lifted.x1 - lifted.x0 + 1;
        const bh = lifted.y1 - lifted.y0 + 1;
        const gc = document.createElement('canvas');
        gc.width = bw;
        gc.height = bh;
        const gctx = gc.getContext('2d')!;
        const img = gctx.createImageData(bw, bh);
        for (const m of lifted.members) {
          const idx = ((m.y - lifted.y0) * bw + (m.x - lifted.x0)) * 4;
          img.data[idx] = 17;
          img.data[idx + 1] = 17;
          img.data[idx + 2] = 17;
          img.data[idx + 3] = 255;
        }
        gctx.putImageData(img, 0, 0);
        grafting.current = { members: lifted.members, downImg: p, ghost: gc, ox: lifted.x0, oy: lifted.y0 };
        drawGraftGhost(0, 0);
      }
    },
    [source, masks, tool, toImage, toWorld, esNow, cropRect, cropR, cropModeAt, drawCrop, onReopen, onFix, drawLiveStroke, drawLiveErase, drawLiveOcr, drawGraftGhost, commitPoly, drawLivePoly, onCutDraftChange, onDoubleTapPan, hitSuggestion, onApplySuggestion, composition, selectedLayerId, selectedLayerRotation, onLayerSelect, stopZoomAnim],
  );

  const onPointerMove = useCallback(
    (e: React.PointerEvent) => {
      if (pointers.current.has(e.pointerId)) {
        pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }

      // Pinch-to-zoom + two-finger pan, relative to the gesture-start snapshot.
      if (pinch.current && pointers.current.size >= 2) {
        const [a, b] = [...pointers.current.values()];
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
        const rect = vpRect();
        const start = pinch.current;
        const s = Math.min(20, Math.max(0.05, start.view.s * (dist / start.dist)));
        const k = s / start.view.s;
        const smx = start.mid.x - rect.left;
        const smy = start.mid.y - rect.top;
        const cmx = mid.x - rect.left;
        const cmy = mid.y - rect.top;
        viewRef.current = { s, tx: cmx - (smx - start.view.tx) * k, ty: cmy - (smy - start.view.ty) * k };
        applyView();
        return;
      }

      if (panning.current) {
        const pan = panning.current;
        viewRef.current = { ...viewRef.current, tx: pan.tx + (e.clientX - pan.x), ty: pan.ty + (e.clientY - pan.y) };
        applyView();
        return;
      }
      if (pendingTap.current) {
        const d = Math.hypot(e.clientX - pendingTap.current.x, e.clientY - pendingTap.current.y);
        if (d > 12) pendingTap.current = null; // drifted too far to count as a tap
        return;
      }
      if (layerRotate.current) {
        const r = layerRotate.current;
        r.rotation = rotationFromDrag(r.rotation0, e.clientX - r.startX, e.clientY - r.startY, e.shiftKey);
        if (r.id === ART_ID && composition) {
          const t = artworkTransform(composition.artRect, cropR, r.rotation);
          for (const g of [artGroupARef.current, artGroupBRef.current]) if (g) g.style.transform = t;
          liveArtRef.current = {
            cx: composition.artRect.x + composition.artRect.w / 2,
            cy: composition.artRect.y + composition.artRect.h / 2,
            s: af,
            rotation: r.rotation,
          };
          scheduleChrome();
        }
        drawCompRef.current();
        return;
      }
      if (layerResize.current) {
        const z = layerResize.current;
        const cur = toWorld(e.clientX, e.clientY);
        // New scale from how far the pointer sits from the fixed anchor,
        // relative to where the handle started (aspect is always preserved).
        z.scale = Math.max(0.05, z.s0 * (Math.hypot(cur.x - z.anchor.x, cur.y - z.anchor.y) / z.d0));
        const k = z.scale / z.s0;
        z.cx = (z.anchor.x + z.vx * k) / z.W;
        z.cy = (z.anchor.y + z.vy * k) / z.H;
        if (z.id === ART_ID) {
          // Rescale the artwork's canvas groups live; commit re-renders them.
          const liveAf = (z.w0 * k) / cropR.w;
          const x = z.cx * z.W - (z.w0 * k) / 2;
          const y = z.cy * z.H - (z.h0 * k) / 2;
          const liveRect = { x, y, w: z.w0 * k, h: z.h0 * k };
          const t = artworkTransform(liveRect, cropR, composition?.artRotation ?? 0);
          for (const g of [artGroupARef.current, artGroupBRef.current]) if (g) g.style.transform = t;
          liveArtRef.current = { cx: x + liveRect.w / 2, cy: y + liveRect.h / 2, s: liveAf, rotation: composition?.artRotation ?? 0 };
          scheduleChrome();
        }
        drawCompRef.current();
        return;
      }
      if (layerDrag.current) {
        const d = layerDrag.current;
        const cur = toWorld(e.clientX, e.clientY);
        d.cx = d.cx0 + (cur.x - d.start.x) / d.W;
        d.cy = d.cy0 + (cur.y - d.start.y) / d.H;
        if (d.id === ART_ID && composition) {
          // Slide the artwork's canvas groups live; commit re-renders them.
          const { artRect } = composition;
          const x = d.cx * d.W - artRect.w / 2;
          const y = d.cy * d.H - artRect.h / 2;
          const liveRect = { x, y, w: artRect.w, h: artRect.h };
          const t = artworkTransform(liveRect, cropR, composition.artRotation);
          for (const g of [artGroupARef.current, artGroupBRef.current]) if (g) g.style.transform = t;
          liveArtRef.current = { cx: x + artRect.w / 2, cy: y + artRect.h / 2, s: af, rotation: composition.artRotation };
          scheduleChrome();
        }
        drawCompRef.current();
        return;
      }
      if (grafting.current) {
        const cur = toImage(e.clientX, e.clientY);
        drawGraftGhost(cur.x - grafting.current.downImg.x, cur.y - grafting.current.downImg.y);
        return;
      }
      if (cropDrag.current) {
        liveCrop.current = applyCropDrag(toImage(e.clientX, e.clientY));
        drawCrop();
        return;
      }
      if (ocrStart.current) {
        drawLiveOcr(toImage(e.clientX, e.clientY));
        return;
      }
      // Cut tool: no button held between clicks — track the cursor for the
      // rubber-band edge to the next vertex (mouse hover; touch has none).
      if (polyPts.current.length) {
        polyCursor.current = toImage(e.clientX, e.clientY);
        drawLivePoly();
        return;
      }
      if (drawing.current) {
        // Take every coalesced sample (120Hz+ pens deliver several per event)
        // so committed strokes keep full fidelity; the preview then draws all
        // the new segments in one pass.
        const ne = e.nativeEvent as PointerEvent;
        const coalesced = ne.getCoalescedEvents?.() ?? [];
        if (coalesced.length) {
          for (const ev of coalesced) drawing.current.push(toImage(ev.clientX, ev.clientY));
        } else {
          drawing.current.push(toImage(e.clientX, e.clientY));
        }
        if (drawKind.current === 'erase') drawLiveErase();
        else drawLiveStroke();
      }
    },
    [toImage, toWorld, composition, cropR, af, drawLiveStroke, drawLiveErase, drawLiveOcr, drawLivePoly, drawGraftGhost, applyCropDrag, drawCrop, applyView, scheduleChrome, vpRect],
  );

  const onPointerUp = useCallback(
    (e: React.PointerEvent) => {
      pointers.current.delete(e.pointerId);

      // Remember a quick, stationary touch as a tap (for double-tap detection).
      if (downAt.current && e.pointerType !== 'mouse') {
        const now = Date.now();
        const moved = Math.hypot(e.clientX - downAt.current.x, e.clientY - downAt.current.y);
        lastTapUp.current = now - downAt.current.t < 250 && moved < 14 ? { t: now, x: e.clientX, y: e.clientY } : null;
        downAt.current = null;
      }

      if (pinch.current) {
        if (pointers.current.size < 2) {
          pinch.current = null;
          drawCompRef.current(); // settle: zoom-dependent chrome (Move outline)
        }
        // A finger remains after the pinch: ignore it until fully lifted.
        suppress.current = pointers.current.size >= 1;
        return;
      }
      if (pointers.current.size === 0) suppress.current = false;

      panning.current = null;

      if (layerRotate.current) {
        const r = layerRotate.current;
        layerRotate.current = null;
        if (r.rotation !== r.rotation0) onLayerRotate(r.id, r.rotation);
        else drawCompRef.current();
        return;
      }
      if (layerResize.current) {
        const z = layerResize.current;
        layerResize.current = null;
        if (z.scale !== z.s0) onLayerResize(z.id, z.cx, z.cy, z.scale);
        else drawCompRef.current();
        return;
      }
      if (layerDrag.current) {
        const d = layerDrag.current;
        layerDrag.current = null;
        if (d.cx !== d.cx0 || d.cy !== d.cy0) onLayerMove(d.id, d.cx, d.cy);
        else drawCompRef.current();
        return;
      }

      if (grafting.current) {
        const g = grafting.current;
        grafting.current = null;
        clearOverlay();
        const up = toImage(e.clientX, e.clientY);
        const dx = Math.round(up.x - g.downImg.x);
        const dy = Math.round(up.y - g.downImg.y);
        if ((dx !== 0 || dy !== 0) && g.members.length) onGraft({ src: g.members, dx, dy });
        return;
      }

      if (pendingTap.current && pendingTap.current.id === e.pointerId) {
        const tap = pendingTap.current;
        pendingTap.current = null;
        if (tap.marker) {
          onApplySuggestion(tap.marker.kind, tap.marker.mid);
        } else {
          const p = toImage(e.clientX, e.clientY);
          (tool === 'fix' ? onFix : onReopen)({ x: Math.round(p.x), y: Math.round(p.y) });
        }
        return;
      }
      if (cropDrag.current) {
        const box = liveCrop.current;
        cropDrag.current = null;
        liveCrop.current = null;
        if (box && box.w >= 5 && box.h >= 5 && source) {
          const W = source.w;
          const H = source.h;
          const full = box.x <= 0.5 && box.y <= 0.5 && box.x + box.w >= W - 0.5 && box.y + box.h >= H - 0.5;
          onSetCrop(
            full
              ? null
              : { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.w), h: Math.round(box.h) },
          );
        }
        drawCrop();
        return;
      }
      if (ocrStart.current) {
        const r = normRect(ocrStart.current, toImage(e.clientX, e.clientY));
        ocrStart.current = null;
        clearOverlay();
        if (r.w >= 6 && r.h >= 6) onOcrRegion({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) });
        return;
      }
      if (drawing.current) {
        const pts = drawing.current;
        if (drawKind.current === 'erase') {
          // A click (no real drag) erases the tapped ink component whole;
          // a drawn shape lassoes as before.
          if (pts.length >= 3) onErase(pts);
          else if (pts.length) onEraseTap(pts[0]);
        } else if (pts.length) {
          const s = { points: pts, size: brushSize };
          if (drawKind.current === 'paint') onPaint(s);
          else if (drawKind.current === 'unpaint') onUnpaint(s);
          else onAddStroke(s);
        }
        drawing.current = null;
        clearOverlay();
      }
    },
    [toImage, onSetCrop, onAddStroke, onPaint, onUnpaint, onErase, onEraseTap, onGraft, onOcrRegion, brushSize, onReopen, onFix, tool, source, drawCrop, onApplySuggestion, onLayerMove, onLayerResize, onLayerRotate],
  );

  const onPointerCancel = useCallback((e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
    if (pointers.current.size === 0) {
      suppress.current = false;
      cancelActiveGesture();
    } else {
      suppress.current = true;
    }
  }, []);

  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.code === 'Space') spaceDown.current = true;
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === 'Space') spaceDown.current = false;
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
  }, []);

  // Leaving the Cut tool abandons an in-progress polygon; so does switching
  // image (regardless of tool — a stale draft must never carry its coordinates
  // onto another scan).
  useEffect(() => {
    if (tool !== 'cut') cancelPolyRef.current();
  }, [tool]);
  useEffect(() => {
    cancelPolyRef.current();
  }, [source]);

  // Cut tool keys: X or Enter commits, Esc cancels, Backspace/Delete drops the
  // last vertex. Uses refs so it stays subscribed only while Cut is active.
  useEffect(() => {
    if (tool !== 'cut') return;
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (e.key === 'Enter' || (e.key.toLowerCase() === 'x' && !e.metaKey && !e.ctrlKey && !e.altKey)) {
        // X only commits once a closable shape exists; before that it's the
        // tool-select key (App's handler) and must stay inert here.
        if (e.key !== 'Enter' && polyPts.current.length < 3) return;
        e.preventDefault();
        commitPolyRef.current();
      } else if (e.key === 'Escape') {
        cancelPolyRef.current();
      } else if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault();
        polyPts.current.pop();
        if (!polyPts.current.length) {
          polyCursor.current = null;
          onCutDraftChangeRef.current(false);
        }
        drawLivePolyRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [tool]);

  const cursor = tool === 'pan' || tool === 'graft' ? 'grab' : tool === 'move' ? 'move' : tool === 'rotate' ? 'ew-resize' : tool === 'fix' || tool === 'reopen' ? 'crosshair' : tool === 'crop' || tool === 'erase' || tool === 'cut' || tool === 'ocr' ? 'crosshair' : 'cell';

  return (
    <div
      className={'viewport' + (showOriginal ? '' : ' checker')}
      ref={viewportRef}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onContextMenu={(e) => e.preventDefault()}
      style={{ cursor }}
    >
      {!source && <div className="empty">{hasImage ? 'Loading image…' : 'Import scans to begin →'}</div>}
      {source && tool === 'rotate' && (
        <div className="rotate-chip" ref={rotateChipRef} role="status" aria-live="polite">
          Drag ↑ or → clockwise
        </div>
      )}
      {/* The stage rides a compositor-only transform written directly by
          pan/zoom (see applyView) — no React re-render on view changes. */}
      <div className="stage" ref={stageRef} style={{ visibility: source ? 'visible' : 'hidden' }}>
        {/* World space: below-assets, the placed artwork, above-assets — then
            the live-tool overlay on top. */}
        <canvas ref={compBelowRef} className="compc" />
        <div className="artgroup" ref={artGroupARef} style={{ transform: artT }}>
          <canvas ref={baseRef} className="base" />
        </div>
        <canvas ref={compAboveRef} className="compc" />
        <div className="artgroup" ref={artGroupBRef} style={{ transform: artT }}>
          <canvas ref={overlayRef} className="overlay" />
        </div>
      </div>
      {/* Screen-space chrome: viewport-sized (not image-sized) canvases for the
          crop dim and suggestion markers, repainted via one rAF per view change. */}
      <canvas ref={cropCanvasRef} className="chrome" />
      <canvas ref={marksRef} className="chrome" />
    </div>
  );
});
