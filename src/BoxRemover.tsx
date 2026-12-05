// Batch text-box remover: drop any number of finished runner PNGs (or a
// folder), every label box is found and cleared automatically, review the
// results at a glance, and download them all as a ZIP. Nothing is uploaded —
// decoding, detection and encoding run in this browser (Web Workers).
import JSZip from 'jszip';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { decodeImageData } from './lib/pipeline';
import { offscreenSupported, processTextBoxImage, type TextBoxJobResult } from './lib/textBoxJob';

type Status = 'queued' | 'working' | 'done' | 'error';

interface Item {
  id: number;
  file: File;
  name: string; // unique original file name (unchanged bytes keep it)
  status: Status;
  result?: TextBoxJobResult;
  thumbUrl?: string;
  keepOriginal: boolean;
  error?: string;
}

type Filter = 'all' | 'removed' | 'none' | 'error';

const IMAGE_RE = /\.(png|jpe?g|webp)$/i;
// ZIPs are built in memory; split huge batches so no single archive grows
// past what Safari will hold comfortably.
const ZIP_PART_BYTES = 400 * 1024 * 1024;

function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function pngName(name: string): string {
  return name.replace(/\.(png|jpe?g|webp)$/i, '') + '.png';
}

// Collect image files from a drop, descending into folders.
async function filesFromDrop(dt: DataTransfer): Promise<File[]> {
  const entries: FileSystemEntry[] = [];
  for (const item of Array.from(dt.items)) {
    const entry = item.kind === 'file' ? item.webkitGetAsEntry?.() : null;
    if (entry) entries.push(entry);
  }
  if (!entries.length) return Array.from(dt.files);
  const out: File[] = [];
  const walk = async (entry: FileSystemEntry): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej));
      out.push(file);
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const child of batch) await walk(child);
      }
    }
  };
  for (const entry of entries) await walk(entry);
  return out;
}

// Items are mutated in place, so `v` (status/keep/thumb) is what tells memo a
// tile changed.
const Tile = memo(function Tile({ item, onOpen }: { item: Item; v: string; onOpen: (id: number) => void }) {
  const r = item.result;
  const removed = !!r && r.boxes > 0 && !item.keepOriginal;
  const badge =
    item.status === 'error'
      ? { cls: 'err', text: 'Could not read' }
      : item.status !== 'done'
        ? { cls: 'wait', text: item.status === 'working' ? 'Working…' : 'Queued' }
        : item.keepOriginal && r && r.boxes > 0
          ? { cls: 'kept', text: 'Kept original' }
          : removed
            ? { cls: 'ok', text: r!.boxes > 1 ? `${r!.boxes} boxes removed` : 'Box removed' }
            : { cls: 'none', text: 'No box found' };
  return (
    <button
      className={'boxr-tile' + (item.status === 'done' ? '' : ' pending')}
      onClick={() => onOpen(item.id)}
      disabled={item.status === 'queued' || item.status === 'working'}
      title={item.name}
    >
      <span className="boxr-thumb">
        {item.thumbUrl ? (
          <img src={item.thumbUrl} alt="" loading="lazy" decoding="async" />
        ) : item.status === 'error' ? (
          <span className="boxr-x" aria-hidden="true">!</span>
        ) : (
          <span className="boxr-spin" aria-hidden="true" />
        )}
      </span>
      <span className="boxr-name">{item.name}</span>
      <span className={'boxr-badge ' + badge.cls}>{badge.text}</span>
    </button>
  );
});

