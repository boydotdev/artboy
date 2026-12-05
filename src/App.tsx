import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import { Editor, type Tool } from './Editor';
import { BoxRemover } from './BoxRemover';
import { BookMode } from './BookMode';
import { runAgent } from './agent';
import { loadAll, loadAssets, removeAsset, removeImage, saveAsset, saveImage } from './db';
import { ART_ID, compose, drawAssetLayers, drawPlacedImage, normalizeRotation, unionBounds, type PlacedAsset, type Placement } from './lib/layers';
import {
  cropImageData,
  decode,
  detectTopRuleCrop,
  effectiveCrop,
  exportPNG,
  otsu,
  renderToImageData,
  thumbnailPNG,
  thumbnailPNGFromBlob,
  toGray,
  trimToContent,
  withDpi,
  type Masks,
  type Source,
} from './lib/pipeline';
import { analyzeAsync, computeMasksAsync, eraseTapAsync, fillTapAsync } from './lib/workerClient';
import { idbDropMasks, idbGetMasks, idbPutMasks, idbPutMasksNow, memDrop, memGet, memPut, pipelineKey } from './lib/maskCache';
import { buildSuggestions, type StraySuggestion, type Suggestions } from './lib/suggest';
import { clearTrace, exportTraceZip, setTraceEnabled, trace, traceBlob, traceCount, traceEnabled } from './lib/trace';
import { outputFingerprints, sha256, stableJson, type GlobalOutputState, type OutputFingerprints } from './lib/fingerprint';
import {
  clearExportJob,
  loadExportJob,
  loadExportReceipt,
  receiptMemberMatches,
  saveExportJob,
  saveExportReceipt,
  type ExportJob,
  type ExportMember,
  type ExportReceipt,
} from './lib/exportState';
import { getCachedRender, putCachedRender } from './lib/renderCache';
import { ocrSmart } from './lib/ocr';
import { splitTwoPerPage, splitFourPerPage } from './lib/split';
import { fitArtworkCrop, offsetEditsForCrop } from './lib/framing';
import { rotateEditsCW, rotateImageDataCW } from './lib/rotate';
import { isTextEntryTarget, normalizeShortcutKey, shouldPreserveControlKey } from './lib/shortcuts';
import { nextPendingIndex } from './lib/reviewQueue';
import { LATEST_RELEASE, RELEASE_NOTES, hasUnseenRelease, markReleaseSeen, readSeenRelease } from './releaseNotes';
import {
  defaultEdits,
  DEFAULT_COLOR,
  NO_EDGES,
  type CropRect,
  type Edits,
  type Graft,
  type Point,
  type Asset,
  type Status,
  type Stroke,
  type StoredImage,
  type TriageCounts,
} from './types';

// Suggestion MARKERS were removed 2026-07-08 (Will's call, trace-6 verdict:
// the user spots issues faster by eye than the detectors flag them, and ~4
// junk markers/image had trained blindness). Detection still runs ONCE at
// import (triage): zero-issue scans auto-accept, and hairline outline gaps
// auto-seal as invisible flood dams. The rSeal gate is trace-validated:
// every gap fix the human kept sealed at rSeal ≤ 6; every harmful one
// (deliberate negative space) needed ≥ 12.
const AUTO_SEAL_MAX_RSEAL = 6;

// Figure framing: side bounds follow the orange fill so scanner/paper-edge ink
// cannot pull the crop outward. The artist asked for more horizontal breathing
// room while keeping the existing top/bottom framing.
const FIGURE_CROP_SIDE_PAD = 60;
const FIGURE_CROP_VERTICAL_PAD = 30;
const EXPORT_PAD = { x: FIGURE_CROP_SIDE_PAD, y: FIGURE_CROP_VERTICAL_PAD } as const;
const EXPORT_DPI = 300;

// Stable-ish identity for a suggestion marker (kind + rounded image coords), so
// an applied fix can be hidden immediately without waiting on the recompute.

// Read-only fallback for when no image is selected. Hoisted so it isn't
// re-allocated on every render (and so Editor gets a stable `edits` prop ref).
const EMPTY_EDITS = defaultEdits(128);

// Filename suffixes for the four figures of a 4-per-page split, in the order
// splitFourPerPage returns them (row-major from the top-left).
const QUAD_SUFFIX = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];

function pngName(name: string): string {
  return shortName(name) + '.png';
}

// Portrait labels sometimes include a full caption after the person's name.
// Luke's batches consistently put first + last first, so keep those two words
// and leave the occasional OCR split-name miss for manual correction.
function shortName(name: string): string {
  const stem = name.replace(/\.[^.]+$/, '').trim();
  return stem.split(/\s+/).slice(0, 2).join(' ') || 'untitled';
}

// --- Filmstrip grouping (render-only; the images array is never reordered) ---

type StripMode = 'all' | 'date' | 'session';

type StripGroup = {
  key: string;
  label: string;
  items: { im: StoredImage; idx: number }[]; // idx = position in the GLOBAL images array
  accepted: number;
};

