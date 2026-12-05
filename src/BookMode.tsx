// Book mode: lay out the NYC Marathon book. Luke picks his runners folder and
// his buildings folder; every page gets its building (course order) and its
// runners (A–Z), arranged as a parade or an overlapping crowd. He reviews the
// whole book as open spreads, nudges anything by hand, and downloads an
// InDesign script that builds the document with linked images.
//
// Everything runs in this browser; drawings are never uploaded. Usage
// telemetry (counts and timings) and Luke's feedback notes go to Umami — see
// lib/book/telemetry.ts.
import { createStore, get as idbGet, set as idbSet } from 'idb-keyval';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import type { AnalyzedAsset } from './lib/book/analyze';
import { analyzeImage } from './lib/book/analyze';
import { toLayoutFile } from './lib/book/exportLayout';
import { buildIndesignScript, indesignScriptFileName } from './lib/book/indesign';
import { IMAGE_RE, displayName, isSpreadName, looksLikeSpread, sortFiles } from './lib/book/names';
import { Planner, buildingSlots, letteringMm, replanPages, stackRunners, type BookPlan } from './lib/book/plan';
import { bookEvent, sendFeedback, type FeedbackResult } from './lib/book/telemetry';
import {
  DEFAULT_SETTINGS,
  OVERLAP_LEVELS,
  crowdMode,
  type BookAsset,
  type BookSettings,
  type BuildingEdit,
  type PageEdit,
  type Placement,
  type PlannedPage,
} from './lib/book/types';
import { LATEST_RELEASE } from './releaseNotes';

type Kind = 'runner' | 'building';

interface UiAsset extends BookAsset {
  thumbUrl: string;
  opaque: boolean;
  empty: boolean;
}

interface FolderState {
  name: string;
  files: Map<string, File>;
  duplicates: string[];
  skipped: number;
}

const STORE_KEY = 'artboy:book:v1';
const analysisStore = createStore('artboy-book', 'analysis');
const THUMB_EDGE: Record<Kind, number> = { runner: 360, building: 900 };

interface Saved {
  settings: BookSettings;
  buildingEdits: Record<string, BuildingEdit>;
  pageEdits: Record<number, PageEdit>;
}

function loadSaved(): Saved {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    if (raw && typeof raw === 'object') {
      return {
        settings: { ...DEFAULT_SETTINGS, ...(raw.settings ?? {}) },
        buildingEdits: raw.buildingEdits ?? {},
        pageEdits: raw.pageEdits ?? {},
      };
    }
  } catch {
    /* fall through */
  }
  return { settings: { ...DEFAULT_SETTINGS }, buildingEdits: {}, pageEdits: {} };
}

function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