export function BoxRemover({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [items, setItems] = useState<Item[]>([]);
  const itemsRef = useRef<Item[]>([]);
  const [, setTick] = useState(0);
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const [filter, setFilter] = useState<Filter>('all');
  const [includeUnchanged, setIncludeUnchanged] = useState(true);
  const [zipping, setZipping] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [downloadedAt, setDownloadedAt] = useState<number | null>(null);
  const nextId = useRef(1);
  const usedNames = useRef(new Set<string>());
  const workers = useRef<{ w: Worker; busy: boolean }[]>([]);
  const inflight = useRef(new Map<number, (msg: { ok: boolean; result?: TextBoxJobResult; error?: string }) => void>());
  const renderQueued = useRef(false);

  // Items are mutated in place for speed; a coalesced tick re-renders.
  const bump = useCallback(() => {
    if (renderQueued.current) return;
    renderQueued.current = true;
    requestAnimationFrame(() => {
      renderQueued.current = false;
      setItems(itemsRef.current.slice());
      setTick((t) => t + 1);
    });
  }, []);

  const ensureWorkers = useCallback(() => {
    if (workers.current.length || !offscreenSupported()) return;
    const n = Math.max(1, Math.min(3, (navigator.hardwareConcurrency || 2) - 1));
    for (let i = 0; i < n; i++) {
      const w = new Worker(new URL('./lib/textBoxWorker.ts', import.meta.url), { type: 'module' });
      w.onmessage = (e: MessageEvent<{ id: number; ok: boolean; result?: TextBoxJobResult; error?: string }>) => {
        const cb = inflight.current.get(e.data.id);
        inflight.current.delete(e.data.id);
        cb?.(e.data);
      };
      workers.current.push({ w, busy: false });
    }
  }, []);

  useEffect(
    () => () => {
      for (const { w } of workers.current) w.terminate();
      workers.current = [];
      for (const it of itemsRef.current) if (it.thumbUrl) URL.revokeObjectURL(it.thumbUrl);
    },
    [],
  );

  const finish = useCallback(
    (item: Item, result: TextBoxJobResult | null, error?: string) => {
      if (result) {
        item.result = result;
        item.status = 'done';
        item.thumbUrl = URL.createObjectURL(result.thumb);
      } else {
        item.status = 'error';
        item.error = error;
      }
      bump();
    },
    [bump],
  );

  // Main-thread path: no OffscreenCanvas, or the worker's decoder refused the
  // file (the shared decoder has an <img> fallback for flaky WebKit decodes).
  const runOnMain = useCallback(
    async (item: Item) => {
      try {
        finish(item, await processTextBoxImage(item.file, decodeImageData));
      } catch (err) {
        finish(item, null, (err as Error).message);
      }
    },
    [finish],
  );

  const pump = useCallback(() => {
    if (!runningRef.current) return;
    const queue = itemsRef.current.filter((it) => it.status === 'queued');
    if (!queue.length) {
      if (!itemsRef.current.some((it) => it.status === 'working')) {
        runningRef.current = false;
        setRunning(false);
      }
      return;
    }
    ensureWorkers();
    if (!workers.current.length) {
      // Sequential main-thread processing, yielding between images.
      if (itemsRef.current.some((it) => it.status === 'working')) return;
      const item = queue[0];
      item.status = 'working';
      bump();
      void runOnMain(item).then(() => setTimeout(pump, 0));
      return;
    }
    for (const slot of workers.current) {
      if (slot.busy) continue;
      const item = queue.shift();
      if (!item) break;
      slot.busy = true;
      item.status = 'working';
      inflight.current.set(item.id, (msg) => {
        slot.busy = false;
        if (msg.ok && msg.result) {
          finish(item, msg.result);
          pump();
        } else {
          void runOnMain(item).then(pump);
        }
      });
      slot.w.postMessage({ id: item.id, blob: item.file });
    }
    bump();
  }, [bump, ensureWorkers, finish, runOnMain]);

  const addFiles = useCallback(
    (files: File[]) => {
      const imgs = files.filter((f) => IMAGE_RE.test(f.name) || /^image\/(png|jpeg|webp)$/.test(f.type));
      if (!imgs.length) return;
      imgs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      for (const file of imgs) {
        let name = file.name;
        if (usedNames.current.has(name.toLowerCase())) {
          const dot = name.lastIndexOf('.');
          const base = dot > 0 ? name.slice(0, dot) : name;
          const ext = dot > 0 ? name.slice(dot) : '';
          let k = 2;
          while (usedNames.current.has(`${base}-${k}${ext}`.toLowerCase())) k++;
          name = `${base}-${k}${ext}`;
        }
        usedNames.current.add(name.toLowerCase());
        itemsRef.current.push({ id: nextId.current++, file, name, status: 'queued', keepOriginal: false });
      }
      setDownloadedAt(null);
      runningRef.current = true;
      setRunning(true);
      bump();
      pump();
    },
    [bump, pump],
  );

  const stop = useCallback(() => {
    runningRef.current = false;
    setRunning(false);
  }, []);

  const resume = useCallback(() => {
    runningRef.current = true;
    setRunning(true);
    pump();
  }, [pump]);

  const clearAll = useCallback(() => {
    if (itemsRef.current.some((it) => it.status === 'working')) return;
    for (const it of itemsRef.current) if (it.thumbUrl) URL.revokeObjectURL(it.thumbUrl);
    itemsRef.current = [];
    usedNames.current.clear();
    runningRef.current = false;
    setRunning(false);
    setSelected(null);
    setDownloadedAt(null);
    bump();
  }, [bump]);

  const counts = useMemo(() => {
    let done = 0;
    let removed = 0;
    let none = 0;
    let errors = 0;
    let working = 0;
    let queued = 0;
    for (const it of items) {
      if (it.status === 'done') {
        done++;
        if (it.result!.boxes > 0) removed++;
        else none++;
      } else if (it.status === 'error') errors++;
      else if (it.status === 'working') working++;
      else queued++;
    }
    return { done, removed, none, errors, working, queued, total: items.length };
  }, [items]);

  const visible = useMemo(
    () =>
      items.filter((it) =>
        filter === 'all'
          ? true
          : filter === 'removed'
            ? it.status === 'done' && it.result!.boxes > 0
            : filter === 'none'
              ? it.status === 'done' && it.result!.boxes === 0
              : it.status === 'error',
      ),
    [items, filter],
  );

  const exportable = useMemo(
    () => items.filter((it) => it.status === 'done' && (includeUnchanged || (it.result!.boxes > 0 && !it.keepOriginal))),
    [items, includeUnchanged],
  );

  const downloadZip = useCallback(async () => {
    if (!exportable.length || zipping) return;
    const parts: Item[][] = [[]];
    let bytes = 0;
    for (const it of exportable) {
      const size = (it.keepOriginal || !it.result!.out ? it.file : it.result!.out).size;
      if (bytes + size > ZIP_PART_BYTES && parts[parts.length - 1].length) {
        parts.push([]);
        bytes = 0;
      }
      parts[parts.length - 1].push(it);
      bytes += size;
    }
    try {
      for (let p = 0; p < parts.length; p++) {
        const label = parts.length > 1 ? ` (part ${p + 1} of ${parts.length})` : '';
        setZipping(`Building ZIP${label}…`);
        const zip = new JSZip();
        const names = new Set<string>();
        for (const it of parts[p]) {
          const original = it.keepOriginal || !it.result!.out;
          let name = original ? it.name : pngName(it.name);
          // a.jpg's cleaned output and a.png could collide — keep both.
          for (let k = 2; names.has(name.toLowerCase()); k++) name = name.replace(/(-\d+)?(\.[^.]+)$/, `-${k}$2`);
          names.add(name.toLowerCase());
          zip.file(name, original ? it.file : it.result!.out!, { compression: 'STORE' });
        }
        const out = await zip.generateAsync({ type: 'blob', compression: 'STORE' }, (meta) =>
          setZipping(`Building ZIP${label}… ${Math.round(meta.percent)}%`),
        );
        download(out, parts.length > 1 ? `artboy-no-boxes-part${p + 1}.zip` : 'artboy-no-boxes.zip');
        // Give the browser a beat to start each download before the next.
        if (p < parts.length - 1) await new Promise((r) => setTimeout(r, 1200));
      }
      setDownloadedAt(Date.now());
    } finally {
      setZipping(null);
    }
  }, [exportable, zipping]);

  // --- Compare view ---------------------------------------------------------
  const selItem = selected != null ? items.find((it) => it.id === selected) ?? null : null;
  const [compareUrls, setCompareUrls] = useState<{ before: string; after: string | null } | null>(null);
  useEffect(() => {
    if (!selItem) {
      setCompareUrls(null);
      return;
    }
    const before = URL.createObjectURL(selItem.file);
    const after = selItem.result?.out ? URL.createObjectURL(selItem.result.out) : null;
    setCompareUrls({ before, after });
    return () => {
      URL.revokeObjectURL(before);
      if (after) URL.revokeObjectURL(after);
    };
    // Only the identity of the selected item matters here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selItem?.id, selItem?.status]);

  const step = useCallback(
    (dir: 1 | -1) => {
      if (selected == null) return;
      const list = visible.filter((it) => it.status === 'done' || it.status === 'error');
      const i = list.findIndex((it) => it.id === selected);
      const next = list[i + dir];
      if (next) setSelected(next.id);
    },
    [selected, visible],
  );

  const toggleKeep = useCallback(() => {
    const it = itemsRef.current.find((x) => x.id === selected);
    if (!it) return;
    it.keepOriginal = !it.keepOriginal;
    setDownloadedAt(null);
    bump();
  }, [selected, bump]);

  useEffect(() => {
    if (!open) return;
    // Capture phase + stopImmediatePropagation: while the panel is open, none
    // of the editor's shortcuts (Space-tap accept, Z undo, …) may fire behind it.
    const onKey = (e: KeyboardEvent) => {
      e.stopImmediatePropagation();
      if (e.key === 'Escape') {
        if (selected != null) setSelected(null);
        else onClose();
      } else if (selected != null && e.key === 'ArrowRight') step(1);
      else if (selected != null && e.key === 'ArrowLeft') step(-1);
      else if (selected != null && (e.key === 'k' || e.key === 'K')) toggleKeep();
      else return;
      e.preventDefault();
    };
    const swallow = (e: KeyboardEvent) => e.stopImmediatePropagation();
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('keyup', swallow, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('keyup', swallow, true);
    };
  }, [open, selected, step, toggleKeep, onClose]);

  // Drops while open belong to this panel (capture phase beats the app's
  // window-level scan import).
  useEffect(() => {
    if (!open) return;
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files');
    let depth = 0;
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      depth++;
      setDragOver(true);
    };
    const over = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    const leave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.stopImmediatePropagation();
      if (--depth <= 0) {
        depth = 0;
        setDragOver(false);
      }
    };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      depth = 0;
      setDragOver(false);
      void filesFromDrop(e.dataTransfer!).then(addFiles);
    };
    window.addEventListener('dragenter', enter, true);
    window.addEventListener('dragover', over, true);
    window.addEventListener('dragleave', leave, true);
    window.addEventListener('drop', drop, true);
    return () => {
      window.removeEventListener('dragenter', enter, true);
      window.removeEventListener('dragover', over, true);
      window.removeEventListener('dragleave', leave, true);
      window.removeEventListener('drop', drop, true);
    };
  }, [open, addFiles]);

  const openItem = useCallback((id: number) => setSelected(id), []);
  const pct = counts.total ? Math.round(((counts.done + counts.errors) / counts.total) * 100) : 0;
  // Busy = images still being processed (paused batches can be downloaded).
  const busy = counts.working > 0 || (running && counts.queued > 0);

  const pickers = (
    <div className="boxr-pick">
      <label className="boxr-btn primary-like">
        Choose images
        <input
          type="file"
          accept="image/png,image/jpeg,image/webp"
          multiple
          hidden
          onChange={(e) => {
            addFiles(Array.from(e.target.files ?? []));
            e.target.value = '';
          }}
        />
      </label>
      <label className="boxr-btn">
        Choose a folder
        <input
          type="file"
          multiple
          hidden
          // Non-standard but supported by Chrome, Safari, Firefox and Edge.
          {...({ webkitdirectory: '' } as Record<string, string>)}
          onChange={(e) => {
            addFiles(Array.from(e.target.files ?? []));
            e.target.value = '';
          }}
        />
      </label>
    </div>
  );

  return (
    <div className="boxr-scrim" hidden={!open}>
      <section className="boxr" role="dialog" aria-modal="true" aria-labelledby="boxr-title">
        <header className="boxr-head">
          <div>
            <h2 id="boxr-title">Remove text boxes</h2>
            <p>
              Finds the name box on each finished runner PNG and removes it: fill, lettering and outline. The runner is
              left as it was. Everything runs in this browser and nothing is uploaded.
            </p>
          </div>
          <button className="modal-close" onClick={onClose} aria-label="Close text-box remover">×</button>
        </header>

        {items.length === 0 ? (
          <div className={'boxr-drop' + (dragOver ? ' over' : '')}>
            <div className="boxr-drop-art" aria-hidden="true">
              <span className="fig" />
              <span className="sign">
                <i />
                <i />
              </span>
            </div>
            <strong>Drop PNGs or a whole folder here</strong>
            <span>Hundreds at once is fine. The boxes are removed automatically.</span>
            {pickers}
          </div>
        ) : (
          <>
            <div className="boxr-bar">
              <div className="boxr-progress" aria-live="polite">
                <div className="boxr-meter" style={{ ['--p' as string]: `${pct}%` }} />
                <span>
                  {busy ? (
                    <>
                      {running ? 'Working…' : 'Pausing…'} <b>{counts.done + counts.errors}</b> of {counts.total}
                    </>
                  ) : counts.queued > 0 ? (
                    <>
                      Paused · <b>{counts.done + counts.errors}</b> of {counts.total} done
                    </>
                  ) : (
                    <>
                      <b>{counts.done + counts.errors}</b> of {counts.total} done
                    </>
                  )}
                  {' · '}
                  <b>{counts.removed}</b> box{counts.removed === 1 ? '' : 'es'} removed
                  {counts.none > 0 && (
                    <>
                      {' · '}
                      <b>{counts.none}</b> with no box found
                    </>
                  )}
                  {counts.errors > 0 && (
                    <>
                      {' · '}
                      <b>{counts.errors}</b> unreadable
                    </>
                  )}
                </span>
              </div>
              <div className="boxr-actions">
                {running && counts.queued > 0 && (
                  <button className="boxr-btn" onClick={stop}>Pause</button>
                )}
                {!running && counts.queued > 0 && (
                  <button className="boxr-btn" onClick={resume} disabled={counts.working > 0}>Resume</button>
                )}
                <label className="boxr-btn">
                  Add more
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    multiple
                    hidden
                    onChange={(e) => {
                      addFiles(Array.from(e.target.files ?? []));
                      e.target.value = '';
                    }}
                  />
                </label>
                <button className="boxr-btn" onClick={clearAll} disabled={items.some((it) => it.status === 'working')}>
                  Clear
                </button>
              </div>
            </div>

            <div className="boxr-filters" role="tablist" aria-label="Filter results">
              {(
                [
                  ['all', `All ${counts.total}`],
                  ['removed', `Box removed ${counts.removed}`],
                  ['none', `No box found ${counts.none}`],
                  ['error', `Unreadable ${counts.errors}`],
                ] as [Filter, string][]
              )
                .filter(([f]) => f !== 'error' || counts.errors > 0)
                .map(([f, label]) => (
                  <button
                    key={f}
                    role="tab"
                    aria-selected={filter === f}
                    className={'mode-btn' + (filter === f ? ' on' : '')}
                    onClick={() => setFilter(f)}
                  >
                    {label}
                  </button>
                ))}
              <span className="boxr-tip">Click any image to compare it with the original.</span>
            </div>

            <div className={'boxr-grid' + (dragOver ? ' over' : '')}>
              {visible.map((it) => (
                <Tile key={it.id} item={it} v={`${it.status}|${it.keepOriginal}|${it.thumbUrl ?? ''}`} onOpen={openItem} />
              ))}
              {!visible.length && <p className="boxr-empty">Nothing here.</p>}
            </div>

            <footer className="boxr-foot">
              <label className="check-row">
                <input type="checkbox" checked={includeUnchanged} onChange={(e) => setIncludeUnchanged(e.target.checked)} />
                Include images with nothing removed (unchanged)
              </label>
              <span className="boxr-foot-msg">
                {zipping ?? (downloadedAt ? `Downloaded ✓ ${exportable.length} image${exportable.length === 1 ? '' : 's'}` : '')}
              </span>
              <button className="primary boxr-dl" disabled={!exportable.length || !!zipping || busy} onClick={() => void downloadZip()}>
                {busy ? 'Finishing…' : `Download ${exportable.length} as ZIP`}
              </button>
            </footer>
          </>
        )}

        {selItem && compareUrls && (
          <div className="boxr-compare" role="dialog" aria-label={`Compare ${selItem.name}`}>
            <div className="boxr-compare-head">
              <strong title={selItem.name}>{selItem.name}</strong>
              <span>
                {selItem.status === 'error'
                  ? `Could not read this image: ${selItem.error ?? 'unknown error'}`
                  : selItem.result!.boxes > 0
                    ? `${selItem.result!.boxes} box${selItem.result!.boxes > 1 ? 'es' : ''} removed`
                    : 'No text box found, so this image is unchanged.'}
              </span>
              <button className="boxr-btn" onClick={() => step(-1)} aria-label="Previous image">←</button>
              <button className="boxr-btn" onClick={() => step(1)} aria-label="Next image">→</button>
              <button className="modal-close" onClick={() => setSelected(null)} aria-label="Back to all images">×</button>
            </div>
            <div className="boxr-compare-body">
              <figure>
                <figcaption>Original</figcaption>
                <div className="boxr-checker">
                  <img src={compareUrls.before} alt={`${selItem.name} original`} />
                </div>
              </figure>
              <figure>
                <figcaption>{selItem.keepOriginal ? 'Download (keeping original)' : 'Download'}</figcaption>
                <div className="boxr-checker">
                  <img src={selItem.keepOriginal || !compareUrls.after ? compareUrls.before : compareUrls.after} alt={`${selItem.name} result`} />
                </div>
              </figure>
            </div>
            {selItem.status === 'done' && selItem.result!.boxes > 0 && (
              <div className="boxr-compare-foot">
                <label className="check-row">
                  <input type="checkbox" checked={selItem.keepOriginal} onChange={toggleKeep} />
                  Something went wrong. Keep the original for this one (K)
                </label>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