function startOfDay(t: number): number {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// "Jul 3", with the year appended when it isn't the current one ("Jul 3, 2025").
function fmtDay(t: number): string {
  const d = new Date(t);
  const opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString(undefined, opts);
}

function dayLabel(dayStart: number): string {
  const today = startOfDay(Date.now());
  if (dayStart === today) return 'Today';
  const y = new Date(today);
  y.setDate(y.getDate() - 1); // DST-safe "yesterday"
  if (dayStart === y.getTime()) return 'Yesterday';
  return fmtDay(dayStart);
}

// "1:12 PM · 8 scans", day-prefixed when not today: "Jul 5 · 1:12 PM · 8 scans".
function sessionLabel(t: number, n: number): string {
  const time = new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const day = startOfDay(t) === startOfDay(Date.now()) ? '' : fmtDay(t) + ' · ';
  return `${day}${time} · ${n} scan${n === 1 ? '' : 's'}`;
}

// Group key of one image under a grouped mode. Legacy records (imported before
// these fields existed) fall into a shared trailing "Earlier" group per mode.
function groupKeyOf(im: StoredImage, mode: 'date' | 'session'): string {
  if (mode === 'date') return im.importedAt != null ? 'd:' + startOfDay(im.importedAt) : 'd:earlier';
  return im.sessionId ? 's:' + im.sessionId : 's:earlier';
}

function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// On phones, the Web Share API is the reliable way to get a file into
// Photos/Files; fall back to a normal download (desktop, unsupported browsers).
// canShare alone isn't enough of a gate: desktop Safari supports file sharing
// and would pop the macOS share sheet, so require a touch device too (iPadOS
// masquerades as Mac but reports maxTouchPoints > 1; desktop Macs report 0).
const isTouchDevice = /Android|iPhone|iPad|iPod/.test(navigator.userAgent) || navigator.maxTouchPoints > 1;
async function saveOrShare(blob: Blob, filename: string): Promise<'completed' | 'cancelled'> {
  const file = new File([blob], filename, { type: blob.type });
  const nav = navigator as Navigator & { canShare?: (d: unknown) => boolean };
  if (isTouchDevice && nav.canShare?.({ files: [file] })) {
    try {
      await nav.share({ files: [file] });
      return 'completed';
    } catch (err) {
      if ((err as Error).name === 'AbortError') return 'cancelled';
      // otherwise fall through to download
    }
  }
  download(blob, filename);
  return 'completed';
}

export function App() {
  const [images, setImages] = useState<StoredImage[]>([]);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [loadedSource, setLoadedSource] = useState<{ id: string; value: Source } | null>(null);
  const [tool, setTool] = useState<Tool>('fix');
  // Last two tools, for the Q "flip back" key. The recorded expert session is
  // a tight reopen<->erase ping-pong, so Q makes that loop a single key.
  const toolHist = useRef<{ prev: Tool; cur: Tool }>({ prev: 'erase', cur: 'fix' });
  useEffect(() => {
    if (tool !== toolHist.current.cur) toolHist.current = { prev: toolHist.current.cur, cur: tool };
  }, [tool]);
  const [brushSize, setBrushSize] = useState(6);
  const [showOriginal, setShowOriginal] = useState(false);
  const [splitMode, setSplitMode] = useState<'none' | 'two' | 'four'>('two');
  const [autoTrimTop, setAutoTrimTop] = useState(true);
  // Auto-name imports from the label text. Defaults ON when an OpenRouter key
  // is present (vision models read the hand-lettering well); OFF without one,
  // since Tesseract is hopeless on handwriting — there the OCR box tool with
  // a key is the way to name files.
  const [ocrNames, setOcrNames] = useState(() => !!(localStorage.getItem('artboy:or_key') ?? '').trim());
  const [ocrMsg, setOcrMsg] = useState('');
  const [busy, setBusy] = useState('');
  const [exporting, setExporting] = useState(false);
  const [rotating, setRotating] = useState(false);
  const exportGuard = useRef(false);
  const rotateGuard = useRef(false);
  const cutBusy = useRef(false);
  const cuttingImageId = useRef<string | null>(null);
  const cutReleaseAfterRender = useRef(new Map<string, string>());
  const rotatingImageId = useRef<string | null>(null);
  const rotateReleaseAfterRender = useRef(new Map<string, string>());
  const undoSourceBusy = useRef(new Set<string>());
  const undoReleaseAfterRender = useRef(new Map<string, string>());
  const exportCancel = useRef(false);
  const [exportReceipt, setExportReceipt] = useState<ExportReceipt | null>(null);
  const [exportJob, setExportJobState] = useState<ExportJob | null>(null);
  const [exportedIds, setExportedIds] = useState<Set<string>>(new Set());
  // True while an OS file drag is over the window (drop-anywhere import).
  const [dragOver, setDragOver] = useState(false);
  const dragDepth = useRef(0);
  // Mobile-only: which bottom sheet (filmstrip / adjustments) is open.
  const [sheet, setSheet] = useState<'none' | 'strip' | 'adjust' | 'results'>('none');
  // Filmstrip view: flat, grouped by import day, or grouped by import session.
  const [stripMode, setStripMode] = useState<StripMode>(() => {
    const v = localStorage.getItem('artboy:strip_mode');
    return v === 'date' || v === 'session' || v === 'all' ? v : 'all';
  });
  useEffect(() => {
    localStorage.setItem('artboy:strip_mode', stripMode);
  }, [stripMode]);
  // Collapsed group keys — in-memory only, reset on reload.
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  const seenGroups = useRef(new Set<string>());
  const [help, setHelp] = useState(false);
  // Batch text-box remover (#remove-boxes). Stays mounted once opened so
  // closing it never throws away a half-reviewed batch.
  const BOX_HASH = '#remove-boxes';
  const [boxTool, setBoxTool] = useState(() => window.location.hash === BOX_HASH);
  const [boxToolMounted, setBoxToolMounted] = useState(boxTool);
  const openBoxTool = useCallback(() => {
    setBoxTool(true);
    setBoxToolMounted(true);
    if (window.location.hash !== BOX_HASH) history.replaceState(null, '', BOX_HASH);
  }, []);
  const closeBoxTool = useCallback(() => {
    setBoxTool(false);
    if (window.location.hash === BOX_HASH) history.replaceState(null, '', window.location.pathname + window.location.search);
  }, []);
  useEffect(() => {
    const onHash = () => {
      if (window.location.hash === BOX_HASH) openBoxTool();
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [openBoxTool]);
  // Book layout (#book): plans the marathon book and exports an InDesign
  // script. Stays mounted once opened so closing it keeps the loaded folders.
  const BOOK_HASH = '#book';
  const [bookTool, setBookTool] = useState(() => window.location.hash === BOOK_HASH);
  const [bookToolMounted, setBookToolMounted] = useState(bookTool);
  const openBookTool = useCallback(() => {
    setBookTool(true);
    setBookToolMounted(true);
    if (window.location.hash !== BOOK_HASH) history.replaceState(null, '', BOOK_HASH);
  }, []);
  const closeBookTool = useCallback(() => {
    setBookTool(false);
    if (window.location.hash === BOOK_HASH) history.replaceState(null, '', window.location.pathname + window.location.search);
  }, []);
  useEffect(() => {
    const onHash = () => {
      if (window.location.hash === BOOK_HASH) openBookTool();
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [openBookTool]);
  const [releaseNotes, setReleaseNotes] = useState(() => {
    const seen = readSeenRelease();
    return { open: hasUnseenRelease(seen), seen };
  });
  const hasNewRelease = hasUnseenRelease(releaseNotes.seen);
  const dismissReleaseNotes = () => {
    markReleaseSeen();
    setReleaseNotes({ open: false, seen: LATEST_RELEASE.id });
  };
  const [orKey, setOrKey] = useState(() => localStorage.getItem('artboy:or_key') ?? '');
  const [orModel, setOrModel] = useState(() => localStorage.getItem('artboy:or_model') ?? 'anthropic/claude-sonnet-5');
  const [agentRunning, setAgentRunning] = useState(false);
  const [agentLog, setAgentLog] = useState<string[]>([]);
  const [showAgent, setShowAgent] = useState(true);
  const agentAbort = useRef<AbortController | null>(null);
  const [results, setResults] = useState<{ id: string; name: string; url: string | null; blob: Blob; fingerprint: string }[]>([]);
  const [strayQueue, setStrayQueue] = useState<{ imageId: string; items: StraySuggestion[]; index: number } | null>(null);
  const [strayBusy, setStrayBusy] = useState(false);
  const strayBusyRef = useRef(false);

  // Shared asset layers (backgrounds, frames, signatures) composited into
  // every image. Artwork position/size remain shared, but new orientation
  // changes belong to each scan and are baked by the one-click rotation below.
  // A nonzero angle from the old global tool is preserved until the user
  // explicitly clears it, so an upgrade never silently changes accepted art.
  const [assets, setAssets] = useState<Asset[]>([]);
  const [artOrder, setArtOrder] = useState(() => {
    const v = Number(localStorage.getItem('artboy:artwork_order'));
    return Number.isFinite(v) ? v : 0;
  });
  useEffect(() => {
    localStorage.setItem('artboy:artwork_order', String(artOrder));
  }, [artOrder]);
  const [artPlace, setArtPlace] = useState<Placement>(() => {
    try {
      const v = JSON.parse(localStorage.getItem('artboy:artwork_place') ?? '');
      if (v && typeof v.cx === 'number' && typeof v.cy === 'number' && typeof v.scale === 'number') {
        return { cx: v.cx, cy: v.cy, scale: v.scale, rotation: typeof v.rotation === 'number' ? normalizeRotation(v.rotation) : 0 };
      }
    } catch {
      /* fall through to default */
    }
    return { cx: 0.5, cy: 0.5, scale: 1, rotation: 0 };
  });
  useEffect(() => {
    localStorage.setItem('artboy:artwork_place', JSON.stringify(artPlace));
  }, [artPlace]);
  const hasLegacySharedRotation = Math.abs(artPlace.rotation) >= 0.0001;
  const [selectedLayerId, setSelectedLayerId] = useState<string | null>(ART_ID); // asset id or ART_ID
  const assetImgs = useRef(new Map<string, { img: CanvasImageSource; w: number; h: number }>());
  const assetUrls = useRef(new Map<string, string>()); // panel thumbnails
  const [assetsReady, setAssetsReady] = useState(0); // bumped per decoded bitmap
  const outputState = useMemo<GlobalOutputState>(() => ({ assets, artOrder, artPlace }), [assets, artOrder, artPlace]);
  const outputStateRef = useRef(outputState);
  outputStateRef.current = outputState;

  const sources = useRef(new Map<string, Source>());
  const thumbs = useRef(new Map<string, { blob: Blob; url: string }>());
  const thumbnailBusy = useRef(new Set<string>());
  const undoStacks = useRef(
    new Map<string, { edits: Edits; blob?: Blob; thumbnail?: Blob; source?: Source; sourceFingerprint?: string }[]>(),
  );

  // Decoded-source cache, LRU-bounded: each Source pins ~5 bytes/pixel
  // (ImageData + gray), so an unbounded cache made long batch sessions degrade
  // into GC pauses / mobile tab eviction. Eviction only drops the cache entry;
  // an open image's Source stays alive via React state.
  const SOURCE_CACHE_BUDGET = 48 << 20;
  const rememberSource = useCallback((id: string, src: Source) => {
    const m = sources.current;
    m.delete(id); // re-insert to refresh recency
    m.set(id, src);
    let bytes = 0;
    for (const value of m.values()) bytes += value.imageData.data.byteLength + value.gray.byteLength;
    for (const k of m.keys()) {
      if (bytes <= SOURCE_CACHE_BUDGET) break;
      if (k !== id) {
        const evicted = m.get(k)!;
        bytes -= evicted.imageData.data.byteLength + evicted.gray.byteLength;
        m.delete(k);
      }
    }
  }, []);

  // Debounced edit persistence: patchEdits fired a full IndexedDB record write
  // (multi-MB blob included) on every stroke/tap. Edits within a burst now
  // coalesce to one trailing write per image; flushed when the tab hides.
  const savePending = useRef(new Map<string, StoredImage>());
  const saveTimer = useRef<number | null>(null);
  const flushSaves = useCallback(() => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    for (const rec of savePending.current.values()) void saveImage(rec);
    savePending.current.clear();
  }, []);
  const saveImageDebounced = useCallback(
    (rec: StoredImage) => {
      savePending.current.set(rec.id, rec);
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = window.setTimeout(flushSaves, 400);
    },
    [flushSaves],
  );
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') flushSaves();
    };
    window.addEventListener('pagehide', flushSaves);
    document.addEventListener('visibilitychange', onHide);
    return () => {
      window.removeEventListener('pagehide', flushSaves);
      document.removeEventListener('visibilitychange', onHide);
      flushSaves();
    };
  }, [flushSaves]);

  const invalidateAccepted = useCallback((im: StoredImage): StoredImage => {
    if (im.status !== 'accepted' && (!im.acceptedFingerprint || im.changedSinceAccept)) return im;
    return { ...im, status: 'pending', autoAccepted: false, changedSinceAccept: true };
  }, []);

  const invalidateAllAccepted = useCallback(() => {
    setImages((prev) =>
      prev.map((im) => {
        const next = invalidateAccepted(im);
        if (next !== im) saveImageDebounced(next);
        return next;
      }),
    );
  }, [invalidateAccepted, saveImageDebounced]);

  const memberFor = useCallback(async (im: StoredImage, filename = pngName(im.name)): Promise<ExportMember> => {
    const fp = await outputFingerprints(im, outputStateRef.current);
    return { imageId: im.id, filename, ...fp };
  }, []);

  useEffect(() => {
    void Promise.all([loadExportReceipt(), loadExportJob()]).then(([receipt, job]) => {
      setExportReceipt(receipt ?? null);
      setExportJobState(job ?? null);
    });
  }, []);
  const [triageMsg, setTriageMsg] = useState('');
  const triagedOnLoad = useRef(false); // StrictMode double-mount guard
  const triageQueue = useRef<Promise<void>>(Promise.resolve());
  const postImportQueue = useRef<Promise<void>>(Promise.resolve());

  // Trace mode: record the whole session (see lib/trace.ts). Triage (auto-seal
  // + auto-accept) runs in trace mode too — it's part of the product now, and
  // its 'auto-seal' events are what future trace evals measure.
  const [traceMode, setTraceMode] = useState(traceEnabled);
  const traceRef = useRef(traceMode);
  traceRef.current = traceMode;
  const [traceN, setTraceN] = useState(0);
  useEffect(() => {
    if (traceMode) void traceCount().then(setTraceN);
  }, [traceMode]);
  const toggleTrace = useCallback((on: boolean) => {
    setTraceEnabled(on);
    setTraceMode(on);
    if (on) trace('trace-start', { ua: navigator.userAgent });
    else trace('trace-stop', {});
  }, []);
  const bumpTrace = useCallback(() => setTraceN((n) => n + 1), []);
  const downloadTrace = useCallback(async () => {
    setBusy('Packing trace…');
    const blob = await exportTraceZip();
    setBusy('');
    download(blob, `artboy-trace-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.zip`);
  }, []);
  const clearTraceUi = useCallback(async () => {
    if (!window.confirm('Clear the recorded trace?')) return;
    await clearTrace();
    setTraceN(0);
  }, []);

  const current = images.find((im) => im.id === currentId) ?? null;
  // Never render record B with record A's decoded pixels while a selection
  // change is waiting for its effect. That transient mismatch was especially
  // visible after deleting the current item: the successor looked duplicated.
  const source = loadedSource?.id === currentId ? loadedSource.value : null;
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const dropThumbUrl = useCallback((id: string) => {
    const cached = thumbs.current.get(id);
    if (cached) URL.revokeObjectURL(cached.url);
    thumbs.current.delete(id);
  }, []);
  const installThumbnail = useCallback(
    (rec: StoredImage, thumbnail: Blob): void => {
      const latest = imagesRef.current.find((im) => im.id === rec.id);
      if (!latest || latest.thumbnail || latest.blob !== rec.blob) return;
      dropThumbUrl(rec.id);
      setImages((prev) =>
        prev.map((im) => {
          if (im.id !== rec.id || im.thumbnail || im.blob !== rec.blob) return im;
          const next = { ...im, thumbnail };
          saveImageDebounced(next);
          return next;
        }),
      );
    },
    [dropThumbUrl, saveImageDebounced],
  );
  const ensureThumbnail = useCallback(
    async (rec: StoredImage, src: Source): Promise<void> => {
      if (rec.thumbnail || thumbnailBusy.current.has(rec.id)) return;
      thumbnailBusy.current.add(rec.id);
      try {
        installThumbnail(rec, await thumbnailPNG(src.imageData));
      } catch {
        /* A missing preview never blocks the source operation. */
      } finally {
        thumbnailBusy.current.delete(rec.id);
      }
    },
    [installThumbnail],
  );
  const backfillThumbnails = useCallback(
    async (recs: StoredImage[]): Promise<void> => {
      for (const original of recs) {
        const rec = imagesRef.current.find((im) => im.id === original.id) ?? original;
        if (rec.thumbnail) continue;
        try {
          const src = sources.current.get(rec.id);
          if (src) {
            await ensureThumbnail(rec, src);
          } else if (!thumbnailBusy.current.has(rec.id)) {
            thumbnailBusy.current.add(rec.id);
            try {
              installThumbnail(rec, await thumbnailPNGFromBlob(rec.blob));
            } finally {
              thumbnailBusy.current.delete(rec.id);
            }
          }
        } catch {
          /* A missing preview never blocks editing; a later open can retry. */
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    },
    [ensureThumbnail, installThumbnail],
  );
  // Manual acceptance owns the current output snapshot. Background triage can
  // still attach diagnostics while this id is here, but it must not auto-seal
  // underneath the fingerprint the user is accepting.
  const acceptingIds = useRef(new Set<string>());
  const acceptReleaseAfterRender = useRef(new Map<string, string>());
  useEffect(() => {
    for (const [id, fingerprint] of acceptReleaseAfterRender.current) {
      const im = images.find((candidate) => candidate.id === id);
      // Release only after React commits the accepted fingerprint. Queued
      // triage/OCR functional updaters therefore keep seeing the guard even
      // when their execution is deferred past setStatus's validation.
      if (!im || im.acceptedFingerprint === fingerprint) {
        acceptReleaseAfterRender.current.delete(id);
        acceptingIds.current.delete(id);
      }
    }
  }, [images]);

  // Grouped view of the filmstrip. Render-only: items carry their index in the
  // global images array, so S/D/arrow navigation and accept-advance (which walk
  // that array) are untouched. Within each group the existing order is kept.
  const stripGroups = useMemo<StripGroup[] | null>(() => {
    if (stripMode === 'all') return null;
    const map = new Map<string, { sort: number; items: { im: StoredImage; idx: number }[] }>();
    images.forEach((im, idx) => {
      const key = groupKeyOf(im, stripMode);
      // Legacy records sort as -1 → their "Earlier" group always trails.
      const sort =
        stripMode === 'date'
          ? im.importedAt != null
            ? startOfDay(im.importedAt)
            : -1
          : im.sessionId
            ? (im.importedAt ?? 0)
            : -1;
      const g = map.get(key);
      if (g) {
        g.items.push({ im, idx });
        g.sort = Math.max(g.sort, sort); // session group sorts by newest importedAt
      } else {
        map.set(key, { sort, items: [{ im, idx }] });
      }
    });
    return [...map.entries()]
      .sort((a, b) => b[1].sort - a[1].sort) // newest first; "Earlier" (-1) last
      .map(([key, g]) => ({
        key,
        label: key.endsWith(':earlier') ? 'Earlier' : stripMode === 'date' ? dayLabel(g.sort) : sessionLabel(g.sort, g.items.length),
        items: g.items,
        accepted: g.items.filter((x) => x.im.status === 'accepted').length,
      }));
  }, [images, stripMode]);

  // Seed collapse defaults the first time a group appears: fully-accepted
  // groups start closed — except the one holding the current selection, which
  // must never be hidden. After seeding, only the user (or the auto-expand
  // below) changes a group's state.
  useEffect(() => {
    if (!stripGroups) return;
    const toClose: string[] = [];
    for (const g of stripGroups) {
      if (seenGroups.current.has(g.key)) continue;
      seenGroups.current.add(g.key);
      if (g.items.length > 0 && g.accepted === g.items.length && !g.items.some((x) => x.im.id === currentId)) toClose.push(g.key);
    }
    if (toClose.length) {
      setCollapsedGroups((prev) => {
        const next = new Set(prev);
        for (const k of toClose) next.add(k);
        return next;
      });
    }
  }, [stripGroups, currentId]);

  const toggleGroup = useCallback((key: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  // Never leave the selection inside a closed group: when the current image
  // changes into a collapsed group (S/D navigation, accept-advance, mode
  // switch), auto-expand that group.
  useEffect(() => {
    if (!currentId || stripMode === 'all') return;
    const im = imagesRef.current.find((x) => x.id === currentId);
    if (!im) return;
    const key = groupKeyOf(im, stripMode);
    setCollapsedGroups((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }, [currentId, stripMode]);

  // Context breadcrumbs for the trace: which image is on screen, which tool.
  useEffect(() => {
    if (traceRef.current && currentId) trace('view', { imageId: currentId });
  }, [currentId]);
  useEffect(() => {
    if (traceRef.current) trace('tool', { tool });
  }, [tool]);

  // Run the auto-pass + detectors over a set of images in the background and
  // record what they find. Zero-issue images are auto-accepted (badged "auto"),
  // so review time goes only to the ones that need a human.
  const runTriage = useCallback((recs: StoredImage[]): Promise<void> => {
    const work = async () => {
      let done = 0;
      for (const rec of recs) {
        setTriageMsg(`Checking… ${++done}/${recs.length}`);
        try {
          // Use the cached Source when the image is already open; otherwise
          // decode without caching (a whole batch would pin too much memory).
          const src = sources.current.get(rec.id) ?? (await decode(rec.blob));
          await ensureThumbnail(rec, src);
          const analysis = await analyzeAsync(src, rec.edits);
          let cacheKey = pipelineKey(rec.edits, rec.sourceFingerprint);
          let cacheMasks = analysis.masks;
          const s = buildSuggestions(analysis, src.w, src.h, effectiveCrop(rec.edits, src.w, src.h));
          // Auto-seal hairline outline gaps as invisible flood dams. rSeal gate
          // trace-validated (2026-07-08): every fix the human kept sealed at
          // rSeal ≤ 6; every harmful candidate (deliberate negative space)
          // needed ≥ 12. Sealed gaps count as fixed for triage/auto-accept.
          const rawByXY = new Map(analysis.gaps.map((g) => [`${g.x}:${g.y}`, g]));
          const autoGaps = s.gaps.filter((g) => !g.tip && (rawByXY.get(`${g.x}:${g.y}`)?.rSeal ?? 99) <= AUTO_SEAL_MAX_RSEAL);
          let sealedEdits = rec.edits;
          if (autoGaps.length) {
            sealedEdits = { ...rec.edits, seals: [...(rec.edits.seals ?? []), ...autoGaps.flatMap((g) => g.strokes)] };
            try {
              const m = await computeMasksAsync(src, sealedEdits);
              cacheKey = pipelineKey(sealedEdits, rec.sourceFingerprint);
              cacheMasks = m;
            } catch {
              /* cache seeding only — first open recomputes */
            }
            if (traceRef.current) trace('auto-seal', { imageId: rec.id, gaps: autoGaps.length });
          }
          // Triage already computed exact masks. Cache only the final state.
          // The persistent write is awaited below so a batch cannot queue one
          // full-resolution pair per image behind compression.
          memPut(rec.id, cacheKey, cacheMasks);
          const triage: TriageCounts = {
            gaps: s.gaps.length - autoGaps.length,
            pockets: s.pockets.length,
            strays: s.strays.length,
            bare: s.bareCount,
            total: s.total - autoGaps.length,
          };
          const autoFingerprint =
            triage.total === 0
              ? (await outputFingerprints({ ...rec, edits: sealedEdits }, outputStateRef.current)).imageFingerprint
              : undefined;
          if (traceRef.current) {
            trace('triage-result', {
              imageId: rec.id,
              raw: { gaps: s.gaps.length, pockets: s.pockets.length, strays: s.strays.length, bare: s.bareCount },
              blockers: triage,
              autoAccepted: !!autoFingerprint,
            });
          }
          setImages((prev) =>
            prev.map((im) => {
              if (im.id !== rec.id) return im;
              // Don't clobber edits the user made—or the exact snapshot they are
              // accepting—while triage ran. Once accepted, background analysis
              // may add counts but never silently changes the rendered output.
              const canApply =
                im.status === 'pending' &&
                !acceptingIds.current.has(im.id) &&
                !undoSourceBusy.current.has(im.id) &&
                cuttingImageId.current !== im.id &&
                rotatingImageId.current !== im.id &&
                im.edits === rec.edits;
              const edits = canApply ? sealedEdits : im.edits;
              const clean = triage.total === 0 && canApply;
              const next: StoredImage = {
                ...im,
                edits,
                triage,
                ...(clean ? { status: 'accepted' as Status, autoAccepted: true, acceptedFingerprint: autoFingerprint, changedSinceAccept: false } : {}),
              };
              saveImageDebounced(next);
              return next;
            }),
          );
          await idbPutMasksNow(rec.id, cacheKey, src.w, src.h, cacheMasks);
        } catch {
          /* triage failed for this one — it just stays un-triaged */
        }
        // A task boundary gives WebKit a chance to retire the previous scan's
        // decoder/worker resources before the next full-resolution item.
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      setTriageMsg('');
    };
    const queued = triageQueue.current.then(work, work);
    triageQueue.current = queued.catch(() => {});
    return queued;
  }, [ensureThumbnail]);

  // Load shared assets on start and decode each into a drawable bitmap.
  useEffect(() => {
    loadAssets().then(async (recs) => {
      const normalized = await Promise.all(
        recs.map(async (a) => ({
          ...a,
          rotation: normalizeRotation(a.rotation ?? 0),
          sourceFingerprint: a.sourceFingerprint ?? (await sha256(a.blob)),
        })),
      );
      setAssets(normalized);
      for (const a of normalized) {
        if (!recs.find((old) => old.id === a.id)?.sourceFingerprint) void saveAsset(a);
        try {
          const bmp = await createImageBitmap(a.blob);
          assetImgs.current.set(a.id, { img: bmp, w: bmp.width, h: bmp.height });
          setAssetsReady((n) => n + 1);
        } catch {
          /* undecodable asset: its row still lists; the layer just doesn't draw */
        }
      }
    });
  }, []);

  // Load persisted work on start; triage anything pending that has never been
  // checked (e.g. batches imported before triage existed).
  useEffect(() => {
    loadAll().then(async (loaded) => {
      const recs = await Promise.all(
        loaded.map(async (rec) => {
          if (rec.sourceFingerprint) return rec;
          const next = { ...rec, sourceFingerprint: await sha256(rec.blob) };
          void saveImage(next);
          return next;
        }),
      );
      setImages(recs);
      if (recs.length) setCurrentId(recs.find((r) => r.status === 'pending')?.id ?? recs[0].id);
      if (!triagedOnLoad.current) {
        triagedOnLoad.current = true;
        const untriaged = recs.filter((r) => r.status === 'pending' && !r.triage);
        void (async () => {
          if (untriaged.length) await runTriage(untriaged);
          await backfillThumbnails(recs);
        })();
      }
    });
  }, [backfillThumbnails, runTriage]);

  // Decode the current image (cached) so masks can recompute.
  useEffect(() => {
    if (!current) {
      setLoadedSource(null);
      return;
    }
    const cached = sources.current.get(current.id);
    if (cached) {
      rememberSource(current.id, cached); // refresh recency
      void ensureThumbnail(current, cached);
      setLoadedSource({ id: current.id, value: cached });
      return;
    }
    let cancelled = false;
    decode(current.blob).then((src) => {
      rememberSource(current.id, src);
      void ensureThumbnail(current, src);
      if (!cancelled && current.id === currentId) setLoadedSource({ id: current.id, value: src });
    });
    return () => {
      cancelled = true;
    };
  }, [current, currentId, ensureThumbnail, rememberSource]);

  // Masks are computed OFF the main thread (mask worker). Processing kicks off
  // immediately whenever the image or a pipeline-relevant edit changes; the
  // previous result stays on screen (with a busy chip) until the new one lands.
  // Only recompute for inputs computeMasks actually uses — color, crop, and
  // edge-crop changes don't touch the pipeline.
  const [masks, setMasks] = useState<Masks | null>(null);
  const [maskBusy, setMaskBusy] = useState(false);
  const maskReq = useRef(0);
  // The "Processing…" chip only appears once a recompute has taken >300ms —
  // cache hits and quick recomputes shouldn't flash it.
  const [maskBusySlow, setMaskBusySlow] = useState(false);
  useEffect(() => {
    if (!maskBusy) {
      setMaskBusySlow(false);
      return;
    }
    const t = window.setTimeout(() => setMaskBusySlow(true), 300);
    return () => clearTimeout(t);
  }, [maskBusy]);

  useEffect(() => {
    // New image: drop the old image's masks immediately (they're wrong for it).
    setMasks(null);
  }, [source]);

  // Masks are cached per (image, pipeline-relevant edits) — see maskCache.ts.
  // Flipping between scans serves the in-memory copy synchronously, or the
  // gzip-persisted copy in ~100ms; only a genuinely new state hits the worker.
  const lastMasksId = useRef<string | null>(null);
  useEffect(() => {
    if (!source || !current) {
      setMasks(null);
      setMaskBusy(false);
      return;
    }
    const req = ++maskReq.current;
    const id = current.id;
    const key = pipelineKey(current.edits, current.sourceFingerprint);
    const switching = lastMasksId.current !== id;
    lastMasksId.current = id;
    const cached = memGet(id, key);
    if (cached) {
      if (traceRef.current) trace('mask-cache-hit', { imageId: id, layer: 'memory', fingerprint: key });
      setMasks(cached);
      setMaskBusy(false);
      return;
    }
    setMaskBusy(true);
    const fromWorker = () => {
      const startedAt = performance.now();
      if (traceRef.current) trace('mask-start', { imageId: id, fingerprint: key });
      computeMasksAsync(source, current.edits)
        .then((m) => {
          if (maskReq.current !== req) return; // stale response
          memPut(id, key, m);
          idbPutMasks(id, key, source.w, source.h, m);
          setMasks(m);
          setMaskBusy(false);
          if (traceRef.current) trace('mask-complete', { imageId: id, fingerprint: key, ms: Math.round(performance.now() - startedAt) });
        })
        .catch((err) => {
          if (maskReq.current !== req) return;
          setMaskBusy(false);
          if (traceRef.current) trace('mask-error', { imageId: id, fingerprint: key, error: (err as Error).message });
          console.error('mask worker failed', err);
        });
    };
    // The persisted layer is only worth a lookup when arriving at an image;
    // an edit to the current image goes straight to the worker.
    if (switching) {
      idbGetMasks(id, key, source.w, source.h).then((m) => {
        if (maskReq.current !== req) return;
        if (m) {
          if (traceRef.current) trace('mask-cache-hit', { imageId: id, layer: 'indexeddb', fingerprint: key });
          memPut(id, key, m);
          setMasks(m);
          setMaskBusy(false);
        } else {
          fromWorker();
        }
      });
    } else {
      fromWorker();
    }
  }, [
    source,
    current?.edits.threshold,
    current?.edits.closeRadius,
    current?.edits.edgeClean,
    current?.edits.strokes,
    current?.edits.seals,
    current?.edits.reopens,
    current?.edits.erases,
    current?.edits.cutouts,
    current?.edits.paints,
    current?.edits.unpaints,
    current?.edits.grafts,
    current?.edits.despeckle,
  ]);

  // Stable crop rect for the Editor so it doesn't redraw while sliders move.
  const editorCrop = useMemo(
    () => (source && current ? effectiveCrop(current.edits, source.w, source.h) : null),
    [source, current?.edits.cropRect, current?.edits.edgeCrop],
  );


  const thumbUrl = useCallback((rec: StoredImage): string | null => {
    if (!rec.thumbnail) return null;
    const cached = thumbs.current.get(rec.id);
    if (cached?.blob === rec.thumbnail) return cached.url;
    if (cached) URL.revokeObjectURL(cached.url);
    const url = URL.createObjectURL(rec.thumbnail);
    thumbs.current.set(rec.id, { blob: rec.thumbnail, url });
    return url;
  }, []);

  useEffect(
    () => () => {
      for (const cached of thumbs.current.values()) URL.revokeObjectURL(cached.url);
      thumbs.current.clear();
    },
    [],
  );

  const patchEdits = useCallback(
    (mutate: (e: Edits) => Edits, pushUndo: boolean, label = 'edit') => {
      if (
        !currentId ||
        rotatingImageId.current === currentId ||
        cuttingImageId.current === currentId ||
        undoSourceBusy.current.has(currentId)
      ) return;
      setImages((prev) =>
        prev.map((im) => {
          if (im.id !== currentId) return im;
          if (pushUndo) {
            const stack = undoStacks.current.get(im.id) ?? [];
            // Idempotent: React StrictMode double-invokes this updater in dev,
            // which used to push duplicate undo entries (undo then popped the
            // same state twice). Same edits object ref = same push, skip it.
            if (stack[stack.length - 1]?.edits !== im.edits) stack.push({ edits: im.edits });
            undoStacks.current.set(im.id, stack);
          }
          const next = { ...invalidateAccepted(im), edits: mutate(im.edits) };
          saveImageDebounced(next);
          if (traceRef.current) {
            trace('edit', { imageId: im.id, label, edits: next.edits });
            bumpTrace();
          }
          return next;
        }),
      );
    },
    [currentId, bumpTrace, saveImageDebounced, invalidateAccepted],
  );

  // Global fill color: when on, a color change applies to EVERY image (each
  // image still owns its edits.color, so exports and old records stay simple —
  // "global" just means the commit fans out).
  const [colorAll, setColorAll] = useState(() => localStorage.getItem('artboy:color_all') === '1');
  const [recentColors, setRecentColors] = useState<string[]>(() => {
    try {
      const value = JSON.parse(localStorage.getItem('artboy:recent_colors') ?? '[]');
      return Array.isArray(value) ? value.filter((x): x is string => /^#[0-9a-f]{6}$/i.test(x)).slice(0, 5) : [];
    } catch {
      return [];
    }
  });
  const rememberColor = useCallback((color: string) => {
    const normalized = color.toUpperCase();
    localStorage.setItem('artboy:last_color', normalized);
    setRecentColors((prev) => {
      const next = [normalized, ...prev.filter((x) => x.toUpperCase() !== normalized)].slice(0, 5);
      localStorage.setItem('artboy:recent_colors', JSON.stringify(next));
      return next;
    });
  }, []);
  useEffect(() => {
    localStorage.setItem('artboy:color_all', colorAll ? '1' : '0');
  }, [colorAll]);
  const applyColorToAll = useCallback(
    (color: string) => {
      if (rotatingImageId.current || cuttingImageId.current || undoSourceBusy.current.size) return;
      setImages((prev) =>
        prev.map((im) => {
          if (im.edits.color === color) return im;
          const next = { ...invalidateAccepted(im), edits: { ...im.edits, color } };
          saveImageDebounced(next);
          return next;
        }),
      );
    },
    [saveImageDebounced, invalidateAccepted],
  );

  // Debounced "live" editing for the heavy sliders (Contrast / Seal gaps /
  // Edge cleanup). Dragging updates a local draft instantly (smooth thumb +
  // value); the expensive recompute + persist runs once, ~180ms after settle.
  const [draftEdits, setDraftEdits] = useState<Edits | null>(null);
  const draftRef = useRef<{ id: string; edits: Edits } | null>(null);
  const draftTimer = useRef<number | null>(null);

  const commitEditsToId = useCallback((id: string, patch: Partial<Edits>) => {
    if (rotatingImageId.current === id || cuttingImageId.current === id || undoSourceBusy.current.has(id)) return;
    setImages((prev) =>
      prev.map((im) => {
        if (im.id !== id) return im;
        const next = { ...invalidateAccepted(im), edits: { ...im.edits, ...patch } };
        saveImageDebounced(next);
        if (traceRef.current) {
          trace('edit', { imageId: id, label: 'slider', patch, edits: next.edits });
          bumpTrace();
        }
        return next;
      }),
    );
  }, [bumpTrace, saveImageDebounced, invalidateAccepted]);

  const flushDraft = useCallback(() => {
    if (draftTimer.current) {
      clearTimeout(draftTimer.current);
      draftTimer.current = null;
    }
    const d = draftRef.current;
    draftRef.current = null;
    setDraftEdits(null);
    if (d) {
      const { threshold, closeRadius, edgeClean, color } = d.edits;
      commitEditsToId(d.id, { threshold, closeRadius, edgeClean, color });
      rememberColor(color);
      if (colorAll) applyColorToAll(color);
    }
  }, [commitEditsToId, colorAll, applyColorToAll, rememberColor]);

  const nudge = useCallback(
    (patch: Partial<Edits>) => {
      if (
        !current ||
        rotatingImageId.current === current.id ||
        cuttingImageId.current === current.id ||
        undoSourceBusy.current.has(current.id)
      ) return;
      const base = draftRef.current?.id === current.id ? draftRef.current.edits : current.edits;
      draftRef.current = { id: current.id, edits: { ...base, ...patch } };
      setDraftEdits(draftRef.current.edits);
      if (draftTimer.current) clearTimeout(draftTimer.current);
      draftTimer.current = window.setTimeout(flushDraft, 180);
    },
    [current, flushDraft],
  );

  // Flush any pending draft when leaving an image, so nothing is lost.
  useEffect(() => () => flushDraft(), [currentId, flushDraft]);

  // A hand-drawn gap bridge should disappear into the fill, not add a new
  // black line to the portrait. Seals block the flood exactly like ink while
  // rendering in the chosen fill color.
  const addStroke = useCallback(
    (s: Stroke) => patchEdits((e) => ({ ...e, seals: [...(e.seals ?? []), s] }), true, 'fill-border'),
    [patchEdits],
  );
  const addPaint = useCallback((s: Stroke) => patchEdits((e) => ({ ...e, paints: [...(e.paints ?? []), s] }), true, 'paint'), [patchEdits]);
  const addUnpaint = useCallback((s: Stroke) => patchEdits((e) => ({ ...e, unpaints: [...(e.unpaints ?? []), s] }), true, 'unpaint'), [patchEdits]);
  // The Reopen tool is a smart toggle: tap ORANGE → reopen it to background;
  // tap an UNFILLED white area → try to seal its outline locally and fill it
  // (tap-to-fill: handles open-fingered hands, hair leaks — the multi-mouth
  // openings the automatic detector can't express). Tap on ink → hint.
  const [hint, setHint] = useState('');
  const hintTimer = useRef<number | null>(null);
  const flashHint = useCallback((msg: string, ms = 2200) => {
    setHint(msg);
    if (hintTimer.current) clearTimeout(hintTimer.current);
    hintTimer.current = window.setTimeout(() => setHint(''), ms);
  }, []);
  useEffect(() => {
    for (const [id, fingerprint] of rotateReleaseAfterRender.current) {
      const im = images.find((candidate) => candidate.id === id);
      if (!im || im.sourceFingerprint === fingerprint) {
        rotateReleaseAfterRender.current.delete(id);
        if (rotatingImageId.current === id) rotatingImageId.current = null;
        rotateGuard.current = false;
        setRotating(false);
      }
    }
    for (const [id, fingerprint] of undoReleaseAfterRender.current) {
      const im = images.find((candidate) => candidate.id === id);
      if (!im || im.sourceFingerprint === fingerprint) {
        undoReleaseAfterRender.current.delete(id);
        undoSourceBusy.current.delete(id);
      }
    }
    for (const [id, fingerprint] of cutReleaseAfterRender.current) {
      const im = images.find((candidate) => candidate.id === id);
      if (!im || im.sourceFingerprint === fingerprint) {
        cutReleaseAfterRender.current.delete(id);
        if (cuttingImageId.current === id) cuttingImageId.current = null;
        cutBusy.current = false;
      }
    }
  }, [images]);
  const fillTapBusy = useRef(false);
  const eraseTapBusy = useRef(false);
  const reopen = useCallback(
    (p: Point) => {
      if (
        current &&
        (rotatingImageId.current === current.id || undoSourceBusy.current.has(current.id) || cutBusy.current)
      ) return;
      const x = Math.round(p.x);
      const y = Math.round(p.y);
      if (!masks || !source || !current) {
        patchEdits((e) => ({ ...e, reopens: [...e.reopens, p] }), true, 'reopen');
        return;
      }
      if (x < 0 || y < 0 || x >= source.w || y >= source.h) return;
      const i = y * source.w + x;
      if (masks.ink[i] === 1) {
        flashHint('That’s a line — tap inside an area instead.');
        return;
      }
      if (masks.fill[i] === 1) {
        patchEdits((e) => ({ ...e, reopens: [...e.reopens, p] }), true, 'reopen');
        return;
      }
      // Unfilled paper: tap-to-fill.
      if (fillTapBusy.current) return;
      const imageId = current.id;
      const sourceBlob = current.blob;
      const sourceFingerprint = current.sourceFingerprint;
      fillTapBusy.current = true;
      flashHint('Sealing…', 6000);
      fillTapAsync(source, current.edits, x, y)
        .then((strokes) => {
          const latest = imagesRef.current.find((im) => im.id === imageId);
          if (!latest || latest.blob !== sourceBlob || latest.sourceFingerprint !== sourceFingerprint) return;
          if (strokes && strokes.length) {
            patchEdits((e) => ({ ...e, seals: [...(e.seals ?? []), ...strokes] }), true, 'fill-tap');
            flashHint('Sealed & filled.');
          } else {
            flashHint('Couldn’t seal this area automatically — draw a Border stroke across its opening.', 3200);
          }
        })
        .catch(() => flashHint('Couldn’t seal this area automatically — draw a Border stroke across its opening.', 3200))
        .finally(() => {
          fillTapBusy.current = false;
        });
    },
    [patchEdits, masks, source, current, flashHint],
  );
  const addErase = useCallback((poly: Point[]) => patchEdits((e) => ({ ...e, erases: [...(e.erases ?? []), poly] }), true, 'erase'), [patchEdits]);
  // Cut tool: source-level exclusion — the fill recomputes as if the region's
  // marks were never drawn (auto "reprocess" on every cut).
  const addCutout = useCallback((poly: Point[]) => patchEdits((e) => ({ ...e, cutouts: [...(e.cutouts ?? []), poly] }), true, 'cutout'), [patchEdits]);
  // Graft tool: a detached part lifted and re-stamped elsewhere. One undo step.
  const addGraft = useCallback((g: Graft) => patchEdits((e) => ({ ...e, grafts: [...(e.grafts ?? []), g] }), true, 'graft'), [patchEdits]);
  // While a cut polygon is being placed, a quick Space tap must NOT accept
  // (losing the draft and jumping to the next image mid-cut).
  const cutDraftRef = useRef(false);
  const onCutDraftChange = useCallback((active: boolean) => {
    cutDraftRef.current = active;
  }, []);

  // Tap-to-erase (Erase tool click): delete the whole detached ink component
  // under the tap — one tap for a crossed-out label or a divider-line remnant
  // instead of lassoing it. Guarded in the worker (size cap, not-on-fill).
  const eraseAt = useCallback(
    async (p: Point, label = 'erase-tap'): Promise<boolean> => {
      if (
        !source ||
        !current ||
        eraseTapBusy.current ||
        rotatingImageId.current === current.id ||
        undoSourceBusy.current.has(current.id) ||
        cutBusy.current
      ) return false;
      const imageId = current.id;
      const sourceBlob = current.blob;
      const sourceFingerprint = current.sourceFingerprint;
      eraseTapBusy.current = true;
      try {
        const polys = await eraseTapAsync(source, current.edits, Math.round(p.x), Math.round(p.y));
        const latest = imagesRef.current.find((im) => im.id === imageId);
        if (!latest || latest.blob !== sourceBlob || latest.sourceFingerprint !== sourceFingerprint) return false;
        if (polys && polys.length) {
          patchEdits((e) => ({ ...e, erases: [...(e.erases ?? []), ...polys] }), true, label);
          flashHint('Erased safely — Undo if that was wanted.');
          return true;
        }
        flashHint('Kept: that mark may be part of the figure or a semantic detached part.', 3200);
      } catch {
        flashHint('Couldn’t inspect that mark safely.', 2600);
      } finally {
        eraseTapBusy.current = false;
      }
      return false;
    },
    [source, current, patchEdits, flashHint],
  );
  const eraseTap = useCallback((p: Point) => void eraseAt(p), [eraseAt]);
  const fix = useCallback(
    (p: Point) => {
      if (!masks || !source) {
        reopen(p);
        return;
      }
      const x = Math.round(p.x);
      const y = Math.round(p.y);
      if (x < 0 || y < 0 || x >= source.w || y >= source.h) return;
      if (masks.ink[y * source.w + x] === 1) void eraseAt(p, 'fix-erase');
      else reopen(p);
    },
    [masks, source, reopen, eraseAt],
  );
  const reviewStrays = useCallback(async () => {
    if (
      !source ||
      !current ||
      strayBusyRef.current ||
      rotatingImageId.current === current.id ||
      undoSourceBusy.current.has(current.id) ||
      cutBusy.current
    ) return;
    const imageId = current.id;
    const sourceBlob = current.blob;
    const sourceFingerprint = current.sourceFingerprint;
    const editsAtStart = current.edits;
    strayBusyRef.current = true;
    setStrayBusy(true);
    try {
      const analysis = await analyzeAsync(source, editsAtStart);
      const latest = imagesRef.current.find((im) => im.id === imageId);
      if (
        !latest ||
        latest.blob !== sourceBlob ||
        latest.sourceFingerprint !== sourceFingerprint ||
        latest.edits !== editsAtStart
      ) return;
      const suggestions = buildSuggestions(analysis, source.w, source.h, effectiveCrop(editsAtStart, source.w, source.h));
      if (!suggestions.strays.length) {
        setStrayQueue(null);
        flashHint('No guarded stray candidates found.');
      } else {
        setStrayQueue({ imageId, items: suggestions.strays, index: 0 });
        if (traceRef.current) trace('stray-queue-start', { imageId, candidates: suggestions.strays.length });
        flashHint(`${suggestions.strays.length} candidate${suggestions.strays.length > 1 ? 's' : ''} — decide each one; nothing is auto-deleted.`, 3500);
      }
    } catch {
      flashHint('Couldn’t build the stray review queue.', 3000);
    } finally {
      strayBusyRef.current = false;
      setStrayBusy(false);
    }
  }, [source, current, flashHint]);

  const advanceStray = useCallback((outcome: 'erase' | 'keep' | 'graft') => {
    setStrayQueue((queue) => {
      if (!queue) return null;
      const candidate = queue.items[queue.index];
      if (traceRef.current) trace('stray-candidate', { imageId: queue.imageId, candidateId: candidate?.id, outcome });
      const index = queue.index + 1;
      if (index >= queue.items.length) {
        flashHint('Stray review complete.');
        return null;
      }
      return { ...queue, index };
    });
  }, [flashHint]);

  const eraseQueuedStray = useCallback(async () => {
    const candidate = strayQueue?.items[strayQueue.index];
    if (!candidate || strayQueue?.imageId !== current?.id) return;
    if (await eraseAt({ x: candidate.x, y: candidate.y }, 'stray-queue-erase')) advanceStray('erase');
  }, [strayQueue, current, eraseAt, advanceStray]);

  const queueSuggestions = useMemo<Suggestions | null>(() => {
    const candidate = strayQueue?.items[strayQueue.index];
    if (!candidate || strayQueue?.imageId !== currentId) return null;
    return { gaps: [], pockets: [], strays: [{ ...candidate, id: 1 }], crossouts: [], bareCount: 0, total: 1 };
  }, [strayQueue, currentId]);

  useEffect(() => {
    if (strayQueue && strayQueue.imageId !== currentId) setStrayQueue(null);
  }, [currentId, strayQueue]);
  const setCrop = useCallback((r: CropRect | null) => patchEdits((e) => ({ ...e, cropRect: r }), true, 'crop'), [patchEdits]);

  // Fit left/right to the orange figure rather than every ink pixel. That
  // deliberately ignores scanner lines at the paper edge; top/bottom still
  // follow all visible processed pixels because that framing already worked.
  const fitCropToFigure = useCallback(() => {
    if (!source || !masks) return;
    const rect = fitArtworkCrop(
      masks.ink,
      masks.fill,
      source.w,
      source.h,
      FIGURE_CROP_SIDE_PAD,
      FIGURE_CROP_VERTICAL_PAD,
    );
    if (!rect) {
      flashHint('Couldn’t find visible artwork to fit.');
      return;
    }
    setCrop(rect);
    flashHint('Crop fitted to orange artwork: 60px sides, 30px top and bottom.');
  }, [source, masks, setCrop, flashHint]);

  // Reprocess: rerun the auto-pass from scratch on the current source — fresh
  // Otsu contrast, corrections dropped. REMOVALS are kept: cutouts AND erases
  // are exclusions of unwanted marks, not corrections relative to a given
  // fill — a recorded session showed the user redoing 19 identical erases
  // after a reprocess wiped them. Fill color is kept too. One undo restores.
  const reprocess = useCallback(() => {
    if (!source || !current) return;
    const { color, cutouts, erases } = current.edits;
    patchEdits(() => ({ ...defaultEdits(otsu(source.gray)), color, cutouts: cutouts ?? [], erases: erases ?? [] }), true, 'reprocess');
    flashHint('Reprocessed from scratch (cut-outs & erases kept) — Undo restores your edits.');
  }, [source, current, patchEdits, flashHint]);
  const selectPan = useCallback(() => setTool('pan'), []);


  // Bake the crop into the working image: crop the original scan pixels, shift
  // all edits into the new coordinate system, and keep editing the cropped copy.
  // Undoable (the pre-cut image + edits are pushed onto the undo stack).
  const cutToCrop = useCallback(async () => {
    if (
      !current ||
      !source ||
      rotatingImageId.current === current.id ||
      undoSourceBusy.current.has(current.id) ||
      cutBusy.current ||
      fillTapBusy.current ||
      eraseTapBusy.current ||
      strayBusyRef.current ||
      agentRunning ||
      exportGuard.current ||
      acceptingIds.current.has(current.id)
    ) return;
    const id = current.id;
    const editsBeforeCut = draftRef.current?.id === id ? draftRef.current.edits : current.edits;
    const originalEditsKey = stableJson(current.edits);
    const cuttingEditsKey = stableJson(editsBeforeCut);
    const rect = effectiveCrop(editsBeforeCut, source.w, source.h);
    if (!rect) return;
    flushDraft();
    cutBusy.current = true;
    cuttingImageId.current = id;
    let queued = false;
    try {
      const cropped = cropImageData(source.imageData, rect);
      const [blob, thumbnail] = await Promise.all([
        exportPNG(cropped),
        thumbnailPNG(cropped).catch(() => undefined),
      ]);
      const sourceFingerprint = await sha256(blob);
      const latest = imagesRef.current.find((im) => im.id === id);
      const latestEditsKey = latest ? stableJson(latest.edits) : '';
      if (
        !latest ||
        latest.blob !== current.blob ||
        latest.sourceFingerprint !== current.sourceFingerprint ||
        (latestEditsKey !== originalEditsKey && latestEditsKey !== cuttingEditsKey)
      ) throw new Error('The scan changed before the crop finished. Try Cut again.');
      const newSource: Source = { imageData: cropped, gray: toGray(cropped), w: cropped.width, h: cropped.height };
      const nextEdits: Edits = { ...offsetEditsForCrop(editsBeforeCut, rect.x, rect.y), cropRect: null, edgeCrop: { ...NO_EDGES } };

      const stack = undoStacks.current.get(id) ?? [];
      // The pre-cut blob is enough to restore on undo (re-decoded then); pinning
      // the decoded Source here kept ~5 bytes/px alive per cut, forever.
      stack.push({
        edits: editsBeforeCut,
        blob: latest.blob,
        thumbnail: latest.thumbnail,
        sourceFingerprint: latest.sourceFingerprint,
      });
      undoStacks.current.set(id, stack);

      // Drop the old-size masks promptly before the new Source is installed.
      // The source fingerprint in the cache key also prevents stale reuse.
      memDrop(id);
      idbDropMasks(id);
      rememberSource(id, newSource);
      dropThumbUrl(id);
      setLoadedSource((loaded) => (loaded?.id === id ? { id, value: newSource } : loaded));
      cutReleaseAfterRender.current.set(id, sourceFingerprint);
      setImages((prev) =>
        prev.map((im) => {
          if (im.id !== id) return im;
          const changed = { ...invalidateAccepted(im), blob, thumbnail, edits: nextEdits, sourceFingerprint };
          saveImageDebounced(changed);
          return changed;
        }),
      );
      queued = true;
      if (traceRef.current) {
        trace('cut', { imageId: id, rect, edits: nextEdits });
        bumpTrace();
      }
    } catch (err) {
      flashHint(`Couldn’t cut this scan: ${(err as Error).message}`, 4000);
    } finally {
      if (!queued) {
        cutReleaseAfterRender.current.delete(id);
        if (cuttingImageId.current === id) cuttingImageId.current = null;
        cutBusy.current = false;
      }
    }
  }, [current, source, flushDraft, bumpTrace, rememberSource, dropThumbUrl, invalidateAccepted, saveImageDebounced, flashHint, agentRunning]);

  const replaceEditsForId = useCallback((id: string, edits: Edits) => {
    if (rotatingImageId.current === id || cuttingImageId.current === id || undoSourceBusy.current.has(id)) return;
    setImages((prev) =>
      prev.map((im) => {
        if (im.id !== id) return im;
        const next = { ...invalidateAccepted(im), edits };
        saveImageDebounced(next);
        return next;
      }),
    );
  }, [invalidateAccepted, saveImageDebounced]);

  // Agentic auto-fix: a vision model drives the tools until it's satisfied.
  const runAuto = useCallback(async () => {
    if (
      !current ||
      !source ||
      !orKey.trim() ||
      agentRunning ||
      maskBusy ||
      !masks ||
      rotatingImageId.current === current.id ||
      undoSourceBusy.current.has(current.id) ||
      cutBusy.current
    ) return;
    const id = current.id;
    const stack = undoStacks.current.get(id) ?? [];
    stack.push({ edits: current.edits }); // one undo reverts the whole run
    undoStacks.current.set(id, stack);
    setAgentRunning(true);
    setShowAgent(true);
    setAgentLog(['Starting…']);
    const ac = new AbortController();
    agentAbort.current = ac;
    try {
      await runAgent({
        apiKey: orKey.trim(),
        model: orModel.trim() || 'openai/gpt-4o',
        source,
        initialEdits: current.edits,
        commit: (edits) => replaceEditsForId(id, edits),
        log: (line) => setAgentLog((l) => [...l.slice(-60), line]),
        signal: ac.signal,
      });
    } catch (e) {
      setAgentLog((l) => [...l, `Error: ${(e as Error).message}`]);
    } finally {
      setAgentRunning(false);
      agentAbort.current = null;
    }
  }, [current, source, orKey, orModel, agentRunning, maskBusy, masks, replaceEditsForId]);

  const stopAuto = useCallback(() => agentAbort.current?.abort(), []);

  const undo = useCallback(() => {
    if (
      !currentId ||
      rotatingImageId.current === currentId ||
      undoSourceBusy.current.has(currentId) ||
      cutBusy.current ||
      fillTapBusy.current ||
      eraseTapBusy.current ||
      strayBusyRef.current ||
      agentRunning ||
      exportGuard.current ||
      acceptingIds.current.has(currentId)
    ) return;
    const id = currentId;
    const recAtStart = imagesRef.current.find((im) => im.id === id);
    if (!recAtStart) return;
    const stack = undoStacks.current.get(id);
    if (!stack || !stack.length) return;
    const prev = stack.pop()!;
    const apply = (restoredSourceFingerprint = prev.sourceFingerprint, restoredThumbnail = prev.thumbnail) =>
      setImages((ims) =>
        ims.map((im) => {
          if (im.id !== id) return im;
          const next = {
            ...invalidateAccepted(im),
            edits: prev.edits,
            ...(prev.blob
              ? { blob: prev.blob, thumbnail: restoredThumbnail, sourceFingerprint: restoredSourceFingerprint }
              : {}),
          };
          saveImageDebounced(next);
          if (traceRef.current) {
            trace('undo', { imageId: im.id, restoredCut: !!prev.blob, edits: prev.edits });
            bumpTrace();
          }
          return next;
        }),
      );
    if (prev.blob) {
      // Undo a source-changing Cut or rotation: edits and source must land
      // together because their coordinates refer to the restored blob.
      // Drop the current entries promptly; the restored source fingerprint in
      // the cache key also prevents a square scan reusing rotated masks.
      undoSourceBusy.current.add(id);
      memDrop(id);
      idbDropMasks(id);
      dropThumbUrl(id);
      void (async () => {
        try {
          const [src, restoredSourceFingerprint] = await Promise.all([
            prev.source ? Promise.resolve(prev.source) : decode(prev.blob!),
            prev.sourceFingerprint ? Promise.resolve(prev.sourceFingerprint) : sha256(prev.blob!),
          ]);
          const restoredThumbnail = prev.thumbnail ?? (await thumbnailPNG(src.imageData).catch(() => undefined));
          const latest = imagesRef.current.find((im) => im.id === id);
          if (
            !latest ||
            latest.blob !== recAtStart.blob ||
            latest.sourceFingerprint !== recAtStart.sourceFingerprint
          ) throw new Error('The scan changed before Undo finished.');
          rememberSource(id, src);
          setLoadedSource((loaded) => (loaded?.id === id ? { id, value: src } : loaded));
          undoReleaseAfterRender.current.set(id, restoredSourceFingerprint);
          apply(restoredSourceFingerprint, restoredThumbnail);
        } catch {
          // The undo entry was popped optimistically; put it back so a safe
          // retry is still available after any unexpected decode/state error.
          stack.push(prev);
          undoReleaseAfterRender.current.delete(id);
          undoSourceBusy.current.delete(id);
          flashHint('Couldn’t restore that source safely — try Undo again.', 3500);
        }
      })();
    } else {
      apply();
    }
  }, [currentId, bumpTrace, rememberSource, dropThumbUrl, invalidateAccepted, saveImageDebounced, flashHint, agentRunning]);

  const setStatus = useCallback(
    async (id: string, status: Status) => {
      const rec = imagesRef.current.find((im) => im.id === id);
      if (!rec) return false;
      const stateAtStart = outputStateRef.current;
      let acceptedFingerprint = status === 'accepted' ? (await outputFingerprints(rec, stateAtStart)).imageFingerprint : undefined;
      let latest = imagesRef.current.find((im) => im.id === id);

      // OCR may finish a filename while the fingerprint is hashing. A rename
      // does not alter the reviewed pixels, so accept the latest name after one
      // stable re-fingerprint instead of blaming the user for a background job.
      if (
        status === 'accepted' &&
        latest &&
        latest.edits === rec.edits &&
        latest.blob === rec.blob &&
        latest.name !== rec.name &&
        outputStateRef.current === stateAtStart
      ) {
        const renamed = latest;
        acceptedFingerprint = (await outputFingerprints(renamed, stateAtStart)).imageFingerprint;
        latest = imagesRef.current.find((im) => im.id === id);
        if (
          !latest ||
          latest.edits !== renamed.edits ||
          latest.blob !== renamed.blob ||
          latest.name !== renamed.name ||
          outputStateRef.current !== stateAtStart
        ) {
          flashHint('The image changed while accepting — review and accept again.', 3200);
          return false;
        }
      }
      if (
        !latest ||
        latest.edits !== rec.edits ||
        latest.blob !== rec.blob ||
        (latest.name !== rec.name && status !== 'accepted') ||
        outputStateRef.current !== stateAtStart
      ) {
        flashHint('The image changed while accepting — review and accept again.', 3200);
        return false;
      }
      if (status === 'accepted' && acceptedFingerprint) acceptReleaseAfterRender.current.set(id, acceptedFingerprint);
      setImages((prev) =>
        prev.map((im) => {
          if (im.id !== id) return im;
          const next: StoredImage = {
            ...im,
            status,
            autoAccepted: status === 'accepted' ? false : im.autoAccepted,
            acceptedFingerprint,
            changedSinceAccept: false,
          };
          saveImageDebounced(next);
          if (traceRef.current) {
            trace('status', { imageId: id, status, name: im.name });
            bumpTrace();
          }
          return next;
        }),
      );
      return true;
    },
    [bumpTrace, saveImageDebounced, flashHint],
  );

  const gotoIndex = useCallback(
    (idx: number) => {
      if (idx >= 0 && idx < images.length) setCurrentId(images[idx].id);
    },
    [images],
  );

  const gotoNextPending = useCallback(() => {
    const currentImages = imagesRef.current;
    const currentIndex = currentImages.findIndex((im) => im.id === currentId);
    const nextIndex = nextPendingIndex(
      currentImages.map((im) => im.status),
      currentIndex,
    );
    if (nextIndex < 0) return;
    setCurrentId(currentImages[nextIndex].id);
    setSheet('none');
  }, [currentId]);

  const accept = useCallback(async () => {
    if (
      !current ||
      rotatingImageId.current === current.id ||
      cuttingImageId.current === current.id ||
      undoSourceBusy.current.has(current.id)
    ) return;
    const id = current.id;
    if (acceptingIds.current.has(id)) return;
    acceptingIds.current.add(id);
    let queued = false;
    try {
      queued = await setStatus(id, 'accepted');
      if (!queued) return;
      const currentImages = imagesRef.current;
      const idx = currentImages.findIndex((im) => im.id === id);
      const nextPending = currentImages.find((im, i) => i > idx && im.status === 'pending');
      if (nextPending) setCurrentId(nextPending.id);
      else if (currentImages[idx + 1]) setCurrentId(currentImages[idx + 1].id);
    } finally {
      if (!queued) acceptingIds.current.delete(id);
    }
  }, [current, setStatus]);

  const renameImage = useCallback(
    (id: string, rawName: string, via: 'manual' | 'ocr-auto' | 'ocr-region') => {
      const name = shortName(rawName);
      setImages((prev) =>
        prev.map((im) => {
          if (im.id !== id || im.name === name) return im;
          // Auto-naming is opportunistic import work. Once manual acceptance
          // starts, a late OCR result must not rename the finished scan and
          // manufacture a Changed badge without any artist action.
          if (via === 'ocr-auto' && (im.status === 'accepted' || acceptingIds.current.has(id))) return im;
          const next = { ...invalidateAccepted(im), name };
          saveImageDebounced(next);
          if (traceRef.current) trace('rename', { imageId: id, from: im.name, to: name, via });
          return next;
        }),
      );
    },
    [invalidateAccepted, saveImageDebounced],
  );

  // OCR each newly-imported scan (in Tesseract's own worker) and rename it to
  // the text found, in reading order. Runs in the background after import so it
  // never blocks; failures are silently ignored (name just stays as-is).
  const runOcr = useCallback(async (recs: StoredImage[]) => {
    let done = 0;
    for (const rec of recs) {
      setOcrMsg(`Reading text… ${done}/${recs.length}`);
      try {
        const { text, via } = await ocrSmart(rec.blob, orKey.trim(), true, 'name');
        if (traceRef.current) trace('ocr-auto', { imageId: rec.id, via, result: text || null });
        if (text) {
          renameImage(rec.id, text, 'ocr-auto');
        }
      } catch {
        /* OCR failed for this one — keep the existing name */
      }
      done += 1;
    }
    setOcrMsg('');
  }, [orKey, renameImage]);

  // Manual OCR tool: user drags a box (image px) around text; OCR just that
  // region of the raw scan (upscaled for legibility) and use it as the filename.
  const ocrRegion = useCallback(
    async (r: CropRect) => {
      if (!source || !current) return;
      const id = current.id;
      setOcrMsg('Reading text…');
      try {
        const cropped = cropImageData(source.imageData, r);
        const tmp = document.createElement('canvas');
        tmp.width = cropped.width;
        tmp.height = cropped.height;
        tmp.getContext('2d')!.putImageData(cropped, 0, 0);
        const up = document.createElement('canvas');
        up.width = cropped.width * 2;
        up.height = cropped.height * 2;
        up.getContext('2d')!.drawImage(tmp, 0, 0, up.width, up.height);
        const { text, via } = await ocrSmart(up, orKey.trim(), false, 'region');
        if (traceRef.current) {
          trace('ocr-box', { imageId: id, rect: r, via, result: text || null });
          bumpTrace();
        }
        if (text) {
          renameImage(id, text, 'ocr-region');
          setOcrMsg(`Named: ${shortName(text)}`);
        } else {
          setOcrMsg('No text found in selection');
        }
      } catch {
        setOcrMsg('OCR failed');
      }
      setTimeout(() => setOcrMsg(''), 2500);
    },
    [source, current, orKey, bumpTrace, renameImage],
  );

  const importFiles = useCallback(
    async (files: FileList | null) => {
      if (!files || !files.length) return;
      setBusy('Importing…');
      const base = images.reduce((m, im) => Math.max(m, im.order), 0) + 1;
      // One session per import action: every record it creates (including both
      // halves of a 2-per-page split) shares this id and timestamp.
      const sessionId = crypto.randomUUID();
      const importedAt = Date.now();
      const added: StoredImage[] = [];
      let i = 0;
      for (const file of Array.from(files)) {
        if (!file.type.startsWith('image/')) continue;
        if (traceRef.current) traceBlob('upload', file.name, file, { size: file.size });
        const stem = file.name.replace(/\.[^.]+$/, '');
        const parts: { blob: Blob; name: string }[] =
          splitMode === 'two'
            ? (await splitTwoPerPage(file)).map((blob, k) => ({ blob, name: `${stem}-${k === 0 ? 'top' : 'bottom'}.png` }))
            : splitMode === 'four'
              ? (await splitFourPerPage(file)).map((blob, k) => ({ blob, name: `${stem}-${QUAD_SUFFIX[k]}.png` }))
              : [{ blob: file, name: file.name }];
        for (const part of parts) {
          const id = crypto.randomUUID();
          let blob = part.blob;
          let src = await decode(part.blob);
          let th = otsu(src.gray);
          // Auto-CUT the divider band above the top rule line: bake the crop
          // into the working image rather than leaving a dimmed overlay the
          // user then has to Cut by hand. (A recorded session showed the
          // manual cut landing on the exact same rect the detector found.)
          const rule = autoTrimTop ? detectTopRuleCrop(src.gray, src.w, src.h, th) : null;
          if (rule) {
            const img = cropImageData(src.imageData, rule);
            blob = await exportPNG(img);
            src = { imageData: img, gray: toGray(img), w: img.width, h: img.height };
            th = otsu(src.gray);
          }
          rememberSource(id, src);
          const edits = defaultEdits(th);
          const [sourceFingerprint, thumbnail] = await Promise.all([
            sha256(blob),
            thumbnailPNG(src.imageData).catch(() => undefined),
          ]);
          const rec: StoredImage = {
            id,
            name: part.name,
            blob,
            thumbnail,
            edits: { ...edits, color: localStorage.getItem('artboy:last_color') || edits.color },
            status: 'pending',
            order: base + i++,
            importedAt,
            sessionId,
            sourceFingerprint,
          };
          await saveImage(rec);
          added.push(rec);
          if (traceRef.current) {
            if (splitMode !== 'none') trace('split', { imageId: id, name: part.name, parent: file.name, size: part.blob.size });
            trace('import-image', { imageId: id, name: part.name, w: src.w, h: src.h, otsu: th, split: splitMode, autoCut: rule });
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      }
      setImages((prev) => [...prev, ...added]);
      if (!currentId && added.length) setCurrentId(added[0].id);
      setBusy('');
      if (traceRef.current) bumpTrace();
      if (added.length) {
        const postProcess = async () => {
          await triageQueue.current;
          // OCR first: it avoids competing with full-resolution mask workers
          // and ensures auto-accept never wins a race that suppresses naming.
          if (ocrNames) {
            await runOcr(added);
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
          }
          const latest = added.map((rec) => imagesRef.current.find((im) => im.id === rec.id) ?? rec);
          await runTriage(latest);
        };
        const queued = postImportQueue.current.then(postProcess, postProcess);
        postImportQueue.current = queued.catch(() => {});
      }
    },
    [images, currentId, splitMode, autoTrimTop, ocrNames, runOcr, runTriage, bumpTrace, rememberSource],
  );

  // Drop-anywhere import: image files dragged onto any part of the window go
  // through importFiles, same as the Import button. Window-level listeners so
  // no element needs to opt in; dragDepth pairs enter/leave across children.
  useEffect(() => {
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files');
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current++;
      setDragOver(true);
    };
    // Without preventDefault here the browser navigates to the file on drop.
    const over = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
    };
    const leave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      if (--dragDepth.current <= 0) {
        dragDepth.current = 0;
        setDragOver(false);
      }
    };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current = 0;
      setDragOver(false);
      void importFiles(e.dataTransfer!.files);
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
    };
  }, [importFiles]);

  // Per-image teardown shared by single and bulk deletes (no state changes).
  const purgeOne = useCallback((id: string) => {
    savePending.current.delete(id); // a queued debounced save must not resurrect it
    memDrop(id);
    idbDropMasks(id);
    void removeImage(id);
    dropThumbUrl(id);
    sources.current.delete(id);
    undoStacks.current.delete(id);
  }, [dropThumbUrl]);

  // Bulk delete with ONE confirm — "delete exported", a filmstrip group (day /
  // import session), or a single image. Trace 6 showed 26 one-at-a-time
  // deletes (~2.5s each) clearing finished work.
  const deleteMany = useCallback(
    (ids: string[], what: string) => {
      if (!ids.length) return;
      if (rotatingImageId.current && ids.includes(rotatingImageId.current)) return;
      if (cuttingImageId.current && ids.includes(cuttingImageId.current)) return;
      if (ids.some((id) => undoSourceBusy.current.has(id))) return;
      if (!window.confirm(`Delete ${what}? This can't be undone.`)) return;
      const del = new Set(ids);
      if (traceRef.current) {
        for (const im of images) if (del.has(im.id)) trace('delete', { imageId: im.id, name: im.name });
        bumpTrace();
      }
      for (const id of del) purgeOne(id);
      const idx = currentId ? images.findIndex((im) => im.id === currentId) : 0;
      const next = images.filter((im) => !del.has(im.id));
      setImages(next);
      if (currentId && del.has(currentId)) setCurrentId(next[Math.min(idx, next.length - 1)]?.id ?? null);
    },
    [images, currentId, bumpTrace, purgeOne],
  );

  const deleteImage = useCallback(
    (id: string) => {
      const rec = images.find((im) => im.id === id);
      if (rec) deleteMany([id], `"${rec.name}"`);
    },
    [images, deleteMany],
  );

  const deleteExported = useCallback(async () => {
    if (!exportReceipt || exporting) return;
    const stateAtStart = outputStateRef.current;
    const imagesAtStart = imagesRef.current;
    const safeIds: string[] = [];
    for (const receiptMember of exportReceipt.members) {
      const im = imagesAtStart.find((x) => x.id === receiptMember.imageId);
      if (!im) continue;
      const fp = await outputFingerprints(im, stateAtStart);
      const currentMember: ExportMember = { imageId: im.id, filename: receiptMember.filename, ...fp };
      if (receiptMemberMatches(receiptMember, currentMember)) safeIds.push(im.id);
    }
    const changedDuringCheck =
      outputStateRef.current !== stateAtStart ||
      safeIds.some((id) => imagesRef.current.find((im) => im.id === id) !== imagesAtStart.find((im) => im.id === id));
    if (changedDuringCheck) {
      flashHint('Something changed during the safety check — press Delete exported again.', 4000);
      return;
    }
    if (!safeIds.length) {
      flashHint('Nothing can be deleted: every receipt member has changed or is already gone.', 4000);
      return;
    }
    deleteMany(
      safeIds,
      `${safeIds.length} unchanged image${safeIds.length > 1 ? 's' : ''} from successful export receipt ${exportReceipt.id.slice(0, 8)}`,
    );
  }, [exportReceipt, exporting, flashHint, deleteMany]);

  // --- Shared asset layers ---

  const assetUrl = useCallback((a: Asset) => {
    let url = assetUrls.current.get(a.id);
    if (!url) {
      url = URL.createObjectURL(a.blob);
      assetUrls.current.set(a.id, url);
    }
    return url;
  }, []);

  // Each new asset goes to the BACK of the stack (behind the artwork and
  // behind every earlier asset) — backgrounds are the common case.
  const addAssets = useCallback(
    async (files: FileList | null) => {
      if (!files || !files.length) return;
      const added: Asset[] = [];
      let backmost = Math.min(artOrder, ...assets.map((a) => a.order));
      for (const file of Array.from(files)) {
        if (!file.type.startsWith('image/')) continue;
        let bmp: ImageBitmap;
        try {
          bmp = await createImageBitmap(file);
        } catch {
          continue;
        }
        const rec: Asset = {
          id: crypto.randomUUID(),
          name: file.name,
          blob: file,
          order: --backmost,
          cx: 0.5,
          cy: 0.5,
          scale: 1,
          rotation: 0,
          visible: true,
          sourceFingerprint: await sha256(file),
        };
        assetImgs.current.set(rec.id, { img: bmp, w: bmp.width, h: bmp.height });
        await saveAsset(rec);
        added.push(rec);
      }
      if (added.length) {
        invalidateAllAccepted();
        setAssets((prev) => [...prev, ...added]);
        setSelectedLayerId(added[added.length - 1].id);
      }
    },
    [assets, artOrder, invalidateAllAccepted],
  );

  const updateAsset = useCallback((id: string, patch: Partial<Asset>) => {
    invalidateAllAccepted();
    setAssets((prev) =>
      prev.map((a) => {
        if (a.id !== id) return a;
        const next = { ...a, ...patch };
        void saveAsset(next);
        return next;
      }),
    );
  }, [invalidateAllAccepted]);

  // Commit a layer drag (from the Editor): the artwork's placement is global
  // state; an asset's is on its record.
  const moveLayerPlacement = useCallback(
    (id: string, cx: number, cy: number) => {
      if (id === ART_ID) {
        invalidateAllAccepted();
        setArtPlace((p) => ({ ...p, cx, cy }));
      }
      else updateAsset(id, { cx, cy });
    },
    [updateAsset, invalidateAllAccepted],
  );

  // Commit a corner-handle resize: the center moves too (the opposite corner
  // stays put), so all three placement fields land together.
  const resizeLayerPlacement = useCallback(
    (id: string, cx: number, cy: number, scale: number) => {
      if (id === ART_ID) {
        invalidateAllAccepted();
        setArtPlace((p) => ({ ...p, cx, cy, scale }));
      }
      else updateAsset(id, { cx, cy, scale });
    },
    [updateAsset, invalidateAllAccepted],
  );

  // Shared assets may still carry a non-destructive angle for compatibility.
  // Artwork orientation is per scan now and must never mutate global state.
  const rotateLayerPlacement = useCallback(
    (id: string, rotation: number) => {
      if (id === ART_ID) return;
      const next = normalizeRotation(rotation);
      updateAsset(id, { rotation: next });
    },
    [updateAsset],
  );

  const clearLegacySharedRotation = useCallback(() => {
    invalidateAllAccepted();
    setArtPlace((place) => ({ ...place, rotation: 0 }));
    flashHint('Old shared angle cleared. Use Rotate scan 90° for each image that needs it.', 4200);
  }, [invalidateAllAccepted, flashHint]);

  const deleteAsset = useCallback(
    (id: string) => {
      const rec = assets.find((a) => a.id === id);
      if (!rec) return;
      if (!window.confirm(`Remove "${rec.name}" from every image?`)) return;
      invalidateAllAccepted();
      void removeAsset(id);
      const url = assetUrls.current.get(id);
      if (url) URL.revokeObjectURL(url);
      assetUrls.current.delete(id);
      assetImgs.current.delete(id);
      setAssets((prev) => prev.filter((a) => a.id !== id));
      setSelectedLayerId((s) => (s === id ? ART_ID : s));
    },
    [assets, invalidateAllAccepted],
  );

  // The full stack as list rows, FRONT first (like a layers panel), with the
  // artwork as one row among the assets.
  type LayerRow = { kind: 'artwork'; order: number } | { kind: 'asset'; asset: Asset };
  const rowOrder = (r: LayerRow) => (r.kind === 'artwork' ? r.order : r.asset.order);
  const layerRows = useMemo<LayerRow[]>(() => {
    const rows: LayerRow[] = [{ kind: 'artwork', order: artOrder }, ...assets.map((asset) => ({ kind: 'asset' as const, asset }))];
    return rows.sort((a, b) => rowOrder(b) - rowOrder(a));
  }, [assets, artOrder]);

  // Restack by swapping order values with the list neighbor (dir -1 = toward
  // the front, +1 = toward the back). Orders stay distinct because they start
  // distinct and swaps preserve the set.
  const moveLayer = useCallback(
    (idx: number, dir: -1 | 1) => {
      const a = layerRows[idx];
      const b = layerRows[idx + dir];
      if (!a || !b) return;
      const oa = rowOrder(a);
      const ob = rowOrder(b);
      const setOrd = (r: LayerRow, o: number) => {
        if (r.kind === 'artwork') {
          invalidateAllAccepted();
          setArtOrder(o);
        } else updateAsset(r.asset.id, { order: o });
      };
      setOrd(a, ob);
      setOrd(b, oa);
    },
    [layerRows, updateAsset, invalidateAllAccepted],
  );

  // The selected layer's placement (for the Size slider): an asset record, or
  // the artwork's global placement.
  const selectedPlace: (Placement & { id: string }) | null =
    selectedLayerId === ART_ID
      ? { id: ART_ID, ...artPlace }
      : (assets.find((a) => a.id === selectedLayerId) ?? null);

  // Visible, decoded layers split around the artwork (each back → front).
  const assetLayers = useMemo<{ below: PlacedAsset[]; above: PlacedAsset[] }>(() => {
    void assetsReady; // rebuild as bitmaps finish decoding
    const place = (a: Asset): PlacedAsset | null => {
      const d = assetImgs.current.get(a.id);
      return d ? { id: a.id, cx: a.cx, cy: a.cy, scale: a.scale, rotation: a.rotation ?? 0, img: d.img, w: d.w, h: d.h } : null;
    };
    const vis = assets.filter((a) => a.visible).sort((a, b) => a.order - b.order); // back → front
    const below = vis.filter((a) => a.order < artOrder).map(place).filter((x): x is PlacedAsset => !!x);
    const above = vis.filter((a) => a.order > artOrder).map(place).filter((x): x is PlacedAsset => !!x);
    return { below, above };
  }, [assets, artOrder, assetsReady]);

  // The current image's composition for the Editor: the backmost layer sets
  // the canvas (a background at its native size), everything else is placed
  // onto it.
  const composition = useMemo(() => {
    if (!source) return null;
    const r = editorCrop ?? { x: 0, y: 0, w: source.w, h: source.h };
    return compose(assetLayers.below, assetLayers.above, artPlace, r.w, r.h);
  }, [assetLayers, source, editorCrop, artPlace]);

  // Render a stored image (masks -> crop -> shared layers) to a finished PNG.
  // Finals keep the requested 60px horizontal / 30px vertical framing (with
  // no hanging empty borders) and are tagged 300dpi.
  const renderRecordToBlob = useCallback(async (
    im: StoredImage,
    known?: OutputFingerprints,
    cacheDecodedSource = true,
  ): Promise<Blob> => {
    const fingerprints = known ?? (await outputFingerprints(im, outputState));
    const cached = await getCachedRender(fingerprints.renderFingerprint);
    if (cached) {
      if (traceRef.current) trace('render-cache-hit', { imageId: im.id, fingerprint: fingerprints.renderFingerprint });
      return cached;
    }
    const live = imagesRef.current.find((candidate) => candidate.id === im.id);
    const sourceMutationActive =
      rotatingImageId.current === im.id ||
      cuttingImageId.current === im.id ||
      undoSourceBusy.current.has(im.id);
    // The decoded-source LRU is keyed by image id for memory efficiency. Use
    // it only when the live record still identifies the exact captured blob;
    // otherwise a preview/export of an older snapshot must decode that blob.
    let src =
      !sourceMutationActive && live?.blob === im.blob && live.sourceFingerprint === im.sourceFingerprint
        ? sources.current.get(im.id)
        : undefined;
    if (!src) {
      src = await decode(im.blob);
      const latest = imagesRef.current.find((candidate) => candidate.id === im.id);
      const safeToCache =
        rotatingImageId.current !== im.id &&
        cuttingImageId.current !== im.id &&
        !undoSourceBusy.current.has(im.id) &&
        latest?.blob === im.blob &&
        latest.sourceFingerprint === im.sourceFingerprint;
      if (safeToCache && cacheDecodedSource) rememberSource(im.id, src);
    }
    const m = await computeMasksAsync(src, im.edits);
    let img = renderToImageData(m, src.w, src.h, im.edits.color);
    const rect = effectiveCrop(im.edits, src.w, src.h);
    if (rect) img = cropImageData(img, rect);
    const comp = compose(assetLayers.below, assetLayers.above, artPlace, img.width, img.height);
    // The canvas is infinite: export the union bbox of every layer, so
    // nothing is cut off — a background keeps its native resolution and the
    // canvas grows around anything dragged beyond it.
    const b = unionBounds(comp);
    const canvas = document.createElement('canvas');
    const artC = document.createElement('canvas');
    canvas.width = b.w;
    canvas.height = b.h;
    artC.width = img.width;
    artC.height = img.height;
    try {
      const ctx = canvas.getContext('2d')!;
      ctx.imageSmoothingQuality = 'high';
      ctx.translate(-b.x, -b.y);
      const full = { x: 0, y: 0, w: comp.FW, h: comp.FH };
      drawAssetLayers(ctx, comp.below, full);
      artC.getContext('2d')!.putImageData(img, 0, 0);
      drawPlacedImage(ctx, artC, comp.artRect, comp.artRotation);
      drawAssetLayers(ctx, comp.above, full);
      const blob = await withDpi(await exportPNG(trimToContent(ctx.getImageData(0, 0, b.w, b.h), EXPORT_PAD)), EXPORT_DPI);
      await putCachedRender(fingerprints.renderFingerprint, blob);
      return blob;
    } finally {
      // These canvases can each hold tens of megabytes. A batch should release
      // their native backing stores item-by-item instead of relying on a later
      // garbage-collection pass.
      artC.width = 0;
      artC.height = 0;
      canvas.width = 0;
      canvas.height = 0;
    }
  }, [assetLayers, artPlace, rememberSource, outputState]);

  // Rotate only the current working scan. Pixels and every coordinate-bearing
  // edit are baked together, so orientation survives navigation/reload and no
  // other accepted image is invalidated. One click is one undo step.
  const rotateCurrent = useCallback(async () => {
    if (
      !current ||
      !source ||
      rotateGuard.current ||
      cutBusy.current ||
      fillTapBusy.current ||
      eraseTapBusy.current ||
      agentRunning ||
      strayBusyRef.current ||
      exportGuard.current ||
      acceptingIds.current.has(current.id) ||
      undoSourceBusy.current.has(current.id)
    ) return;
    const id = current.id;
    const editsBeforeRotate = draftRef.current?.id === id ? draftRef.current.edits : current.edits;
    const originalEditsKey = stableJson(current.edits);
    const rotatingEditsKey = stableJson(editsBeforeRotate);
    flushDraft();
    rotateGuard.current = true;
    rotatingImageId.current = id;
    setRotating(true);
    let queued = false;
    try {
      const imageData = rotateImageDataCW(source.imageData);
      const [blob, thumbnail] = await Promise.all([
        exportPNG(imageData),
        thumbnailPNG(imageData).catch(() => undefined),
      ]);
      const sourceFingerprint = await sha256(blob);
      const latest = imagesRef.current.find((im) => im.id === id);
      const latestEditsKey = latest ? stableJson(latest.edits) : '';
      if (
        !latest ||
        latest.blob !== current.blob ||
        (latestEditsKey !== originalEditsKey && latestEditsKey !== rotatingEditsKey)
      ) throw new Error('The scan changed before rotation finished. Try Rotate again.');
      const rotatedSource: Source = {
        imageData,
        gray: toGray(imageData),
        w: imageData.width,
        h: imageData.height,
      };
      const edits = rotateEditsCW(editsBeforeRotate, source.h);
      const stack = undoStacks.current.get(id) ?? [];
      stack.push({
        edits: editsBeforeRotate,
        blob: latest.blob,
        thumbnail: latest.thumbnail,
        sourceFingerprint: latest.sourceFingerprint,
      });
      undoStacks.current.set(id, stack);
      memDrop(id);
      idbDropMasks(id);
      rememberSource(id, rotatedSource);
      dropThumbUrl(id);
      // Navigation stays usable while encoding. Do not let a late rotation of
      // scan A replace scan B's already-decoded source in the editor.
      setLoadedSource((loaded) => (loaded?.id === id ? { id, value: rotatedSource } : loaded));
      rotateReleaseAfterRender.current.set(id, sourceFingerprint);
      setImages((prev) =>
        prev.map((im) => {
          if (im.id !== id) return im;
          const next = { ...invalidateAccepted(im), blob, thumbnail, edits, sourceFingerprint };
          saveImageDebounced(next);
          return next;
        }),
      );
      queued = true;
      setStrayQueue(null);
      if (traceRef.current) {
        trace('rotate', { imageId: id, direction: 'cw', degrees: 90, w: imageData.width, h: imageData.height, edits });
        bumpTrace();
      }
      flashHint('Rotated this scan 90° clockwise — it will stay rotated. Undo restores it.', 3200);
    } catch (err) {
      flashHint(`Couldn’t rotate this scan: ${(err as Error).message}`, 4000);
    } finally {
      if (!queued) {
        rotateReleaseAfterRender.current.delete(id);
        if (rotatingImageId.current === id) rotatingImageId.current = null;
        rotateGuard.current = false;
        setRotating(false);
      }
    }
  }, [current, source, flushDraft, rememberSource, dropThumbUrl, invalidateAccepted, saveImageDebounced, bumpTrace, flashHint, agentRunning]);

  const exportCurrent = useCallback(async () => {
    if (
      !current ||
      exportGuard.current ||
      rotatingImageId.current === current.id ||
      cuttingImageId.current === current.id ||
      undoSourceBusy.current.has(current.id)
    ) return;
    exportGuard.current = true;
    setExporting(true);
    if (traceRef.current) trace('export-start', { kind: 'single', imageId: current.id });
    try {
      const blob = await renderRecordToBlob(current);
      if (traceRef.current) {
        trace('export-item', { imageId: current.id, name: pngName(current.name), size: blob.size });
        bumpTrace();
      }
      const handoff = await saveOrShare(blob, pngName(current.name));
      if (handoff === 'cancelled') {
        if (traceRef.current) trace('export-cancel', { kind: 'single', imageId: current.id, stage: 'handoff' });
        flashHint('Export cancelled.');
        return;
      }
      if (traceRef.current) trace('export-complete', { kind: 'single', imageId: current.id, size: blob.size });
      flashHint(`Saved ${pngName(current.name)}`, 2500);
    } catch (err) {
      if (traceRef.current) trace('export-error', { kind: 'single', imageId: current.id, error: (err as Error).message });
      flashHint(`Export failed: ${(err as Error).message}`, 4000);
    } finally {
      exportGuard.current = false;
      setExporting(false);
    }
  }, [current, renderRecordToBlob, bumpTrace, flashHint]);

  const exportAccepted = useCallback(async (resume?: ExportJob | null) => {
    if (exportGuard.current || rotatingImageId.current || cuttingImageId.current || undoSourceBusy.current.size) return;
    const accepted = images.filter((im) => im.status === 'accepted');
    if (!accepted.length) return;
    exportGuard.current = true;
    exportCancel.current = false;
    setExporting(true);
    setBusy(`Zipping ${accepted.length}…`);
    let job: ExportJob | null = null;
    try {
      const used = new Set<string>();
      const currentMembers: ExportMember[] = [];
      for (const im of accepted) {
        let fname = pngName(im.name);
        for (let n = 2; used.has(fname.toLowerCase()); n++) fname = `${shortName(im.name)} (${n}).png`;
        used.add(fname.toLowerCase());
        currentMembers.push(await memberFor(im, fname));
      }
      const identicalCompleted =
        !resume &&
        !!exportReceipt &&
        exportReceipt.members.length === currentMembers.length &&
        exportReceipt.members.every((member) => {
          const currentMember = currentMembers.find((x) => x.imageId === member.imageId);
          return !!currentMember && receiptMemberMatches(member, currentMember);
        });
      if (identicalCompleted) {
        flashHint('This exact accepted batch already has a completed export.', 3500);
        return;
      }
      const canResume =
        !!resume &&
        resume.members.length === currentMembers.length &&
        resume.members.every((member) => {
          const currentMember = currentMembers.find((x) => x.imageId === member.imageId);
          return !!currentMember && receiptMemberMatches(member, currentMember);
        });
      job = canResume
        ? { ...resume!, status: 'rendering', updatedAt: Date.now(), error: undefined }
        : {
            id: crypto.randomUUID(),
            startedAt: Date.now(),
            updatedAt: Date.now(),
            status: 'rendering',
            filename: 'artboy-export.zip',
            members: currentMembers,
            completedFingerprints: [],
          };
      await saveExportJob(job);
      setExportJobState(job);
      if (traceRef.current) trace('export-start', { kind: 'zip', jobId: job.id, items: job.members.length, resumed: canResume });
      const zip = new JSZip();
      // The editor's decoded LRU is useful while reviewing, but keeping several
      // full-resolution sources alive during a 40+ image export can starve the
      // browser decoder. Preserve only the open image; batch-only decodes stay
      // transient below.
      for (const sourceId of sources.current.keys()) {
        if (sourceId !== currentId) sources.current.delete(sourceId);
      }
      for (let i = 0; i < job.members.length; i++) {
        if (exportCancel.current) {
          job = { ...job, status: 'cancelled', updatedAt: Date.now(), error: 'Cancelled before handoff' };
          await saveExportJob(job);
          setExportJobState(job);
          if (traceRef.current) trace('export-cancel', { kind: 'zip', jobId: job.id, stage: 'render', completed: i });
          flashHint('Export cancelled — rendered items are cached for retry.', 3500);
          return;
        }
        const member: ExportMember = job.members[i];
        const im = accepted.find((x) => x.id === member.imageId);
        if (!im) throw new Error(`Missing accepted image ${member.filename}`);
        setBusy(`Rendering ${i + 1}/${job.members.length}…`);
        let blob: Blob;
        try {
          blob = await renderRecordToBlob(im, member, false);
        } catch (err) {
          throw new Error(`${member.filename}: ${(err as Error).message || 'Could not render saved image'}`);
        }
        zip.file(member.filename, blob);
        if (!job.completedFingerprints.includes(member.renderFingerprint)) {
          job = {
            ...job,
            completedFingerprints: [...job.completedFingerprints, member.renderFingerprint],
            updatedAt: Date.now(),
          };
          await saveExportJob(job);
          setExportJobState(job);
        }
        if (traceRef.current) trace('export-item', { jobId: job.id, imageId: im.id, name: member.filename, size: blob.size, index: i + 1 });
        // Give the browser a task boundary to retire native image resources
        // before the next full-resolution decode.
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      job = { ...job, status: 'packing', updatedAt: Date.now() };
      await saveExportJob(job);
      setExportJobState(job);
      setBusy(`Packing ${job.members.length}…`);
      const blob = await zip.generateAsync({ type: 'blob' });
      if (exportCancel.current) {
        job = { ...job, status: 'cancelled', updatedAt: Date.now(), error: 'Cancelled before handoff' };
        await saveExportJob(job);
        setExportJobState(job);
        if (traceRef.current) trace('export-cancel', { kind: 'zip', jobId: job.id, stage: 'packing' });
        flashHint('Export cancelled — retry will reuse every rendered PNG.', 3500);
        return;
      }
      job = { ...job, status: 'handoff', updatedAt: Date.now() };
      await saveExportJob(job);
      setExportJobState(job);
      const handoff = await saveOrShare(blob, job.filename);
      if (handoff === 'cancelled') {
        job = { ...job, status: 'cancelled', updatedAt: Date.now(), error: 'File handoff cancelled' };
        await saveExportJob(job);
        setExportJobState(job);
        if (traceRef.current) trace('export-cancel', { kind: 'zip', jobId: job.id, stage: 'handoff' });
        flashHint('Export cancelled — nothing was marked exported.', 3500);
        return;
      }
      const receipt: ExportReceipt = {
        id: job.id,
        completedAt: Date.now(),
        filename: job.filename,
        members: job.members,
      };
      // The receipt is the commit point: it is written only after the browser
      // has accepted the ZIP handoff. Delete Exported reads only this record.
      await saveExportReceipt(receipt);
      await clearExportJob();
      setExportReceipt(receipt);
      setExportJobState(null);
      if (traceRef.current) trace('export-complete', { kind: 'zip', jobId: job.id, items: job.members.length, size: blob.size });
      flashHint(`Saved ${job.filename} — ${job.members.length} image${job.members.length > 1 ? 's' : ''}`, 3500);
    } catch (err) {
      const message = (err as Error).message || 'Unknown export error';
      if (job) {
        const failed: ExportJob = { ...job, status: 'error', updatedAt: Date.now(), error: message };
        await saveExportJob(failed);
        setExportJobState(failed);
        if (traceRef.current) trace('export-error', { kind: 'zip', jobId: job.id, error: message });
      }
      flashHint(`Export failed: ${message}`, 5000);
    } finally {
      setBusy('');
      exportGuard.current = false;
      setExporting(false);
    }
  }, [images, renderRecordToBlob, flashHint, memberFor, exportReceipt, currentId]);

  useEffect(() => {
    let cancelled = false;
    if (!exportReceipt) {
      setExportedIds(new Set());
      return;
    }
    void (async () => {
      const matched = new Set<string>();
      for (const receiptMember of exportReceipt.members) {
        const im = images.find((x) => x.id === receiptMember.imageId);
        if (!im) continue;
        const currentMember = await memberFor(im, receiptMember.filename);
        if (receiptMemberMatches(receiptMember, currentMember)) matched.add(im.id);
      }
      if (!cancelled) setExportedIds(matched);
    })();
    return () => {
      cancelled = true;
    };
  }, [images, outputState, exportReceipt, memberFor]);

  // Build finished-render previews whenever the Results sheet is open.
  useEffect(() => {
    if (sheet !== 'results') return;
    let cancelled = false;
    let handedOff = false;
    const localUrls: string[] = [];
    (async () => {
      const accepted = images.filter((im) => im.status === 'accepted');
      const out: { id: string; name: string; url: string | null; blob: Blob; fingerprint: string }[] = [];
      for (const im of accepted) {
        const fingerprints = await outputFingerprints(im, outputState);
        const blob = await renderRecordToBlob(im, fingerprints, false);
        const preview = await thumbnailPNGFromBlob(blob).catch(() => im.thumbnail);
        if (cancelled) {
          for (const url of localUrls) URL.revokeObjectURL(url);
          return;
        }
        const url = preview ? URL.createObjectURL(preview) : null;
        if (url) localUrls.push(url);
        out.push({ id: im.id, name: pngName(im.name), url, blob, fingerprint: fingerprints.imageFingerprint });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      if (!cancelled) {
        handedOff = true;
        setResults(out);
      }
    })();
    return () => {
      cancelled = true;
      if (!handedOff) for (const url of localUrls) URL.revokeObjectURL(url);
    };
  }, [sheet, images, renderRecordToBlob, outputState]);

  // Preview URLs are transient; their fingerprint-keyed blobs remain in the
  // bounded render cache so ZIP export can reuse them without rerendering.
  useEffect(() => {
    if (sheet !== 'results' && results.length) setResults([]);
  }, [sheet, results.length]);

  // Revoke preview object URLs when the set changes or on unmount.
  useEffect(() => () => results.forEach((r) => r.url && URL.revokeObjectURL(r.url)), [results]);

  // Keyboard shortcuts. Space is dual-purpose: held, it's the pan modifier
  // (see Editor); a quick tap with no pointer action while it's down = Accept.
  const spaceTap = useRef<{ t: number; used: boolean } | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const key = normalizeShortcutKey(e.key);
      if (isTextEntryTarget(e.target) || shouldPreserveControlKey(e.target, key)) return;
      if (help) {
        if (key === 'Escape') setHelp(false);
        return;
      }
      if (releaseNotes.open) {
        if (key === 'Escape') dismissReleaseNotes();
        return;
      }
      if (key === '?') {
        setHelp(true);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && key === 'z') {
        e.preventDefault();
        undo();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.repeat && (key === 'a' || key === 'Enter' || key === ' ' || key === 't' || key === 'w' || key === 'n' || key === 'z')) return;
      const idx = images.findIndex((im) => im.id === currentId);
      switch (key) {
        case 'f': setTool('fix'); break;
        case 'b': setTool('border'); break;
        case 'r': setTool('reopen'); break;
        case 'e': setTool('erase'); break;
        case 'x': setTool('cut'); break;
        case 'q': setTool(toolHist.current.prev); break; // flip to previous tool
        case 'p': setTool('paint'); break;
        case 'u': setTool('unpaint'); break;
        case 'c': setTool('crop'); break;
        case 'o': setTool('ocr'); break;
        case 'g': setTool('graft'); break;
        case 'v': setTool('move'); break;
        case 't': void rotateCurrent(); break;
        case 'h': setTool('pan'); break;
        case 'w':
        case 'n': reprocess(); break;
        case 'z': undo(); break;
        case 's': gotoIndex(idx - 1); break;
        case 'd': gotoIndex(idx + 1); break;
        case 'a': void accept(); break;
        // Enter accepts — except while cutting, where the Editor uses it to
        // commit the polygon (avoid double-firing an accept).
        case 'Enter': if (tool !== 'cut') void accept(); break;
        case 'ArrowLeft': gotoIndex(idx - 1); break;
        case 'ArrowRight': gotoIndex(idx + 1); break;
        case ' ':
          e.preventDefault();
          if (!e.repeat) spaceTap.current = { t: Date.now(), used: false };
          break;
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (normalizeShortcutKey(e.key) !== ' ') return;
      const tap = spaceTap.current;
      spaceTap.current = null;
      if (cutDraftRef.current) return; // mid-cut: Space never accepts
      if (tap && !tap.used && Date.now() - tap.t < 350) void accept();
    };
    // Any pointer action while Space is held means it was the pan modifier.
    const onPointerDown = () => {
      if (spaceTap.current) spaceTap.current.used = true;
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [images, currentId, undo, accept, gotoIndex, help, releaseNotes.open, tool, reprocess, rotateCurrent]);

  // One filmstrip thumb. `i` is the image's index in the GLOBAL images array
  // (the number badge stays global even inside date/session groups).
  const renderThumb = (im: StoredImage, i: number) => {
    const url = thumbUrl(im);
    return (
      <div
        key={im.id}
        role="button"
        tabIndex={0}
        className={
          'thumb' +
          (im.id === currentId ? ' active' : '') +
          (im.status === 'accepted' ? ' done' : '') +
          (im.changedSinceAccept ? ' changed' : '') +
          (exportedIds.has(im.id) ? ' exported' : '')
        }
        onClick={() => {
          setCurrentId(im.id);
          setSheet('none');
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            setCurrentId(im.id);
            setSheet('none');
          }
        }}
        title={im.name}
      >
        {url ? <img src={url} alt="" loading="lazy" decoding="async" /> : <span className="thumb-placeholder" aria-hidden="true" />}
        <span className="idx">{i + 1}</span>
        {im.status === 'accepted' && (
          <span className={'check' + (im.autoAccepted ? ' auto' : '')} title={im.autoAccepted ? 'Auto-accepted: no issues detected' : 'Accepted'}>
            ✓
          </span>
        )}
        {im.changedSinceAccept && <span className="changed-badge" title="Changed since acceptance — review and accept again">Changed</span>}
        {exportedIds.has(im.id) && <span className="exported-badge" title="Unchanged member of the latest successful export receipt">ZIP</span>}
        <button
          className="thumb-del"
          title={`Remove ${im.name}`}
          aria-label={`Remove ${im.name}`}
          onClick={(e) => {
            e.stopPropagation();
            deleteImage(im.id);
          }}
        >
          ×
        </button>
      </div>
    );
  };

  const acceptedCount = images.filter((im) => im.status === 'accepted').length;
  const pendingCount = images.length - acceptedCount;
  const autoCount = images.filter((im) => im.status === 'accepted' && im.autoAccepted).length;
  const exportedCount = exportedIds.size;
  const exactBatchExported = acceptedCount > 0 && images.filter((im) => im.status === 'accepted').every((im) => exportedIds.has(im.id));
  const hasCrop = !!editorCrop;
  // Slider display values: the pending draft if any, else the committed edits.
  const live = draftEdits ?? current?.edits ?? EMPTY_EDITS;

  return (
    <div className="app">
      {dragOver && (
        <div className="drop-overlay" aria-hidden="true">
          <div className="drop-msg">Drop images to import</div>
        </div>
      )}
      <aside className={'sidebar' + (sheet === 'strip' ? ' sheet-open' : '')}>
        <header className="brand">
          <span className="dot" /> Artboy
          <button
            className={'updates-btn' + (hasNewRelease ? ' is-new' : '')}
            onClick={() => setReleaseNotes((state) => ({ ...state, open: true }))}
            aria-label="What's new in Artboy"
            title="What's new"
          >
            <span aria-hidden="true">✦</span>
            <span>What's new</span>
          </button>
          <button className="help-btn" onClick={() => setHelp((v) => !v)} aria-label="How it works" title="How it works">
            ?
          </button>
        </header>
        <label className="import">
          + Import scans
          <input type="file" accept="image/*" multiple hidden onChange={(e) => importFiles(e.target.files)} />
        </label>
        <button className="boxr-open" onClick={openBoxTool} title="Remove the name boxes from finished PNGs, in bulk">
          <span aria-hidden="true" className="boxr-open-icon" />
          Remove text boxes
        </button>
        <button className="boxr-open book-open" onClick={openBookTool} title="Lay out the marathon book and build it in InDesign">
          <span aria-hidden="true" className="book-open-icon" />
          Book layout
        </button>
        <label className="check-row split-toggle">
          Split
          <select value={splitMode} onChange={(e) => setSplitMode(e.target.value as 'none' | 'two' | 'four')}>
            <option value="none">off</option>
            <option value="two">2-per-page</option>
            <option value="four">4-per-page</option>
          </select>
        </label>
        <label className="check-row split-toggle">
          <input type="checkbox" checked={autoTrimTop} onChange={(e) => setAutoTrimTop(e.target.checked)} />
          Auto-cut top rule line
        </label>
        <label className="check-row split-toggle">
          <input type="checkbox" checked={ocrNames} onChange={(e) => setOcrNames(e.target.checked)} />
          Name files from text (OCR)
        </label>
        <label className="check-row split-toggle trace-toggle">
          <input type="checkbox" checked={traceMode} onChange={(e) => toggleTrace(e.target.checked)} />
          {traceMode ? <span className="rec-dot" /> : null}
          Trace mode (record session)
        </label>
        {traceMode && (
          <div className="trace-row">
            <button className="secondary" onClick={downloadTrace} disabled={!traceN}>
              Download trace ({traceN})
            </button>
            <button className="secondary" onClick={clearTraceUi} disabled={!traceN}>
              Clear
            </button>
          </div>
        )}
        <div className="strip">
          {images.length > 0 && (
            <div className="strip-modes">
              <button className={'mode-btn' + (stripMode === 'all' ? ' on' : '')} onClick={() => setStripMode('all')}>
                All
              </button>
              <button className={'mode-btn' + (stripMode === 'date' ? ' on' : '')} onClick={() => setStripMode('date')}>
                Date
              </button>
              <button className={'mode-btn' + (stripMode === 'session' ? ' on' : '')} onClick={() => setStripMode('session')}>
                Session
              </button>
            </div>
          )}
          {stripGroups
            ? stripGroups.map((g) => (
                <div key={g.key} className={'strip-group' + (collapsedGroups.has(g.key) ? ' closed' : '')}>
                  <div
                    className="strip-group-h"
                    role="button"
                    tabIndex={0}
                    onClick={() => toggleGroup(g.key)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') toggleGroup(g.key);
                    }}
                  >
                    <span className="sg-label">{g.label}</span>
                    <span className="sg-count">
                      {g.accepted}/{g.items.length} ✓
                    </span>
                    <button
                      className="sg-del"
                      title={`Delete ${g.label} (${g.items.length} images)`}
                      aria-label={`Delete group ${g.label}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        deleteMany(
                          g.items.map((x) => x.im.id),
                          `${g.label} — ${g.items.length} image${g.items.length > 1 ? 's' : ''}`,
                        );
                      }}
                    >
                      ×
                    </button>
                    <span className="sg-chev">▾</span>
                  </div>
                  <div className="strip-group-items">{g.items.map(({ im, idx }) => renderThumb(im, idx))}</div>
                </div>
              ))
            : images.map((im, i) => renderThumb(im, i))}
          {!images.length && <p className="hint">No scans yet. Import a batch to start.</p>}
        </div>
        <footer className="counts" data-ui-release="artboy-review-queue-2026-07">
          <div className="review-progress-copy">
            <span>
              {acceptedCount}/{images.length} accepted
              {autoCount > 0 && <span className="counts-auto"> ({autoCount} auto)</span>}
            </span>
            {pendingCount > 0 && <span className="counts-flag">{pendingCount} to review</span>}
          </div>
          <div
            className="review-progress"
            role="progressbar"
            aria-label="Batch review progress"
            aria-valuemin={0}
            aria-valuemax={images.length || 1}
            aria-valuenow={acceptedCount}
          >
            <span style={{ width: `${images.length ? (acceptedCount / images.length) * 100 : 0}%` }} />
          </div>
          <button className="review-next" disabled={!pendingCount} onClick={gotoNextPending}>
            {pendingCount > 0 ? `Review next · ${pendingCount}` : images.length ? 'Ready to export ✓' : 'Import scans to begin'}
          </button>
        </footer>
      </aside>

      <main className="main">
        <Editor
          source={source}
          hasImage={!!current}
          masks={masks}
          edits={live}
          tool={tool}
          brushSize={brushSize}
          showOriginal={showOriginal}
          cropRect={editorCrop}
          suggestions={queueSuggestions}
          composition={composition}
          selectedLayerId={selectedLayerId}
          selectedLayerRotation={selectedPlace?.rotation ?? artPlace.rotation}
          onLayerMove={moveLayerPlacement}
          onLayerResize={resizeLayerPlacement}
          onLayerRotate={rotateLayerPlacement}
          onLayerSelect={setSelectedLayerId}
          blankUntilProcessed={current?.status === 'accepted'}
          onApplySuggestion={(kind) => {
            if (kind === 'stray') void eraseQueuedStray();
          }}
          onSetCrop={setCrop}
          onAddStroke={addStroke}
          onPaint={addPaint}
          onUnpaint={addUnpaint}
          onReopen={reopen}
          onFix={fix}
          onErase={addErase}
          onEraseTap={eraseTap}
          onCutout={addCutout}
          onGraft={addGraft}
          onCutDraftChange={onCutDraftChange}
          onOcrRegion={ocrRegion}
          onDoubleTapPan={selectPan}
        />
        {!images.length && (
          <div className="start-card">
            <span className="start-kicker">Private browser workspace</span>
            <h1>Convert scans to transparent PNGs.</h1>
            <p>Import scans to cut out, color, and export.</p>
            <label className="start-import">
              Choose scans
              <input type="file" accept="image/*" multiple hidden onChange={(e) => importFiles(e.target.files)} />
            </label>
            <span className="start-note">Images stay on this device · PNG, JPEG, or WebP</span>
          </div>
        )}
        {maskBusySlow && (
          <div className="proc-chip" role="status" aria-live="polite">
            <span className="spin" />
            Processing…
          </div>
        )}
      </main>

      <aside className={'controls' + (sheet === 'adjust' ? ' sheet-open' : '')}>
        {current ? (
          <>
            <label className="name-edit" title="Edit export filename">
              <span>Name</span>
              <input
                key={current.id + ':' + current.name}
                defaultValue={shortName(current.name)}
                aria-label="Image name"
                onBlur={(e) => renameImage(current.id, e.currentTarget.value, 'manual')}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                  if (e.key === 'Escape') {
                    e.currentTarget.value = shortName(current.name);
                    e.currentTarget.blur();
                  }
                }}
              />
              <small>.png</small>
            </label>

            {orKey.trim() && (
              <section className="auto-sec">
                <button className="auto-btn" onClick={runAuto} disabled={agentRunning || maskBusy || !masks}>
                  {agentRunning ? 'Working…' : maskBusy || !masks ? 'Processing…' : '✦ Auto-fix'}
                </button>
              </section>
            )}


            <section className="tools-sec">
              <h3 className="desk-only">Tools</h3>
              <div className="tools desk-only">
                <button className={tool === 'fix' ? 'on' : ''} onClick={() => setTool('fix')}>
                  Fix <kbd>F</kbd>
                </button>
                <button className={tool === 'reopen' ? 'on' : ''} onClick={() => setTool('reopen')}>
                  Reopen <kbd>R</kbd>
                </button>
                <button className={tool === 'border' ? 'on' : ''} onClick={() => setTool('border')}>
                  Border <kbd>B</kbd>
                </button>
                <button className={tool === 'erase' ? 'on' : ''} onClick={() => setTool('erase')}>
                  Erase <kbd>E</kbd>
                </button>
                <button className={tool === 'cut' ? 'on' : ''} onClick={() => setTool('cut')}>
                  Cut <kbd>X</kbd>
                </button>
                <button className={tool === 'paint' ? 'on' : ''} onClick={() => setTool('paint')}>
                  Color <kbd>P</kbd>
                </button>
                <button className={tool === 'unpaint' ? 'on' : ''} onClick={() => setTool('unpaint')}>
                  Uncolor <kbd>U</kbd>
                </button>
                <button className={tool === 'crop' ? 'on' : ''} onClick={() => setTool('crop')}>
                  Crop <kbd>C</kbd>
                </button>
                <button className={tool === 'ocr' ? 'on' : ''} onClick={() => setTool('ocr')}>
                  OCR <kbd>O</kbd>
                </button>
                <button className={tool === 'graft' ? 'on' : ''} onClick={() => setTool('graft')}>
                  Graft <kbd>G</kbd>
                </button>
                <button className={tool === 'move' ? 'on' : ''} onClick={() => setTool('move')}>
                  Move <kbd>V</kbd>
                </button>
                <button className={tool === 'pan' ? 'on' : ''} onClick={() => setTool('pan')}>
                  Pan <kbd>H</kbd>
                </button>
              </div>
              <p className="tip keys-hint desk-only">
                <kbd>Q</kbd> last tool · <kbd>S</kbd>/<kbd>D</kbd> prev/next · <kbd>Space</kbd> accept · <kbd>T</kbd> rotate 90° · <kbd>Z</kbd> undo
              </p>
              <p className="tip">
                {tool === 'fix'
                  ? 'Context-aware: tap orange to reopen, white to seal & fill, or detached ink to erase only when the safety guard approves.'
                  : tool === 'reopen'
                  ? 'Tap an orange pocket to clear it — or an unfilled area (an open hand) to seal & fill it.'
                  : tool === 'border'
                    ? 'Draw across a gap in the outline to close a leak.'
                    : tool === 'erase'
                      ? 'Tap a stray mark to erase it whole — or drag a shape around anything to delete it.'
                      : tool === 'cut'
                        ? 'Click points around a crossed-out box, then press X (or Enter, or click the first dot) to cut — it’s removed as if never drawn, and the fill recomputes around it. Backspace undoes the last point, Esc cancels.'
                      : tool === 'paint'
                        ? 'Brush fill color onto the paper — the black linework stays on top.'
                        : tool === 'unpaint'
                          ? 'Brush over orange to remove the color — the black linework is untouched.'
                      : tool === 'crop'
                        ? 'Fit the sides to the orange artwork with 60px breathing room; top and bottom keep 30px. Or drag a custom trim, then Cut.'
                        : tool === 'ocr'
                          ? orKey.trim()
                            ? 'Draw a box around the text (e.g. the runner’s name) — an AI model reads the handwriting into the filename.'
                            : 'Draw a box around the text to read it into the filename. Tip: add an OpenRouter key (? → Auto) for AI handwriting reading — far more accurate.'
                          : tool === 'graft'
                            ? 'Press on a part the artist drew off to the side (a spare foot, hand or face), drag its ghost over where it belongs on the figure, and release — the part moves there and fills to match. Undo reverts.'
                            : tool === 'move'
                              ? assets.length
                                ? 'Drag any layer — the artwork or an asset — to place it; the same placement applies to every image. Restack or resize in Layers below.'
                                : 'Drag the artwork to place it, or use the corner handles to resize it.'
                              : 'Drag to pan. Wheel or pinch to zoom.'}
              </p>
              {tool === 'crop' && (
                <div className="crop-actions">
                  <button className="primary fit-crop" disabled={!masks || maskBusy} onClick={fitCropToFigure}>
                    Fit orange +60px sides
                  </button>
                  <button className="primary" disabled={!hasCrop} onClick={cutToCrop}>
                    Cut to selection
                  </button>
                  {current.edits.cropRect && (
                    <button className="secondary" onClick={() => setCrop(null)}>
                      Reset
                    </button>
                  )}
                </div>
              )}
              <div className="stray-review">
                {strayQueue && strayQueue.imageId === current.id ? (
                  <>
                    <div className="stray-progress">
                      Candidate {strayQueue.index + 1}/{strayQueue.items.length} <span>· nothing auto-deleted</span>
                    </div>
                    <div className="stray-actions">
                      <button className="primary" onClick={() => void eraseQueuedStray()}>Erase safely</button>
                      <button
                        className="secondary"
                        onClick={() => {
                          setTool('graft');
                          advanceStray('graft');
                          flashHint('Graft selected — drag the detached part onto the figure.');
                        }}
                      >
                        Graft this
                      </button>
                      <button className="secondary" onClick={() => advanceStray('keep')}>Keep</button>
                    </div>
                  </>
                ) : (
                  <button className="stray-start secondary" disabled={strayBusy || maskBusy || !masks} onClick={() => void reviewStrays()}>
                    {strayBusy ? 'Finding strays…' : 'Review stray candidates'}
                  </button>
                )}
              </div>
            </section>

            <section className="ctl">
              <div className="ctl-head"><h3>Brush size</h3><span className="val">{brushSize}px</span></div>
              <input type="range" min={1} max={40} value={brushSize} onChange={(e) => setBrushSize(+e.target.value)} />
            </section>

            <section className="ctl">
              <div className="ctl-head"><h3>Contrast</h3><span className="val">{live.threshold}</span></div>
              <input
                type="range"
                min={1}
                max={254}
                value={live.threshold}
                onChange={(e) => nudge({ threshold: +e.target.value })}
              />
            </section>

            <section className="ctl">
              <div className="ctl-head"><h3>Seal gaps</h3><span className="val">{live.closeRadius}</span></div>
              <input
                type="range"
                min={0}
                max={4}
                value={live.closeRadius}
                onChange={(e) => nudge({ closeRadius: +e.target.value })}
              />
            </section>

            <section className="ctl">
              <div className="ctl-head">
                <h3>Edge cleanup</h3>
                <span className="val">{['Off', 'Low', 'Medium', 'High'][live.edgeClean ?? 2]}</span>
              </div>
              <input
                type="range"
                min={0}
                max={3}
                value={live.edgeClean ?? 2}
                onChange={(e) => nudge({ edgeClean: +e.target.value })}
              />
            </section>

            <section className="ctl ctl-color">
              <div className="ctl-head"><h3>Fill color</h3></div>
              {/* Fires continuously while dragging inside the OS picker: the
                  draft shows live (the Editor re-tints on the GPU), the commit
                  + IndexedDB write debounce behind nudge(). */}
              <input
                type="color"
                value={live.color}
                onChange={(e) => nudge({ color: e.target.value })}
              />
              <div className="color-manual">
                <input
                  key={live.color}
                  defaultValue={live.color.toUpperCase()}
                  aria-label="Fill color hex value"
                  onBlur={(e) => {
                    const value = e.currentTarget.value.trim();
                    if (/^#[0-9a-f]{6}$/i.test(value)) nudge({ color: value });
                    else e.currentTarget.value = live.color.toUpperCase();
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') e.currentTarget.blur();
                  }}
                />
                <button title="Reset to Artboy orange" onClick={() => nudge({ color: DEFAULT_COLOR })}>Reset</button>
              </div>
              <div className="color-swatches" aria-label="Recent fill colors">
                {[DEFAULT_COLOR, ...recentColors].filter((color, i, all) => all.findIndex((x) => x.toUpperCase() === color.toUpperCase()) === i).slice(0, 5).map((color) => (
                  <button
                    key={color}
                    className={live.color.toUpperCase() === color.toUpperCase() ? 'on' : ''}
                    style={{ background: color }}
                    aria-label={`Use ${color}`}
                    title={color}
                    onClick={() => nudge({ color })}
                  />
                ))}
              </div>
              <label className="check-row" title="Apply the fill color to every image, not just this one">
                <input
                  type="checkbox"
                  checked={colorAll}
                  onChange={(e) => {
                    setColorAll(e.target.checked);
                    // Turning it on syncs everything to the current color at once.
                    if (e.target.checked && current) applyColorToAll(live.color);
                  }}
                />
                Global (all images)
              </label>
            </section>

            <section className="row">
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={current.edits.despeckle ?? false}
                  onChange={(e) => patchEdits((ed) => ({ ...ed, despeckle: e.target.checked }), false, 'despeckle')}
                />
                Clear stray bits
              </label>
              <label className="check-row">
                <input type="checkbox" checked={showOriginal} onChange={(e) => setShowOriginal(e.target.checked)} />
                Show original scan
              </label>
            </section>

            <section className="actions desk-only">
              <button className="secondary" onClick={undo}>Undo <kbd>⌘Z</kbd></button>
              <button className="primary" onClick={accept} disabled={rotating}>
                {current.status === 'accepted' ? 'Re-accept' : 'Accept'} <kbd>A</kbd>
              </button>
            </section>

            <section className="actions file-actions">
              <button className="secondary" onClick={exportCurrent} disabled={exporting || rotating}>Export PNG</button>
              <button className="secondary" onClick={() => void rotateCurrent()} disabled={!source || rotating}>
                {rotating ? 'Rotating…' : 'Rotate scan 90° ↻'} <kbd>T</kbd>
              </button>
              <button className="secondary" onClick={reprocess} disabled={rotating} title="Re-run the auto-pass from scratch: fresh contrast, all corrections dropped, Cut exclusions kept (Undo restores)">
                Reprocess <kbd>W</kbd>
              </button>
              <button className="secondary" disabled={rotating} onClick={() => current && deleteImage(current.id)}>Delete</button>
            </section>

          </>
        ) : (
          <p className="hint">Import scans to begin.</p>
        )}

        <section className="layers-sec">
          <div className="ctl-head">
            <h3>Layers</h3>
            <label className="asset-add">
              + Add asset
              <input
                type="file"
                accept="image/*"
                multiple
                hidden
                onChange={(e) => {
                  void addAssets(e.target.files);
                  e.target.value = '';
                }}
              />
            </label>
          </div>
          {hasLegacySharedRotation && (
            <div className="legacy-rotation" role="status">
              <strong>Old shared angle: {artPlace.rotation > 0 ? '+' : ''}{artPlace.rotation.toFixed(1)}°</strong>
              <p>It is still applied to every scan so this update does not silently unrotate accepted work. Clear it when ready, then use Rotate scan 90° per image.</p>
              <button onClick={clearLegacySharedRotation}>Clear shared angle</button>
            </div>
          )}
          <>
              <div className="layer-list">
                {layerRows.map((row, i) =>
                  row.kind === 'artwork' ? (
                    <div
                      className={'layer-row art' + (selectedLayerId === ART_ID ? ' on' : '')}
                      key={ART_ID}
                      onClick={() => {
                        setSelectedLayerId(ART_ID);
                        if (tool !== 'rotate') setTool('move');
                      }}
                    >
                      <span className="layer-thumb art-thumb">✎</span>
                      <span className="layer-name">Artwork</span>
                      <span className="layer-btns">
                        <button disabled={i === 0} onClick={(e) => { e.stopPropagation(); moveLayer(i, -1); }} title="Bring forward" aria-label="Bring artwork forward">▲</button>
                        <button disabled={i === layerRows.length - 1} onClick={(e) => { e.stopPropagation(); moveLayer(i, 1); }} title="Send back" aria-label="Send artwork back">▼</button>
                      </span>
                    </div>
                  ) : (
                    <div
                      key={row.asset.id}
                      className={'layer-row' + (row.asset.id === selectedLayerId ? ' on' : '') + (row.asset.visible ? '' : ' off-layer')}
                      onClick={() => {
                        setSelectedLayerId(row.asset.id);
                        if (tool !== 'rotate') setTool('move');
                      }}
                    >
                      <img className="layer-thumb" src={assetUrl(row.asset)} alt="" />
                      <span className="layer-name" title={row.asset.name}>{row.asset.name}</span>
                      <span className="layer-btns">
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            updateAsset(row.asset.id, { visible: !row.asset.visible });
                          }}
                          title={row.asset.visible ? 'Hide' : 'Show'}
                        >
                          {row.asset.visible ? '◉' : '○'}
                        </button>
                        <button disabled={i === 0} onClick={(e) => { e.stopPropagation(); moveLayer(i, -1); }} title="Bring forward">▲</button>
                        <button disabled={i === layerRows.length - 1} onClick={(e) => { e.stopPropagation(); moveLayer(i, 1); }} title="Send back">▼</button>
                        <button onClick={(e) => { e.stopPropagation(); deleteAsset(row.asset.id); }} title="Remove from every image">×</button>
                      </span>
                    </div>
                  ),
                )}
              </div>
              {selectedPlace && (
                <div className="asset-ctl">
                  <div className="ctl-head">
                    <h3>Size{selectedPlace.id === ART_ID ? ' (artwork)' : ''}</h3>
                    <span className="val">{Math.round(selectedPlace.scale * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min={5}
                    max={300}
                    value={Math.round(selectedPlace.scale * 100)}
                    onChange={(e) => {
                      const scale = +e.target.value / 100;
                      if (selectedPlace.id === ART_ID) {
                        invalidateAllAccepted();
                        setArtPlace((p) => ({ ...p, scale }));
                      }
                      else updateAsset(selectedPlace.id, { scale });
                    }}
                  />
                  {selectedPlace.id !== ART_ID && (
                    <>
                      <div className="transform-readout">
                        <span>Asset rotation</span>
                        <strong>{selectedPlace.rotation > 0 ? '+' : ''}{selectedPlace.rotation.toFixed(1)}°</strong>
                      </div>
                      <button
                        className="asset-reset"
                        onClick={() => updateAsset(selectedPlace.id, { rotation: normalizeRotation(selectedPlace.rotation + 90) })}
                      >
                        Rotate asset 90° ↻
                      </button>
                    </>
                  )}
                  <button
                    className="asset-reset"
                    onClick={() => {
                      if (selectedPlace.id === ART_ID) {
                        invalidateAllAccepted();
                        setArtPlace((place) => ({ cx: 0.5, cy: 0.5, scale: 1, rotation: place.rotation }));
                      }
                      else updateAsset(selectedPlace.id, { cx: 0.5, cy: 0.5, scale: 1, rotation: 0 });
                    }}
                  >
                    {selectedPlace.id === ART_ID ? 'Reset position & size' : 'Reset transform'}
                  </button>
                </div>
              )}
              <p className="tip">
                {assets.length
                  ? 'Assets show on every image. Select one to move, resize, or turn it 90°; rotate the scan itself with the per-image button above.'
                  : 'Artwork is the current layer. Rotate the current scan with the 90° button above, or add a shared background, frame, or signature.'}
              </p>
            </>
        </section>

        <section className="actions export-all">
          <button className="primary" disabled={!acceptedCount || exporting || rotating || exactBatchExported} onClick={() => void exportAccepted()}>
            {exporting ? 'Exporting…' : exactBatchExported ? 'Exact batch exported ✓' : `Export accepted (${acceptedCount}) as ZIP`}
          </button>
          {exporting && (
            <button className="secondary" onClick={() => { exportCancel.current = true; }}>
              Cancel export
            </button>
          )}
          <button
            className="secondary rs-del"
            disabled={!exportedCount || exporting || rotating}
            onClick={() => void deleteExported()}
          >
            Delete exported ({exportedCount})
          </button>
        </section>

        {exportJob && !exporting && (
          <section className={'export-job ' + exportJob.status} role="status">
            <strong>{exportJob.status === 'error' ? 'Export needs attention' : 'Export paused'}</strong>
            <span>
              {exportJob.completedFingerprints.length}/{exportJob.members.length} PNGs cached
              {exportJob.error ? ` · ${exportJob.error}` : ''}
            </span>
            <button className="secondary" disabled={rotating} onClick={() => void exportAccepted(exportJob)}>Retry / resume</button>
          </section>
        )}

        {busy && <div className="busy">{busy}</div>}
        {ocrMsg && <div className="busy ocr-busy">{ocrMsg}</div>}
        {triageMsg && <div className="busy triage-busy">{triageMsg}</div>}
        {hint && <div className="busy ocr-busy">{hint}</div>}
      </aside>

      {/* --- Mobile chrome (hidden on desktop via CSS) --- */}
      <header className="mobile-top">
        <span className="brand-mini">
          <span className="dot" /> Artboy
        </span>
        <button
          className={'mt-export mt-updates' + (hasNewRelease ? ' is-new' : '') + (releaseNotes.open ? ' active' : '')}
          aria-label="What's new in Artboy"
          title="What's new"
          onClick={() => setReleaseNotes((state) => ({ ...state, open: true }))}
        >
          ✦
        </button>
        <span className="mt-name" title={current ? 'Open Adjust to edit the name' : undefined}>{current ? shortName(current.name) : 'Import scans to begin'}</span>
        <button
          className={'mt-count' + (pendingCount > 0 ? ' has-pending' : '')}
          disabled={!pendingCount}
          onClick={gotoNextPending}
          aria-label={pendingCount > 0 ? `${pendingCount} scans need review. Open the next scan.` : 'All scans accepted'}
        >
          {pendingCount > 0 ? `${pendingCount} review` : `${acceptedCount}/${images.length} ✓`}
        </button>
        <button className={'mt-export' + (help ? ' active' : '')} aria-label="How it works" onClick={() => setHelp((v) => !v)}>
          ?
        </button>
        <button
          className={'mt-export' + (sheet === 'results' ? ' active' : '')}
          aria-label="Finished artifacts"
          onClick={() => setSheet((s) => (s === 'results' ? 'none' : 'results'))}
        >
          ⤓
        </button>
      </header>

      <aside className={'results-sheet' + (sheet === 'results' ? ' sheet-open' : '')}>
        <div className="rs-head">
          <h3>Finished · {results.length}</h3>
          <button className="primary" disabled={!results.length || exporting || rotating || exactBatchExported} onClick={() => void exportAccepted()}>
            {exporting ? 'Exporting…' : exactBatchExported ? 'Exported ✓' : 'Download all (ZIP)'}
          </button>
          <button
            className="secondary rs-del"
            disabled={!exportedCount || exporting || rotating}
            onClick={() => void deleteExported()}
          >
            Delete exported
          </button>
          <button className="secondary rs-del" onClick={() => { setSheet('none'); openBoxTool(); }}>
            Remove text boxes
          </button>
        </div>
        <div className="rs-grid">
          {results.map((r) => (
            <div className="rs-item" key={r.id}>
              {r.url
                ? <img src={r.url} alt={r.name} loading="lazy" decoding="async" />
                : <span className="result-placeholder" aria-hidden="true" />}
              <button
                className="secondary"
                disabled={rotating}
                onClick={async () => {
                  if (traceRef.current) trace('export-start', { kind: 'cached-single', imageId: r.id, fingerprint: r.fingerprint });
                  try {
                    const handoff = await saveOrShare(r.blob, r.name);
                    if (handoff === 'cancelled') {
                      if (traceRef.current) trace('export-cancel', { kind: 'cached-single', imageId: r.id, stage: 'handoff' });
                      flashHint('Export cancelled.');
                    } else {
                      if (traceRef.current) trace('export-complete', { kind: 'cached-single', imageId: r.id, size: r.blob.size });
                      flashHint(`Saved ${r.name}`, 2500);
                    }
                  } catch (err) {
                    if (traceRef.current) trace('export-error', { kind: 'cached-single', imageId: r.id, error: (err as Error).message });
                    flashHint(`Export failed: ${(err as Error).message}`, 4000);
                  }
                }}
              >
                Save
              </button>
            </div>
          ))}
          {!results.length && <p className="hint">Accept images and they’ll appear here to download.</p>}
        </div>
      </aside>

      {sheet !== 'none' && <div className="scrim" onClick={() => setSheet('none')} />}

      <nav className="mobile-bar">
        <div className="mb-tools">
          <button className={tool === 'fix' ? 'on' : ''} onClick={() => setTool('fix')}>
            Fix
          </button>
          <button className={tool === 'reopen' ? 'on' : ''} onClick={() => setTool('reopen')}>
            Reopen
          </button>
          <button className={tool === 'border' ? 'on' : ''} onClick={() => setTool('border')}>
            Border
          </button>
          <button className={tool === 'erase' ? 'on' : ''} onClick={() => setTool('erase')}>
            Erase
          </button>
          <button className={tool === 'cut' ? 'on' : ''} onClick={() => setTool('cut')}>
            Cut
          </button>
          <button className={tool === 'paint' ? 'on' : ''} onClick={() => setTool('paint')}>
            Color
          </button>
          <button className={tool === 'unpaint' ? 'on' : ''} onClick={() => setTool('unpaint')}>
            Unclr
          </button>
          <button className={tool === 'crop' ? 'on' : ''} onClick={() => setTool('crop')}>
            Crop
          </button>
          <button className={tool === 'ocr' ? 'on' : ''} onClick={() => setTool('ocr')}>
            OCR
          </button>
          <button className={tool === 'graft' ? 'on' : ''} onClick={() => setTool('graft')}>
            Graft
          </button>
          <button className={tool === 'move' ? 'on' : ''} onClick={() => setTool('move')}>
            Move
          </button>
          <button className="rotate-quick" onClick={() => void rotateCurrent()} disabled={!source || rotating}>
            {rotating ? 'Rotating…' : 'Rotate 90°'}
          </button>
          <button className={tool === 'pan' ? 'on' : ''} onClick={() => setTool('pan')}>
            Pan
          </button>
        </div>
        <div className="mb-actions">
          <button
            className={'mb-icon' + (sheet === 'strip' ? ' active' : '')}
            onClick={() => setSheet((s) => (s === 'strip' ? 'none' : 'strip'))}
          >
            <span className="mb-glyph">▤</span>
            Files
          </button>
          <button
            className={'mb-icon' + (sheet === 'adjust' ? ' active' : '')}
            onClick={() => setSheet((s) => (s === 'adjust' ? 'none' : 'adjust'))}
            disabled={!current}
          >
            <span className="mb-glyph">◑</span>
            Adjust
          </button>
          <button className="mb-icon" onClick={undo} disabled={!current}>
            <span className="mb-glyph">↶</span>
            Undo
          </button>
          <button className="mb-accept primary" onClick={accept} disabled={!current || rotating}>
            {current?.status === 'accepted' ? 'Re-accept' : 'Accept'} ✓
          </button>
        </div>
      </nav>

      {releaseNotes.open && (
        <div className="modal-scrim release-scrim" onClick={dismissReleaseNotes}>
          <section
            className="release-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="release-title"
            onClick={(e) => e.stopPropagation()}
          >
            <button className="modal-close" onClick={dismissReleaseNotes} aria-label="Dismiss release notes">×</button>
            <div className="release-kicker">
              <span>New in Artboy</span>
              <time>{LATEST_RELEASE.date}</time>
            </div>
            <h2 id="release-title">{LATEST_RELEASE.title}</h2>
            <p className="release-summary">{LATEST_RELEASE.summary}</p>
            <div className="release-highlights">
              {LATEST_RELEASE.highlights.map((highlight, index) => (
                <article className="release-highlight" key={highlight.title}>
                  <span className="release-number" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
                  <div>
                    <h3>{highlight.title}</h3>
                    <p>{highlight.detail}</p>
                  </div>
                </article>
              ))}
            </div>
            {RELEASE_NOTES.length > 1 && (
              <details className="release-history">
                <summary>Earlier updates</summary>
                {RELEASE_NOTES.slice(1).map((release) => (
                  <article className="release-past" key={release.id}>
                    <time>{release.date}</time>
                    <h3>{release.title}</h3>
                    <ul>
                      {release.highlights.map((highlight) => <li key={highlight.title}>{highlight.title}</li>)}
                    </ul>
                  </article>
                ))}
              </details>
            )}
            <footer className="release-actions">
              <button className="primary" onClick={dismissReleaseNotes} autoFocus>Got it</button>
              <span>Find this anytime under <b>✦ What’s new</b>.</span>
            </footer>
          </section>
        </div>
      )}

      {help && (
        <div className="modal-scrim" onClick={() => setHelp(false)}>
          <div className="modal" role="dialog" aria-modal="true" aria-label="How Artboy works" onClick={(e) => e.stopPropagation()}>
            <button className="modal-close" onClick={() => setHelp(false)} aria-label="Close">×</button>
            <h2>How Artboy works</h2>
            <p className="modal-lead">
              Upload black-ink portrait scans. Artboy fills each figure and its label box with orange behind the
              linework on a transparent background. You fix a couple of spots, then download finished PNGs.
            </p>

            <h3>1 · Import</h3>
            <ul>
              <li><b>Import scans</b> — add one or many at once.</li>
              <li><b>Split</b> — set to <b>2-per-page</b> if you scan two portraits per sheet (each page is cut top/bottom), or <b>4-per-page</b> for a 2×2 grid (cut into four); each cut lands in the whitest gap between figures.</li>
              <li><b>Auto-cut top rule line</b> — on import, detects the horizontal divider line near the top and cuts the image just below it, so there's nothing to crop by hand (re-import with the toggle off if it ever guesses wrong).</li>
              <li><b>All / Date / Session</b> — switch the filmstrip between one flat list, groups by import day, or groups by import batch; tap a group header to fold it away (fully-accepted groups start folded).</li>
              <li>
                <b>Auto-check</b> — every import is checked in the background: hairline outline gaps are
                <b> sealed &amp; filled automatically</b> (invisibly — no lines are added to the art), and scans
                that come out clean are <b>accepted automatically</b> (blue ✓ in the filmstrip).
              </li>
            </ul>

            <h3>2 · Fix each one (tools)</h3>
            <ul>
              <li><b>Fix</b> <kbd>F</kbd> — the default smart tap: orange reopens to background, white seals &amp; fills, and detached ink erases only when Artboy’s safety guard confirms it is separate from the figure. If the guard refuses, nothing changes.</li>
              <li><b>Reopen</b> <kbd>R</kbd> — tap an orange area that should be background (e.g. the gap between an arm and the body). Tapping an <b>unfilled</b> area does the reverse: it seals the tiny openings around it and fills it (great for open-fingered hands).</li>
              <li><b>Border</b> <kbd>B</kbd> — draw across a gap in the outline where the color leaked out; it seals and re-fills.</li>
              <li><b>Erase</b> <kbd>E</kbd> — <b>tap</b> a stray mark (a crossed-out label, a leftover divider line) to erase the whole mark in one go, or draw a shape around anything to delete everything inside it.</li>
              <li><b>Cut</b> <kbd>X</kbd> — <b>click points</b> around a region (e.g. a crossed-out text box you'll redo later) to outline it, then press <kbd>X</kbd> again (or <kbd>Enter</kbd>, or click the first dot) to remove it <b>as if it was never drawn</b>: the auto-fill recomputes around the exclusion (a cut inside the label heals to solid orange; a cut on the outside opens to background). <kbd>Backspace</kbd> removes the last point, <kbd>Esc</kbd> cancels. Use <b>Erase</b> instead when you want a transparent hole.</li>
              <li><b>Color</b> <kbd>P</kbd> / <b>Uncolor</b> <kbd>U</kbd> — brush fill color on, or brush it off; the black linework is never touched. (Loops inside hand-written dates &amp; signatures are kept un-colored automatically.)</li>
              <li><b>Rotate scan 90°</b> <kbd>T</kbd> — turns only the current scan clockwise with one click. It stays rotated when you move between images or reopen Artboy, and Undo restores it.</li>
              <li><b>Graft</b> <kbd>G</kbd> — when a replacement part (a foot, hand or face) is drawn off to the side, <b>press it and drag</b> it onto the figure where it belongs, then release. The part is removed from its original spot and stamped at the drop, the seam is sealed, and it fills to match. Undo reverts.</li>
              <li><b>Review stray candidates</b> — shows one guarded candidate at a time for an explicit <b>Erase safely</b>, <b>Graft this</b>, or <b>Keep</b> decision. The queue never deletes anything automatically.</li>
              <li><b>Crop</b> <kbd>C</kbd> — choose <b>Fit orange +60px sides</b> to ignore scanner/paper-edge lines and frame the filled drawing. It keeps 60px left/right and the existing 30px top/bottom; you can still drag a custom trim. <b>Cut to selection</b> bakes it in.</li>
              <li><b>OCR</b> <kbd>O</kbd> — draw a box around text (the runner’s name in the label) to read it into the filename. With an OpenRouter key set (see <b>Auto</b> below), an AI vision model reads the handwriting — far more accurate than classic OCR, costs a fraction of a cent per read.</li>
              <li><b>Move</b> <kbd>V</kbd> — drag any layer (the artwork or a shared asset, see <b>Layers</b> below) to position it; the same placement applies to every image. Even without this tool, grabbing an asset outside the artwork — e.g. the background — drags it directly.</li>
              <li><b>Pan</b> <kbd>H</kbd> — drag to move. Wheel or pinch to zoom; two fingers pan on touch under any tool. On a phone, <b>double-tap</b> to grab Pan.</li>
            </ul>

            <h3>3 · Adjust (if needed)</h3>
            <ul>
              <li><b>Contrast</b> — how much of the drawing counts as ink.</li>
              <li><b>Seal gaps</b> — thickens lines slightly to bridge tiny breaks; usually leave at 0.</li>
              <li><b>Brush size</b> — thickness of the Border stroke.</li>
              <li><b>Fill color</b> — the fill (default orange).</li>
              <li><b>Edge cleanup</b> — auto-removes scanner shadow and the divider/ruled line along the top &amp; bottom; turn it up if a stray edge line remains.</li>
              <li><b>Clear stray bits</b> — removes small disconnected specks and dashed-line remnants hanging around the drawing.</li>
              <li><b>Show original scan</b> — flip back to the raw scan to compare.</li>
              <li><b>Layers</b> — add shared assets (a background, a frame, your signature) that are composited into <b>every</b> image, in the preview and in every export. The canvas is <b>infinite</b>: the export covers everything, so nothing is cut off however far you move a layer. Each new asset goes to the <b>back</b> of the stack; use ▲▼ to restack anything (including Artwork), hide with ◉, drag under Move, resize with the corner handles, and turn an asset with its 90° button. Placement is relative, so one setup fits every scan size.</li>
            </ul>

            <h3>4 · Accept &amp; move on</h3>
            <ul>
              <li><b>Accept</b> <kbd>A</kbd> or a quick <kbd>Space</kbd> tap — marks it done and jumps to the next unfinished one (holding Space still pans).</li>
              <li>Any real output edit, rename, source cut, or shared-layer transform marks the affected image(s) <b>Changed</b> and requires acceptance again. Background checking no longer changes a scan underneath acceptance.</li>
              <li><kbd>S</kbd> / <kbd>D</kbd> (or <kbd>←</kbd> / <kbd>→</kbd>) move between images; <b>Undo</b> <kbd>Z</kbd> or <kbd>⌘Z</kbd> reverses the last edit.</li>
              <li><kbd>Q</kbd> — flip back to the tool you just used. The usual rhythm is Reopen ↔ Erase; Q makes that loop a single key, so your left hand never leaves <kbd>Q W E R / A S D F / Z X</kbd>.</li>
              <li><b>Reprocess</b> <kbd>W</kbd> (or <kbd>N</kbd>) — start over on this image: re-runs the auto-pass with fresh contrast and drops all corrections, <b>keeping your Cut exclusions and erases</b> (handy after a Crop cut or a Cut). One Undo brings your edits back.</li>
            </ul>

            <h3>5 · Download</h3>
            <ul>
              <li><b>Export PNG</b> saves the current one; <b>Export accepted as ZIP</b> saves them all.</li>
              <li><b>Delete exported</b> is receipt-gated: it only removes unchanged images proven to be in the latest ZIP whose file handoff completed. Cancelled or failed exports never create a receipt; retry/resume reuses cached PNGs.</li>
              <li>On a phone, tap <b>⤓</b> (top bar) to view every finished piece and <b>Save</b> them individually or all as a ZIP.</li>
            </ul>

            <p className="modal-foot">
              Everything runs in your browser — your scans never leave your device, and your work is saved locally.
            </p>


            <h3>Auto (experimental)</h3>
            <p className="modal-lead">
              Enter an <b>OpenRouter</b> key to unlock AI features: the <b>OCR tool reads handwriting</b> with a
              vision model, and a ✦ Auto-fix button lets a model drive the editing tools. Your key is stored only
              in this browser and sent directly to OpenRouter.
            </p>
            <div className="agent-settings">
              <label>
                OpenRouter API key
                <input
                  type="password"
                  placeholder="sk-or-…"
                  value={orKey}
                  onChange={(e) => {
                    setOrKey(e.target.value);
                    localStorage.setItem('artboy:or_key', e.target.value);
                  }}
                />
              </label>
              <label>
                Model (vision + tools)
                <input
                  list="or-models"
                  value={orModel}
                  onChange={(e) => {
                    setOrModel(e.target.value);
                    localStorage.setItem('artboy:or_model', e.target.value);
                  }}
                />
                <datalist id="or-models">
                  <option value="anthropic/claude-sonnet-5">Claude Sonnet 5 — frontier, great agentic vision</option>
                  <option value="anthropic/claude-opus-4.8">Claude Opus 4.8 — top-tier (pricier)</option>
                  <option value="openai/gpt-5.4">GPT-5.4 — frontier</option>
                  <option value="openai/gpt-5.4-mini">GPT-5.4 mini — cheap/fast</option>
                  <option value="google/gemini-3.1-pro-preview">Gemini 3.1 Pro — frontier vision</option>
                  <option value="google/gemini-3.5-flash">Gemini 3.5 Flash — fast/cheap</option>
                  <option value="x-ai/grok-4.3">Grok 4.3</option>
                  <option value="qwen/qwen3-vl-235b-a22b-instruct">Qwen3-VL 235B — open frontier</option>
                  <option value="z-ai/glm-5v-turbo">GLM-5V Turbo — open</option>
                  <option value="moonshotai/kimi-k2.6">Kimi K2.6 — open</option>
                  <option value="meta-llama/llama-4-maverick">Llama 4 Maverick — open</option>
                </datalist>
              </label>
            </div>
          </div>
        </div>
      )}

      {(agentRunning || agentLog.length > 0) &&
        (showAgent ? (
          <div className="agent-panel">
            <div className="agent-head">
              <span className="agent-title">✦ Auto-fix{agentRunning ? ' · working…' : ''}</span>
              <div className="agent-btns">
                {agentRunning && (
                  <button className="agent-stop" onClick={stopAuto}>Stop</button>
                )}
                <button className="agent-icon" onClick={() => setShowAgent(false)} aria-label="Minimize" title="Minimize">–</button>
                {!agentRunning && (
                  <button className="agent-icon" onClick={() => setAgentLog([])} aria-label="Close" title="Close">×</button>
                )}
              </div>
            </div>
            <div className="agent-log">
              {agentLog.map((l, i) => (
                <div key={i} className={i === agentLog.length - 1 ? 'cur' : ''}>{l}</div>
              ))}
            </div>
          </div>
        ) : (
          <button className={'agent-chip' + (agentRunning ? ' running' : '')} onClick={() => setShowAgent(true)}>
            ✦ Auto-fix{agentRunning ? ' · working…' : ' · view log'}
          </button>
        ))}
      {boxToolMounted && <BoxRemover open={boxTool} onClose={closeBoxTool} />}
      {bookToolMounted && <BookMode open={bookTool} onClose={closeBookTool} />}
    </div>
  );
}