const fmt = (v: number, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : '–');
const plural = (n: number, one: string, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;

function folderFromFiles(files: File[]): FolderState {
  const named = new Map<string, File>();
  let skipped = 0;
  let name = '';
  const names: string[] = [];
  for (const f of files) {
    const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || '';
    if (!name && rel.includes('/')) name = rel.split('/')[0];
    if (f.name.startsWith('.') || !IMAGE_RE.test(f.name) || /\.(tiff?|psd)$/i.test(f.name)) {
      if (!f.name.startsWith('.')) skipped++;
      continue;
    }
    names.push(f.name);
    if (!named.has(f.name.toLowerCase())) named.set(f.name.toLowerCase(), f);
  }
  const { sorted, duplicates } = sortFiles(names);
  const map = new Map<string, File>();
  for (const n of sorted) map.set(n, named.get(n.toLowerCase())!);
  return { name: name || 'selected files', files: map, duplicates, skipped };
}

// ---------------------------------------------------------------------------
// Analysis pool

type Job = { key: string; kind: Kind; file: File };
type AnalyzeResult = { ok: true; result: AnalyzedAsset } | { ok: false; error: string };

function useAnalyzer() {
  const workers = useRef<{ w: Worker; busy: boolean }[] | null>(null);
  const inflight = useRef(new Map<number, (r: AnalyzeResult) => void>());
  const nextId = useRef(1);
  const ensure = useCallback(() => {
    if (workers.current) return workers.current;
    workers.current = [];
    if (typeof OffscreenCanvas === 'undefined') return workers.current;
    const n = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
    for (let i = 0; i < n; i++) {
      const w = new Worker(new URL('./lib/book/analyzeWorker.ts', import.meta.url), { type: 'module' });
      w.onmessage = (e: MessageEvent<{ id: number; ok: boolean; result?: AnalyzedAsset; error?: string }>) => {
        const cb = inflight.current.get(e.data.id);
        inflight.current.delete(e.data.id);
        cb?.(e.data.ok ? { ok: true, result: e.data.result! } : { ok: false, error: e.data.error || 'error' });
      };
      workers.current.push({ w, busy: false });
    }
    return workers.current;
  }, []);
  useEffect(() => () => workers.current?.forEach((x) => x.w.terminate()), []);
  const run = useCallback(
    async (jobs: Job[], onEach: (job: Job, r: AnalyzeResult) => void, cancelled: () => boolean) => {
      const pool = ensure();
      let i = 0;
      const lane = async (worker: { w: Worker; busy: boolean } | null) => {
        while (i < jobs.length && !cancelled()) {
          const job = jobs[i++];
          const cacheKey = `${job.kind}|${job.file.name}|${job.file.size}|${job.file.lastModified}`;
          let r: AnalyzeResult | undefined;
          try {
            const hit = (await idbGet(cacheKey, analysisStore)) as AnalyzedAsset | undefined;
            if (hit) r = { ok: true, result: hit };
          } catch {
            /* cache unavailable */
          }
          if (!r) {
            if (worker) {
              const id = nextId.current++;
              r = await new Promise<AnalyzeResult>((res) => {
                inflight.current.set(id, res);
                worker.w.postMessage({ id, blob: job.file, thumbEdge: THUMB_EDGE[job.kind] });
              });
            } else {
              try {
                r = { ok: true, result: await analyzeImage(job.file, THUMB_EDGE[job.kind]) };
              } catch (err) {
                r = { ok: false, error: (err as Error).message };
              }
            }
            if (r.ok) void idbSet(cacheKey, r.result, analysisStore).catch(() => {});
          }
          onEach(job, r);
        }
      };
      await Promise.all(pool.length ? pool.map((w) => lane(w)) : [lane(null)]);
    },
    [ensure],
  );
  return run;
}

// ---------------------------------------------------------------------------
// Page rendering

interface SpreadData {
  left: PlannedPage | null;
  right: PlannedPage | null;
  leftNo: number;
}

function spreadsOf(plan: BookPlan | null, firstPage: number): SpreadData[] {
  if (!plan || !plan.pages.length) return [];
  const byNo = new Map(plan.pages.map((p) => [p.number, p]));
  const last = plan.pages[plan.pages.length - 1].number;
  const out: SpreadData[] = [];
  const start = firstPage % 2 === 0 ? firstPage : firstPage - 1;
  for (let n = start; n <= last; n += 2) out.push({ left: byNo.get(n) ?? null, right: byNo.get(n + 1) ?? null, leftNo: n });
  return out;
}

/** The spread's building frame (lives on the left page for two-page buildings). */
function unitBuilding(page: PlannedPage, byNo: Map<number, PlannedPage>): Placement | null {
  if (page.kind === 'spread-right') return byNo.get(page.number - 1)?.placements.find((p) => p.kind === 'building') ?? null;
  return page.placements.find((p) => p.kind === 'building') ?? null;
}

const SpreadView = memo(function SpreadView({
  spread,
  ppi,
  assets,
  s,
  interactive,
  drag,
  onPointerDown,
}: {
  spread: SpreadData;
  ppi: number;
  assets: Map<string, UiAsset>;
  s: BookSettings;
  interactive?: boolean;
  drag?: { page: number; id: string; x: number; y: number; legal: boolean } | null;
  onPointerDown?: (e: RPointerEvent, page: PlannedPage, pl: Placement) => void;
}) {
  const W = s.pageW * ppi;
  const H = s.pageH * ppi;
  const pages: [PlannedPage | null, number, number][] = [
    [spread.left, 0, spread.leftNo],
    [spread.right, W, spread.leftNo + 1],
  ];
  return (
    <div className={'book-spread' + (interactive ? ' interactive' : '')} style={{ width: 2 * W, height: H }}>
      {pages.map(([page, ox, no]) => (
        <div
          key={no}
          className={'book-page ' + (no % 2 === 0 ? 'left' : 'right') + (page ? '' : ' blank')}
          style={{ left: ox, width: W, height: H }}
        >
          {interactive && (
            <div
              className="book-live"
              style={{ left: s.margin * ppi, top: s.margin * ppi, width: (s.pageW - 2 * s.margin) * ppi, height: (s.pageH - 2 * s.margin) * ppi }}
            />
          )}
          {!page && <span className="book-page-note">{no < s.firstPage ? 'Your front matter' : ''}</span>}
        </div>
      ))}
      {pages.map(([page, ox]) =>
        page?.placements.map((pl) => {
          const a = assets.get(`${pl.kind}:${pl.id}`);
          if (!a) return null;
          const dragging = drag && drag.page === page.number && drag.id === pl.id && pl.kind === 'runner';
          const x = dragging ? drag.x : pl.x;
          const y = dragging ? drag.y : pl.y;
          return (
            <img
              key={`${page.number}:${pl.kind}:${pl.id}`}
              src={a.thumbUrl}
              alt={displayName(a.file)}
              title={interactive ? displayName(a.file) : undefined}
              draggable={false}
              loading={interactive ? 'eager' : 'lazy'}
              decoding="async"
              className={
                'book-item ' +
                pl.kind +
                (dragging ? (drag.legal ? ' dragging' : ' dragging bad') : '') +
                (interactive && pl.kind === 'runner' ? ' grab' : '')
              }
              style={{ left: ox + x * ppi, top: y * ppi, width: pl.w * ppi, height: pl.h * ppi }}
              onPointerDown={interactive && pl.kind === 'runner' && onPointerDown ? (e) => onPointerDown(e, page, pl) : undefined}
            />
          );
        }),
      )}
      <div className="book-gutter" style={{ left: W - 0.5 }} />
    </div>
  );
});

function pageFlags(p: PlannedPage | null): string[] {
  if (!p) return [];
  const f: string[] = [];
  if (p.failed) f.push("Runners don't fit");
  else if (p.tooSmall) f.push('Lettering too small');
  else if (p.shrunk) f.push('Runners smaller here');
  if (p.manual) f.push('Hand-placed');
  return f;
}

function pageLabel(p: PlannedPage | null, no: number, s: BookSettings): string {
  if (!p) return no < s.firstPage ? `p${no} · front matter` : `p${no}`;
  const kind =
    p.kind === 'plain'
      ? p.plainReason === 'spread-alignment'
        ? 'no building (lines up the next spread)'
        : 'no building'
      : p.kind === 'building'
        ? displayName(p.building!)
        : `${displayName(p.building!)} (spread)`;
  return `p${p.number} · ${kind}`;
}

// ---------------------------------------------------------------------------

export function BookMode({ open, onClose }: { open: boolean; onClose: () => void }) {
  const saved = useMemo(loadSaved, []);
  const [settings, setSettings] = useState<BookSettings>(saved.settings);
  const [buildingEdits, setBuildingEdits] = useState<Record<string, BuildingEdit>>(saved.buildingEdits);
  const [pageEdits, setPageEdits] = useState<Record<number, PageEdit>>(saved.pageEdits);
  const [folders, setFolders] = useState<Record<Kind, FolderState | null>>({ runner: null, building: null });
  const [assets, setAssets] = useState<Map<string, UiAsset>>(new Map());
  const [failures, setFailures] = useState<string[]>([]);
  const [analysisByKind, setAnalysisByKind] = useState<Record<Kind, { done: number; total: number } | null>>({ runner: null, building: null });
  const analysis = useMemo(() => {
    const a = [analysisByKind.runner, analysisByKind.building].filter((x): x is { done: number; total: number } => !!x);
    return a.length ? { done: a.reduce((t, x) => t + x.done, 0), total: a.reduce((t, x) => t + x.total, 0) } : null;
  }, [analysisByKind]);
  const [plan, setPlan] = useState<BookPlan | null>(null);
  const [planning, setPlanning] = useState<{ done: number; total: number; phase: string } | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null); // left page number of the open spread
  const [drag, setDrag] = useState<{ page: number; id: string; x: number; y: number; legal: boolean } | null>(null);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [exportedAt, setExportedAt] = useState<number | null>(null);
  const analyze = useAnalyzer();
  const runToken = useRef<Record<Kind, number>>({ runner: 0, building: 0 });
  const planWorker = useRef<Worker | null>(null);
  const planId = useRef(0);
  const openedOnce = useRef(false);
  const pageEditsRef = useRef(pageEdits);
  pageEditsRef.current = pageEdits;

  useEffect(() => {
    if (open && !openedOnce.current) {
      openedOnce.current = true;
      bookEvent('open', {});
    }
  }, [open]);

  useEffect(() => {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({ settings, buildingEdits, pageEdits }));
    } catch {
      /* storage full */
    }
  }, [settings, buildingEdits, pageEdits]);

  // --- Loading folders -------------------------------------------------------
  const loadFolder = useCallback(
    async (kind: Kind, files: File[]) => {
      const folder = folderFromFiles(files);
      if (!folder.files.size) {
        setFolders((f) => ({ ...f, [kind]: { ...folder } }));
        return;
      }
      setFolders((f) => ({ ...f, [kind]: folder }));
      setPlan(null);
      const token = ++runToken.current[kind];
      const t0 = Date.now();
      // Drop previous assets of this kind.
      setAssets((prev) => {
        const next = new Map(prev);
        for (const [k, a] of prev) if (a.kind === kind) {
          URL.revokeObjectURL(a.thumbUrl);
          next.delete(k);
        }
        return next;
      });
      setFailures((f) => f.filter((x) => !x.startsWith(kind + ':')));
      const jobs: Job[] = [...folder.files.entries()].map(([name, file]) => ({ key: `${kind}:${name}`, kind, file }));
      setAnalysisByKind((a) => ({ ...a, [kind]: { done: 0, total: jobs.length } }));
      let done = 0;
      const batch: UiAsset[] = [];
      const fails: string[] = [];
      let flushAt = 0;
      const flush = () => {
        const items = batch.splice(0);
        if (items.length) setAssets((prev) => {
          const next = new Map(prev);
          for (const a of items) next.set(`${a.kind}:${a.id}`, a);
          return next;
        });
        setAnalysisByKind((a) => ({ ...a, [kind]: { done, total: jobs.length } }));
      };
      await analyze(
        jobs,
        (job, r) => {
          done++;
          if (r.ok && !r.result.empty) {
            const a = r.result;
            batch.push({
              id: job.file.name,
              file: job.file.name,
              kind,
              srcW: a.srcW,
              srcH: a.srcH,
              trim: a.trim,
              cov: a.cov,
              covW: a.covW,
              covH: a.covH,
              thumbUrl: URL.createObjectURL(a.thumb),
              opaque: a.opaque,
              empty: a.empty,
            });
          } else fails.push(`${kind}:${job.file.name}`);
          if (Date.now() - flushAt > 250) {
            flushAt = Date.now();
            flush();
          }
        },
        () => token !== runToken.current[kind],
      );
      if (token !== runToken.current[kind]) return;
      flush();
      setFailures((f) => [...f, ...fails]);
      setAnalysisByKind((a) => ({ ...a, [kind]: null }));
      bookEvent('load', {
        kind,
        files: folder.files.size,
        failed: fails.length,
        dupes: folder.duplicates.length,
        skipped: folder.skipped,
        ms: Date.now() - t0,
      });
    },
    [analyze],
  );

  // --- Ordered assets ---------------------------------------------------------
  const runners = useMemo(() => {
    const f = folders.runner;
    if (!f) return [];
    return [...f.files.keys()].map((n) => assets.get(`runner:${n}`)).filter((a): a is UiAsset => !!a);
  }, [assets, folders.runner]);
  const buildings = useMemo(() => {
    const f = folders.building;
    if (!f) return [];
    return [...f.files.keys()].map((n) => assets.get(`building:${n}`)).filter((a): a is UiAsset => !!a);
  }, [assets, folders.building]);
  const ready = !analysis && runners.length + buildings.length > 0;

  // --- Planning (worker) ---------------------------------------------------------
  useEffect(() => {
    if (typeof Worker === 'undefined') return;
    const w = new Worker(new URL('./lib/book/planWorker.ts', import.meta.url), { type: 'module' });
    planWorker.current = w;
    return () => w.terminate();
  }, []);

  const stripAsset = (a: UiAsset): BookAsset => ({
    id: a.id,
    file: a.file,
    kind: a.kind,
    srcW: a.srcW,
    srcH: a.srcH,
    trim: a.trim,
    cov: a.cov,
    covW: a.covW,
    covH: a.covH,
  });

  // Send assets to the worker whenever the set changes.
  const assetsVersion = useRef(0);
  useEffect(() => {
    if (!ready || !planWorker.current) return;
    assetsVersion.current++;
    planWorker.current.postMessage({ type: 'assets', runners: runners.map(stripAsset), buildings: buildings.map(stripAsset) });
  }, [ready, runners, buildings]);

  const requestPlan = useCallback(
    (reason: string) => {
      const w = planWorker.current;
      if (!w || !ready) return;
      const id = ++planId.current;
      const t0 = Date.now();
      setPlanning({ done: 0, total: 1, phase: 'Starting' });
      setPlanError(null);
      w.onmessage = (e: MessageEvent) => {
        const m = e.data;
        if (m.id !== planId.current) return;
        if (m.type === 'progress') setPlanning({ done: m.done, total: m.total, phase: m.phase });
        else if (m.type === 'done') {
          const p = m.plan as BookPlan;
          setPlan(p);
          setPlanning(null);
          bookEvent('plan', {
            reason,
            runners: runners.length,
            buildings: buildings.length,
            pages: p.stats.pages,
            plain: p.stats.plainPages,
            align: p.stats.alignmentPages,
            spreads: p.stats.spreads,
            shrunk: p.stats.shrunk,
            small: p.stats.tooSmall,
            failed: p.stats.failed,
            frozen: p.stats.frozen,
            runnerIn: p.runnerHeightIn,
            letterMm: p.letteringMm,
            auto: p.autoScale,
            ms: Date.now() - t0,
          });
        } else if (m.type === 'error') {
          setPlanning(null);
          setPlanError(m.error);
          bookEvent('plan-error', { message: String(m.error).slice(0, 200) });
        }
      };
      w.postMessage({ type: 'plan', id, settings, buildingEdits, pageEdits: pageEditsRef.current });
    },
    // pageEdits deliberately excluded: hand edits patch the plan locally.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ready, settings, buildingEdits, runners.length, buildings.length],
  );

  // Re-plan when inputs or settings change (debounced).
  const planReason = useRef('load');
  useEffect(() => {
    if (!ready) return;
    const t = setTimeout(() => requestPlan(planReason.current), 350);
    return () => clearTimeout(t);
  }, [ready, requestPlan]);

  // Sliders fire on every step; report each setting once it has settled.
  const settingTimers = useRef(new Map<string, number>());
  const updateSettings = useCallback((patch: Partial<BookSettings>) => {
    planReason.current = 'settings';
    setSettings((s) => ({ ...s, ...patch }));
    for (const [k, v] of Object.entries(patch)) {
      window.clearTimeout(settingTimers.current.get(k));
      settingTimers.current.set(
        k,
        window.setTimeout(() => bookEvent('setting', { key: k, value: v == null ? 'auto' : String(v) }), 1500),
      );
    }
  }, []);

  // --- Derived ---------------------------------------------------------------------
  const spreads = useMemo(() => spreadsOf(plan, settings.firstPage), [plan, settings.firstPage]);
  const byNo = useMemo(() => new Map((plan?.pages ?? []).map((p) => [p.number, p])), [plan]);
  const planner = useMemo(
    () =>
      ready
        ? new Planner({ runners: runners.map(stripAsset), buildings: buildings.map(stripAsset), settings, buildingEdits, pageEdits })
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ready, runners, buildings, settings, buildingEdits],
  );
  const flagged = useMemo(() => (plan?.pages ?? []).filter((p) => p.failed || p.tooSmall || p.shrunk), [plan]);
  const slots = useMemo(() => buildingSlots(buildings, buildingEdits), [buildings, buildingEdits]);
  const opaqueCount = useMemo(() => [...assets.values()].filter((a) => a.opaque).length, [assets]);
  const medianRunnerH = useMemo(() => {
    const hs = runners.map((r) => r.trim.h).sort((a, b) => a - b);
    return hs.length ? hs[Math.floor(hs.length / 2)] : 0;
  }, [runners]);

  // --- Page edits ---------------------------------------------------------------------
  const unitPages = useCallback(
    (page: PlannedPage): PlannedPage[] => {
      if (page.kind === 'spread-left') return [page, byNo.get(page.number + 1)!].filter(Boolean);
      if (page.kind === 'spread-right') return [byNo.get(page.number - 1)!, page].filter(Boolean);
      return [page];
    },
    [byNo],
  );

  const patchPlan = useCallback((pages: PlannedPage[]) => {
    setPlan((p) => {
      if (!p) return p;
      const repl = new Map(pages.map((x) => [x.number, x]));
      const next = p.pages.map((x) => repl.get(x.number) ?? x);
      return {
        ...p,
        pages: next,
        stats: {
          ...p.stats,
          shrunk: next.filter((x) => x.shrunk).length,
          tooSmall: next.filter((x) => x.tooSmall).length,
          failed: next.filter((x) => x.failed).length,
          frozen: next.filter((x) => x.manual).length,
        },
      };
    });
  }, []);

  const freeze = useCallback((pages: PlannedPage[]) => {
    setPageEdits((e) => {
      const next = { ...e };
      for (const p of pages)
        next[p.number] = {
          ...next[p.number],
          frozen: { building: p.building, runners: p.runners.slice(), placements: p.placements.map((x) => ({ ...x })), scale: p.scale },
        };
      return next;
    });
    patchPlan(pages.map((p) => ({ ...p, manual: true })));
  }, [patchPlan]);

  const reroll = useCallback(
    (page: PlannedPage) => {
      if (!plan || !ready) return;
      const unit = unitPages(page);
      const first = unit[0].number;
      const nextSeed = (pageEdits[first]?.seed ?? 0) + 1;
      const edits = { ...pageEdits };
      for (const p of unit) edits[p.number] = { ...edits[p.number], frozen: undefined };
      edits[first] = { ...edits[first], seed: nextSeed };
      setPageEdits(edits);
      const pages = replanPages(
        { runners: runners.map(stripAsset), buildings: buildings.map(stripAsset), settings, buildingEdits, pageEdits: edits },
        plan,
        unit.map((p) => p.number),
      );
      patchPlan(pages);
      bookEvent('reroll', { page: page.number, seed: nextSeed, kind: page.kind });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [plan, ready, unitPages, pageEdits, runners, buildings, settings, buildingEdits, patchPlan],
  );

  const unlock = useCallback(
    (page: PlannedPage) => {
      if (!plan) return;
      const unit = unitPages(page);
      const edits = { ...pageEdits };
      for (const p of unit) edits[p.number] = { ...edits[p.number], frozen: undefined };
      setPageEdits(edits);
      const pages = replanPages(
        { runners: runners.map(stripAsset), buildings: buildings.map(stripAsset), settings, buildingEdits, pageEdits: edits },
        plan,
        unit.map((p) => p.number),
      );
      patchPlan(pages);
      bookEvent('unlock', { page: page.number });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [plan, unitPages, pageEdits, runners, buildings, settings, buildingEdits, patchPlan],
  );

  const toggleSpread = useCallback((buildingId: string, spread: boolean) => {
    planReason.current = 'building';
    setBuildingEdits((e) => ({ ...e, [buildingId]: { ...e[buildingId], spread } }));
    bookEvent('building', { action: spread ? 'make-spread' : 'make-single' });
  }, []);

  const flipSide = useCallback(
    (page: PlannedPage) => {
      const frame = page.placements.find((p) => p.kind === 'building');
      if (!frame || !page.building || !plan) return;
      const nowLeft = frame.x <= settings.margin + 1e-6;
      const side: 'left' | 'right' = nowLeft ? 'right' : 'left';
      const be = { ...buildingEdits, [page.building]: { ...buildingEdits[page.building], side } };
      setPageEdits((e) => ({ ...e, [page.number]: { ...e[page.number], frozen: undefined } }));
      setBuildingEdits(be);
      planReason.current = 'building';
      bookEvent('building', { action: 'flip-side', to: side });
    },
    [plan, settings.margin, buildingEdits],
  );

  // --- Drag a runner ------------------------------------------------------------------
  const dragState = useRef<{
    page: PlannedPage;
    pl: Placement;
    startX: number;
    startY: number;
    ppi: number;
    pointer: number;
    x: number;
    y: number;
    legal: boolean;
  } | null>(null);

  const legalWith = useCallback(
    (page: PlannedPage, id: string, x: number, y: number): boolean => {
      if (!planner) return true;
      const moved: PlannedPage = { ...page, placements: page.placements.map((p) => (p.kind === 'runner' && p.id === id ? { ...p, x, y } : p)) };
      return planner.checkPage(moved, unitBuilding(page, byNo));
    },
    [planner, byNo],
  );

  const detailPpi = useDetailPpi(settings, selected != null);

  const onPointerDown = useCallback(
    (e: RPointerEvent, page: PlannedPage, pl: Placement) => {
      e.preventDefault();
      (e.target as Element).setPointerCapture(e.pointerId);
      dragState.current = { page, pl, startX: e.clientX, startY: e.clientY, ppi: detailPpi, pointer: e.pointerId, x: pl.x, y: pl.y, legal: true };
      setDrag({ page: page.number, id: pl.id, x: pl.x, y: pl.y, legal: true });
    },
    [detailPpi],
  );

  useEffect(() => {
    if (!drag) return;
    const move = (e: PointerEvent) => {
      const d = dragState.current;
      if (!d || e.pointerId !== d.pointer || !planner) return;
      const s = settings;
      let x = d.pl.x + (e.clientX - d.startX) / d.ppi;
      let y = d.pl.y + (e.clientY - d.startY) / d.ppi;
      x = Math.min(Math.max(x, s.margin), s.pageW - s.margin - d.pl.w);
      y = Math.min(Math.max(y, s.margin), s.pageH - s.margin - d.pl.h);
      x = planner.snap(x);
      y = planner.snap(y);
      const legal = legalWith(d.page, d.pl.id, x, y);
      d.x = x;
      d.y = y;
      d.legal = legal;
      setDrag({ page: d.page.number, id: d.pl.id, x, y, legal });
    };
    const up = (e: PointerEvent) => {
      const d = dragState.current;
      if (!d || e.pointerId !== d.pointer) return;
      dragState.current = null;
      setDrag(null);
      const moved = Math.abs(d.x - d.pl.x) + Math.abs(d.y - d.pl.y) > 1e-6;
      if (!moved) return;
      if (!d.legal) {
        bookEvent('drag-rejected', { page: d.page.number });
        return;
      }
      const page: PlannedPage = {
        ...d.page,
        placements: d.page.placements.map((p) => (p.kind === 'runner' && p.id === d.pl.id ? { ...p, x: d.x, y: d.y } : p)),
      };
      if (crowdMode(settings)) page.placements = stackRunners(page.placements);
      const unit = unitPages(d.page).map((p) => (p.number === page.number ? page : p));
      freeze(unit);
      bookEvent('drag', { page: page.number, dx: d.x - d.pl.x, dy: d.y - d.pl.y, kind: page.kind });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  }, [drag != null, planner, settings, legalWith, unitPages, freeze]); // eslint-disable-line react-hooks/exhaustive-deps

  // --- Export -----------------------------------------------------------------------
  const exportScript = useCallback(() => {
    if (!plan) return;
    const layout = toLayoutFile(plan, assets, settings, {
      runners: folders.runner?.name ?? 'runners',
      buildings: folders.building?.name ?? 'buildings',
    });
    const script = buildIndesignScript(layout);
    download(new Blob([script], { type: 'application/javascript' }), indesignScriptFileName());
    setExportedAt(Date.now());
    setShowHelp(true);
    bookEvent('export', {
      pages: layout.totalPages,
      runners: runners.length,
      buildings: buildings.length,
      frozen: plan.stats.frozen,
      flagged: flagged.length,
      kb: Math.round(script.length / 1024),
    });
  }, [plan, assets, settings, folders, runners.length, buildings.length, flagged.length]);

  const exportJson = useCallback(() => {
    if (!plan) return;
    const layout = toLayoutFile(plan, assets, settings, {
      runners: folders.runner?.name ?? 'runners',
      buildings: folders.building?.name ?? 'buildings',
    });
    download(new Blob([JSON.stringify(layout, null, 1)], { type: 'application/json' }), 'marathon-book-layout.json');
    bookEvent('export-json', { pages: layout.totalPages });
  }, [plan, assets, settings, folders]);

  // --- Keyboard / drops isolation ----------------------------------------------------
  const selIndex = selected == null ? -1 : spreads.findIndex((s) => s.leftNo === selected);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing = !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
      e.stopImmediatePropagation();
      if (typing && e.key !== 'Escape') return;
      if (e.key === 'Escape') {
        if (feedbackOpen) setFeedbackOpen(false);
        else if (selected != null) setSelected(null);
        else onClose();
      } else if (selected != null && e.key === 'ArrowRight' && selIndex < spreads.length - 1) setSelected(spreads[selIndex + 1].leftNo);
      else if (selected != null && e.key === 'ArrowLeft' && selIndex > 0) setSelected(spreads[selIndex - 1].leftNo);
      else return;
      e.preventDefault();
    };
    const swallow = (e: KeyboardEvent) => e.stopImmediatePropagation();
    const dropGuard = (e: DragEvent) => {
      // Drops belong to Book mode while it's open; only its drop zones accept them.
      e.stopImmediatePropagation();
      if (!(e.target as HTMLElement | null)?.closest?.('[data-book-drop]')) e.preventDefault();
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('keyup', swallow, true);
    window.addEventListener('dragover', dropGuard, true);
    window.addEventListener('drop', dropGuard, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('keyup', swallow, true);
      window.removeEventListener('dragover', dropGuard, true);
      window.removeEventListener('drop', dropGuard, true);
    };
  }, [open, selected, selIndex, spreads, feedbackOpen, onClose]);

  useEffect(() => {
    if (selected != null) bookEvent('view-spread', { page: selected });
  }, [selected]);

  // --- Feedback context -------------------------------------------------------------
  const feedbackContext = useCallback(
    (includeSpread: boolean) => {
      const sp = selIndex >= 0 ? spreads[selIndex] : null;
      const r4 = (v: number) => Math.round(v * 100) / 100;
      return {
        release: LATEST_RELEASE.id,
        ua: navigator.userAgent.slice(0, 160),
        viewport: `${innerWidth}x${innerHeight}`,
        counts: { runners: runners.length, buildings: buildings.length, failed: failures.length, opaque: opaqueCount },
        settings,
        stats: plan?.stats,
        runnerIn: plan ? r4(plan.runnerHeightIn) : null,
        letterMm: plan ? r4(plan.letteringMm) : null,
        spread:
          includeSpread && sp
            ? [sp.left, sp.right].filter(Boolean).map((p) => ({
                n: p!.number,
                k: p!.kind,
                b: p!.building,
                sc: Math.round(p!.scale * 1e5) / 1e5,
                f: pageFlags(p).join('|') || undefined,
                seed: p!.seed,
                pl: p!.placements.map((x) => [x.kind[0], x.id, r4(x.x), r4(x.y), r4(x.w), r4(x.h)]),
              }))
            : null,
      };
    },
    [selIndex, spreads, runners.length, buildings.length, failures.length, opaqueCount, settings, plan],
  );

  // --- Render -----------------------------------------------------------------------
  const selSpread = selIndex >= 0 ? spreads[selIndex] : null;
  const runnerSizeIn = plan ? plan.runnerHeightIn : 0;
  const lettering = plan ? plan.letteringMm : 0;
  const scaleForLettering = (mm: number) => (medianRunnerH ? mm / (25.4 * settings.captionFraction * medianRunnerH) : null);
  const manualLettering = settings.runnerScale != null && medianRunnerH ? letteringMm(medianRunnerH, settings.runnerScale, settings) : null;

  const folderPicker = (kind: Kind) => {
    const f = folders[kind];
    const label = kind === 'runner' ? 'Runners' : 'Buildings';
    const count = kind === 'runner' ? runners.length : buildings.length;
    const list = kind === 'runner' ? runners : buildings;
    return (
      <section
        className="book-folder"
        data-book-drop={kind}
        onDragOver={(e) => {
          e.preventDefault();
          e.currentTarget.classList.add('over');
        }}
        onDragLeave={(e) => e.currentTarget.classList.remove('over')}
        onDrop={(e) => {
          e.preventDefault();
          e.currentTarget.classList.remove('over');
          void filesFromDrop(e.dataTransfer).then((files) => loadFolder(kind, files));
        }}
      >
        <div className="book-folder-head">
          <strong>{label}</strong>
          <label className="boxr-btn">
            {f ? 'Change folder' : 'Choose folder'}
            <input
              type="file"
              multiple
              hidden
              {...({ webkitdirectory: '' } as Record<string, string>)}
              onChange={(e) => {
                void loadFolder(kind, Array.from(e.target.files ?? []));
                e.target.value = '';
              }}
            />
          </label>
        </div>
        {!f ? (
          <p className="book-muted">
            {kind === 'runner'
              ? 'The folder of runner PNGs. They go in A–Z order by file name.'
              : 'The folder of building PNGs. File names set the course order (e.g. "001 …", "002 …"). Put "spread" in a name to make it span two pages.'}{' '}
            You can also drop the folder here.
          </p>
        ) : (
          <div className="book-folder-info">
            <span>
              <b>{plural(count, kind === 'runner' ? 'runner' : 'building')}</b> from “{f.name}”
            </span>
            {list.length > 1 && (
              <span className="book-muted" title="First and last in order">
                {displayName(list[0].file)} … {displayName(list[list.length - 1].file)}
              </span>
            )}
            {kind === 'building' && slots.length > 0 && (
              <span className="book-muted">{plural(slots.filter((s) => s.spread).length, 'two-page spread')}</span>
            )}
            {f.duplicates.length > 0 && <span className="book-warn">{plural(f.duplicates.length, 'duplicate name')} skipped</span>}
            {f.skipped > 0 && <span className="book-warn">{plural(f.skipped, 'file')} skipped (not PNG/JPG/WebP)</span>}
            {failures.filter((x) => x.startsWith(kind + ':')).length > 0 && (
              <span className="book-warn">
                {plural(failures.filter((x) => x.startsWith(kind + ':')).length, 'image')} couldn't be read or looked empty
              </span>
            )}
          </div>
        )}
      </section>
    );
  };

  return (
    <div className="boxr-scrim book-scrim" hidden={!open}>
      <section className="book" role="dialog" aria-modal="true" aria-labelledby="book-title">
        <header className="boxr-head book-head">
          <div>
            <h2 id="book-title">Book layout</h2>
            <p>
              Every page gets its building in course order and its runners A–Z. Keep runners apart or overlap them into crowds. Check the
              spreads, move anything by hand, then download the InDesign script. Nothing is uploaded.
            </p>
          </div>
          <button className="boxr-btn book-feedback-btn" onClick={() => setFeedbackOpen(true)}>
            Send feedback
          </button>
          <button className="modal-close" onClick={onClose} aria-label="Close book layout">
            ×
          </button>
        </header>

        <div className="book-body">
          <aside className="book-side">
            {folderPicker('runner')}
            {folderPicker('building')}

            {analysis && (
              <div className="book-progress" aria-live="polite">
                <div className="boxr-meter" style={{ ['--p' as string]: `${Math.round((analysis.done / Math.max(1, analysis.total)) * 100)}%` }} />
                <span>
                  Reading drawings… <b>{analysis.done}</b> of {analysis.total}
                </span>
              </div>
            )}
            {opaqueCount > 0 && (
              <p className="book-warn">
                {plural(opaqueCount, 'drawing has', 'drawings have')} no transparent background. The layout treats white as empty, but
                InDesign will show a white box behind them.
              </p>
            )}

            {plan && (
              <section className="book-summary">
                <div className="book-stat">
                  <b>{plan.stats.pages}</b>
                  <span>
                    pages ({settings.firstPage}–{settings.firstPage + plan.stats.pages - 1})
                  </span>
                </div>
                <div className="book-stat">
                  <b>{fmt(runnerSizeIn)} in</b>
                  <span>typical runner height</span>
                </div>
                <div className={'book-stat' + (lettering < settings.minLetteringMm ? ' warn' : '')}>
                  <b>≈{fmt(lettering)} mm</b>
                  <span>name lettering{lettering >= 3 ? ' · very legible' : lettering >= settings.minLetteringMm ? ' · legible' : ' · too small'}</span>
                </div>
                <p className="book-muted">
                  {plural(plan.stats.buildingPages, 'page')} with a building ({settings.perBuildingPage} runners each),{' '}
                  {plural(plan.stats.plainPages, 'page')} without ({settings.perPlainPage} each)
                  {plan.stats.alignmentPages > 0 && <>, {plural(plan.stats.alignmentPages, 'of them', 'of them')} to line up a spread</>}.{' '}
                  {plural(plan.stats.spreads, 'spread')}.
                </p>
                {flagged.length > 0 && (
                  <div className="book-flags">
                    <b>{plural(flagged.length, 'page needs', 'pages need')} a look</b>
                    <div>
                      {flagged.slice(0, 40).map((p) => (
                        <button
                          key={p.number}
                          className={'book-chip' + (p.failed || p.tooSmall ? ' bad' : '')}
                          title={pageFlags(p).join(', ')}
                          onClick={() => setSelected(p.number % 2 === 0 ? p.number : p.number - 1)}
                        >
                          p{p.number}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </section>
            )}

            <details className="book-settings" open={!!plan}>
              <summary>Settings</summary>
              <label className="book-field">
                <span>Runner size</span>
                <select
                  value={settings.runnerScale == null ? 'auto' : 'manual'}
                  onChange={(e) =>
                    updateSettings({ runnerScale: e.target.value === 'auto' ? null : plan?.scale ?? scaleForLettering(3) })
                  }
                >
                  <option value="auto">Automatic (as big as fits)</option>
                  <option value="manual">Set lettering size</option>
                </select>
              </label>
              {settings.runnerScale != null && medianRunnerH > 0 && (
                <label className="book-field">
                  <span>Lettering ≈ {fmt(manualLettering ?? 0)} mm · runners ≈ {fmt(medianRunnerH * settings.runnerScale)} in</span>
                  <input
                    type="range"
                    min={1.8}
                    max={5}
                    step={0.1}
                    value={manualLettering ?? 3}
                    onChange={(e) => updateSettings({ runnerScale: scaleForLettering(parseFloat(e.target.value)) })}
                  />
                </label>
              )}
              <div className="book-row">
                <label className="book-field">
                  <span>Runners per page with a building</span>
                  <input
                    type="number"
                    min={1}
                    value={settings.perBuildingPage}
                    onChange={(e) => updateSettings({ perBuildingPage: Math.max(1, parseInt(e.target.value) || 5) })}
                  />
                </label>
                <label className="book-field">
                  <span>…without a building</span>
                  <input
                    type="number"
                    min={1}
                    value={settings.perPlainPage}
                    onChange={(e) => updateSettings({ perPlainPage: Math.max(1, parseInt(e.target.value) || 6) })}
                  />
                </label>
              </div>
              <label className="book-field">
                <span>Building size (largest, share of page height): {Math.round(settings.buildingMaxH * 100)}%</span>
                <input
                  type="range"
                  min={0.3}
                  max={0.7}
                  step={0.02}
                  value={settings.buildingMaxH}
                  onChange={(e) => updateSettings({ buildingMaxH: parseFloat(e.target.value), buildingMinH: Math.min(settings.buildingMinH, parseFloat(e.target.value)) })}
                />
              </label>
              <label className="book-field">
                <span>Spread building height (largest): {Math.round(settings.spreadMaxH * 100)}%</span>
                <input
                  type="range"
                  min={0.25}
                  max={0.75}
                  step={0.02}
                  value={settings.spreadMaxH}
                  onChange={(e) => updateSettings({ spreadMaxH: parseFloat(e.target.value), spreadMinH: Math.min(settings.spreadMinH, parseFloat(e.target.value)) })}
                />
              </label>
              <label className="book-field">
                <span>Building position</span>
                <select value={settings.buildingSide} onChange={(e) => updateSettings({ buildingSide: e.target.value as BookSettings['buildingSide'] })}>
                  <option value="outer">Outside edge (left on left pages, right on right pages)</option>
                  <option value="inner">Inside edge (toward the spine)</option>
                  <option value="left">Always left</option>
                  <option value="right">Always right</option>
                </select>
              </label>
              <div className="book-row">
                <label className="book-field">
                  <span>Runners overlap side by side</span>
                  <select value={settings.runnerOverlapX} onChange={(e) => updateSettings({ runnerOverlapX: parseFloat(e.target.value) })}>
                    {OVERLAP_LEVELS.map((l) => (
                      <option key={l.value} value={l.value}>
                        {l.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="book-field">
                  <span>Runners overlap top to bottom</span>
                  <select value={settings.runnerOverlapY} onChange={(e) => updateSettings({ runnerOverlapY: parseFloat(e.target.value) })}>
                    {OVERLAP_LEVELS.map((l) => (
                      <option key={l.value} value={l.value}>
                        {l.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {crowdMode(settings) && (
                <p className="book-muted">
                  Crowd mode: runners bunch up in the middle of each page, and lower runners stand in front. They keep their size — use Runner size or
                  more runners per page for a bigger crowd.
                </p>
              )}
              <div className="book-row">
                <label className="book-field">
                  <span>Space between runners{crowdMode(settings) ? ' (off while overlapping)' : ''}</span>
                  <select value={settings.gap} disabled={crowdMode(settings)} onChange={(e) => updateSettings({ gap: parseFloat(e.target.value) })}>
                    <option value={0.0625}>1/16 in</option>
                    <option value={0.125}>1/8 in</option>
                    <option value={0.1875}>3/16 in</option>
                    <option value={0.25}>1/4 in</option>
                  </select>
                </label>
                <label className="book-field">
                  <span>Runners may overlap buildings</span>
                  <select value={settings.buildingOverlap} onChange={(e) => updateSettings({ buildingOverlap: parseFloat(e.target.value) })}>
                    <option value={0}>No, keep clear</option>
                    <option value={0.125}>A little (1/8 in)</option>
                    <option value={0.25}>Some (1/4 in)</option>
                    <option value={0.5}>More (1/2 in)</option>
                  </select>
                </label>
              </div>
              <div className="book-row">
                <label className="book-field">
                  <span>First runner page</span>
                  <input
                    type="number"
                    min={1}
                    max={40}
                    value={settings.firstPage}
                    onChange={(e) => updateSettings({ firstPage: Math.max(1, Math.min(40, parseInt(e.target.value) || 6)) })}
                  />
                </label>
                <label className="book-field">
                  <span>Margin / bleed (in)</span>
                  <span className="book-pair">
                    <input
                      type="number"
                      min={0}
                      max={1}
                      step={0.0625}
                      value={settings.margin}
                      onChange={(e) => updateSettings({ margin: Math.max(0, Math.min(1, parseFloat(e.target.value) || 0)) })}
                    />
                    <input
                      type="number"
                      min={0}
                      max={1}
                      step={0.0625}
                      value={settings.bleed}
                      onChange={(e) => updateSettings({ bleed: Math.max(0, Math.min(1, parseFloat(e.target.value) || 0)) })}
                    />
                  </span>
                </label>
              </div>
              {settings.firstPage % 2 === 1 && <p className="book-warn">Page {settings.firstPage} is a right-hand page.</p>}
              <button
                className="boxr-btn"
                onClick={() => {
                  setSettings({ ...DEFAULT_SETTINGS });
                  planReason.current = 'reset';
                  bookEvent('setting', { key: 'reset', value: 'defaults' });
                }}
              >
                Reset settings
              </button>
            </details>

            <section className="book-export">
              <button className="primary" disabled={!plan || !!planning} onClick={exportScript}>
                Download InDesign script
              </button>
              <button className="book-link" disabled={!plan} onClick={() => setShowHelp((v) => !v)}>
                {showHelp ? 'Hide' : 'How to use it in InDesign'}
              </button>
              {exportedAt && <span className="book-muted">Downloaded ✓ “{indesignScriptFileName()}”</span>}
              {showHelp && (
                <ol className="book-help">
                  <li>
                    In InDesign, open <b>Window › Utilities › Scripts</b>. Right-click the <b>User</b> folder and choose{' '}
                    <b>Reveal in Finder</b>.
                  </li>
                  <li>
                    Move <b>{indesignScriptFileName()}</b> into that folder. It appears in the Scripts panel.
                  </li>
                  <li>
                    Double-click it. Pick your <b>runners</b> folder, then your <b>buildings</b> folder.
                  </li>
                  <li>
                    It builds a new {plan ? plan.stats.pages + settings.firstPage - 1 : ''}-page document: 8.5×11 in, facing pages, {settings.margin} in
                    margins, {settings.bleed} in bleed. Pages 1–{settings.firstPage - 1} are left empty for your covers, title, dedication and
                    intro.
                  </li>
                  <li>
                    Images are <b>linked</b>, not embedded. Runners and buildings are on their own layers (<b>Runners</b>, <b>Buildings</b>) so
                    you can hide either. Every frame is named after its file.
                  </li>
                  <li>Anything missing gets an empty red frame named after the file. One Undo removes the whole build.</li>
                  <li>
                    Changed something here? Download the script again and run it again; it makes a fresh document.{' '}
                    <button className="book-link" onClick={exportJson}>
                      Layout data (.json)
                    </button>
                  </li>
                </ol>
              )}
            </section>
          </aside>

          <main className="book-main">
            {planning && (
              <div className="book-planning" aria-live="polite">
                <div className="boxr-meter" style={{ ['--p' as string]: `${Math.round((planning.done / Math.max(1, planning.total)) * 100)}%` }} />
                <span>
                  {planning.phase}… {planning.done} of {planning.total}
                </span>
              </div>
            )}
            {planError && <p className="book-warn">Couldn't lay out the book: {planError}</p>}
            {!plan && !planning && (
              <div className="book-empty">
                <div className="book-empty-art" aria-hidden="true">
                  <span />
                  <span />
                </div>
                <strong>{ready ? 'Laying out…' : 'Choose your runners and buildings folders to start'}</strong>
                <span>
                  Runners per page, buildings in course order, two-page bridges: it all gets worked out here. You can change any page
                  afterwards.
                </span>
              </div>
            )}
            {plan && (
              <div className="book-grid">
                {settings.firstPage > 1 && (
                  <div className="book-card front">
                    <div className="book-front">
                      Pages 1–{settings.firstPage - 1}
                      <span>Your covers, title, dedication and intro</span>
                    </div>
                  </div>
                )}
                {spreads.map((sp) => {
                  const flags = [...pageFlags(sp.left), ...pageFlags(sp.right)];
                  const bad = [sp.left, sp.right].some((p) => p?.failed || p?.tooSmall);
                  return (
                    <button key={sp.leftNo} className={'book-card' + (bad ? ' bad' : flags.length ? ' note' : '')} onClick={() => setSelected(sp.leftNo)}>
                      <SpreadView spread={sp} ppi={21} assets={assets} s={settings} />
                      <span className="book-card-label">
                        <span>
                          {sp.left ? sp.left.number : ''}
                          {sp.left && sp.right ? '–' : ''}
                          {sp.right ? sp.right.number : ''}
                        </span>
                        {flags.length > 0 && <span className="book-card-flag">{[...new Set(flags)].join(' · ')}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </main>
        </div>

        {selSpread && (
          <div className="book-detail" role="dialog" aria-label={`Pages ${selSpread.leftNo}–${selSpread.leftNo + 1}`}>
            <div className="book-detail-head">
              <button className="boxr-btn" disabled={selIndex <= 0} onClick={() => setSelected(spreads[selIndex - 1].leftNo)} aria-label="Previous spread">
                ←
              </button>
              <strong>
                Pages {selSpread.left?.number ?? selSpread.leftNo}–{selSpread.right?.number ?? selSpread.leftNo + 1}
              </strong>
              <button
                className="boxr-btn"
                disabled={selIndex >= spreads.length - 1}
                onClick={() => setSelected(spreads[selIndex + 1].leftNo)}
                aria-label="Next spread"
              >
                →
              </button>
              <span className="book-muted">Drag a runner to move it. It turns red where it would touch something.</span>
              <button className="boxr-btn" onClick={() => setFeedbackOpen(true)}>
                Feedback on this spread
              </button>
              <button className="modal-close" onClick={() => setSelected(null)} aria-label="Back to all spreads">
                ×
              </button>
            </div>
            <div className="book-detail-body">
              <SpreadView spread={selSpread} ppi={detailPpi} assets={assets} s={settings} interactive drag={drag} onPointerDown={onPointerDown} />
            </div>
            <div className="book-detail-foot">
              {[selSpread.left, selSpread.right].map((p, i) => (
                <div key={i} className="book-page-tools">
                  <span className="book-page-title">{pageLabel(p, selSpread.leftNo + i, settings)}</span>
                  {p && (
                    <>
                      {pageFlags(p).map((f) => (
                        <span key={f} className={'book-chip' + (p.failed || p.tooSmall ? ' bad' : '')}>
                          {f}
                        </span>
                      ))}
                      {p.runners.length > 0 && (
                        <span className="book-muted">
                          {p.runners.length} runners · {displayName(p.runners[0])} … {displayName(p.runners[p.runners.length - 1])}
                        </span>
                      )}
                      <div className="book-page-actions">
                        {(p.kind !== 'spread-right' || !selSpread.left) && p.runners.length > 0 && (
                          <button className="boxr-btn" onClick={() => reroll(p)} title="Try a different arrangement">
                            Shuffle {p.kind.startsWith('spread') ? 'spread' : 'page'}
                          </button>
                        )}
                        {p.manual ? (
                          <button className="boxr-btn" onClick={() => unlock(p)} title="Forget hand edits and arrange automatically">
                            Back to automatic
                          </button>
                        ) : (
                          (p.kind !== 'spread-right' || !selSpread.left) && (
                            <button className="boxr-btn" onClick={() => freeze(unitPages(p))} title="Keep this arrangement even when settings change">
                              Lock
                            </button>
                          )
                        )}
                        {p.kind === 'building' && (
                          <>
                            <button className="boxr-btn" onClick={() => flipSide(p)}>
                              Building to other side
                            </button>
                            <button className="boxr-btn" onClick={() => toggleSpread(p.building!, true)}>
                              Make it a spread
                            </button>
                          </>
                        )}
                        {p.kind === 'spread-left' && (
                          <button className="boxr-btn" onClick={() => toggleSpread(p.building!, false)}>
                            Make it one page
                          </button>
                        )}
                      </div>
                    </>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {feedbackOpen && (
          <FeedbackDialog
            spreadLabel={selSpread ? `pages ${selSpread.leftNo}–${selSpread.leftNo + 1}` : null}
            context={feedbackContext}
            onClose={() => setFeedbackOpen(false)}
          />
        )}
      </section>
    </div>
  );
}

function useDetailPpi(s: BookSettings, active: boolean): number {
  const calc = () => Math.max(20, Math.min((window.innerWidth - 64) / (2 * s.pageW), (window.innerHeight - 190) / s.pageH));
  const [ppi, setPpi] = useState(calc);
  useEffect(() => {
    if (!active) return;
    const on = () => setPpi(calc());
    on();
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, s.pageW, s.pageH]);
  return ppi;
}

function FeedbackDialog({
  spreadLabel,
  context,
  onClose,
}: {
  spreadLabel: string | null;
  context: (includeSpread: boolean) => Record<string, unknown>;
  onClose: () => void;
}) {
  const DRAFT = 'artboy:book:feedback-draft';
  const [text, setText] = useState(() => localStorage.getItem(DRAFT) ?? '');
  const [includeSpread, setIncludeSpread] = useState(!!spreadLabel);
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<FeedbackResult | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    try {
      localStorage.setItem(DRAFT, text);
    } catch {
      /* ignore */
    }
  }, [text]);
  const send = async () => {
    if (!text.trim() || sending) return;
    setSending(true);
    const r = await sendFeedback(text.trim(), context(includeSpread));
    setSending(false);
    setResult(r);
    if (r.ok) localStorage.removeItem(DRAFT);
  };
  return (
    <div className="book-fb-scrim" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="book-fb" role="dialog" aria-modal="true" aria-labelledby="book-fb-title">
        <h3 id="book-fb-title">Send feedback</h3>
        {result?.ok ? (
          <>
            <p>
              Sent ✓ Thanks. Reference <b>{result.id}</b>.
            </p>
            <div className="book-fb-actions">
              <button className="primary" onClick={onClose}>
                Done
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="book-muted">
              What looks wrong, what you'd change, what you wish it did. Your settings and book size are attached automatically
              {spreadLabel ? ', and so is the layout of the spread you are looking at' : ''}. Pictures are not sent.
            </p>
            <textarea
              autoFocus
              rows={7}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="e.g. The bridge on 24–25 should be bigger; runners on page 40 feel crowded on the left…"
            />
            {spreadLabel && (
              <label className="check-row">
                <input type="checkbox" checked={includeSpread} onChange={(e) => setIncludeSpread(e.target.checked)} />
                Include the layout of {spreadLabel}
              </label>
            )}
            {result && !result.ok && (
              <div className="book-warn">
                Couldn't reach the feedback server (an ad blocker can do this). Copy it and send it to Will instead.{' '}
                <button
                  className="boxr-btn"
                  onClick={() => {
                    void navigator.clipboard?.writeText(result.plain).then(() => setCopied(true));
                  }}
                >
                  {copied ? 'Copied ✓' : 'Copy feedback'}
                </button>
              </div>
            )}
            <div className="book-fb-actions">
              <button className="boxr-btn" onClick={onClose}>
                Cancel
              </button>
              <button className="primary" disabled={!text.trim() || sending} onClick={() => void send()}>
                {sending ? 'Sending…' : result && !result.ok ? 'Try again' : 'Send'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// Collect files from a drop, descending into folders (keeps folder names via webkitRelativePath-like prefix).
async function filesFromDrop(dt: DataTransfer): Promise<File[]> {
  const entries: FileSystemEntry[] = [];
  for (const item of Array.from(dt.items)) {
    const entry = item.kind === 'file' ? item.webkitGetAsEntry?.() : null;
    if (entry) entries.push(entry);
  }
  if (!entries.length) return Array.from(dt.files);
  const out: File[] = [];
  const walk = async (entry: FileSystemEntry, root: string): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej));
      if (root) Object.defineProperty(file, 'webkitRelativePath', { value: `${root}/${file.name}` });
      out.push(file);
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const child of batch) await walk(child, root || entry.name);
      }
    }
  };
  for (const entry of entries) await walk(entry, entry.isDirectory ? '' : '');
  return out;
}

// Re-exported for tests.
export const __test = { spreadsOf, folderFromFiles, isSpreadName, looksLikeSpread };
