// Book planner: pagination + building sizing + runner packing for the whole
// book. Pure (no DOM), so it runs in a worker and in unit tests.
import { looksLikeSpread, isSpreadName } from './names';
import { paginate } from './paginate';
import { G, Grid, dilate, erode, gather, isLegal, makeRunner, pack, rasterize, relax, type Overlap, type PackInput, type PackRunner, type Positions } from './pack';
import { crowdMode, type BookAsset, type BookSettings, type BuildingEdit, type BuildingSlot, type PageEdit, type PageSlot, type Placement, type PlannedPage } from './types';

export interface PlanInput {
  runners: BookAsset[]; // already A–Z
  buildings: BookAsset[]; // already in course order
  settings: BookSettings;
  buildingEdits?: Record<string, BuildingEdit>;
  pageEdits?: Record<number, PageEdit>;
}

export interface BookPlan {
  pages: PlannedPage[];
  /** Book-wide runner scale (inches per source px). */
  scale: number;
  autoScale: boolean;
  /** Typical runner height and sign lettering at the book-wide scale. */
  runnerHeightIn: number;
  letteringMm: number;
  spreads: BuildingSlot[];
  stats: {
    pages: number;
    buildingPages: number;
    plainPages: number;
    alignmentPages: number;
    spreads: number;
    shrunk: number;
    tooSmall: number;
    failed: number;
    frozen: number;
    ms: number;
  };
}

export type Progress = (done: number, total: number, phase: string) => void;

const clamp01 = (v: number) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));

/** Paint back to front; shared by automatic layouts and hand-placed crowds. */
export function stackRunners(placements: Placement[]): Placement[] {
  return [
    ...placements.filter((p) => p.kind === 'building'),
    ...placements.filter((p) => p.kind === 'runner').sort((p, q) => p.y + p.h - (q.y + q.h) || p.x - q.x),
  ];
}

const median = (xs: number[]): number => {
  if (!xs.length) return 0;
  const s = xs.slice().sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

export function buildingSlots(buildings: BookAsset[], edits: Record<string, BuildingEdit> = {}): BuildingSlot[] {
  return buildings.map((b) => ({
    id: b.id,
    spread: edits[b.id]?.spread ?? (isSpreadName(b.file) || looksLikeSpread(b.trim.w, b.trim.h)),
  }));
}

/** Lettering height (mm) for a runner at `scale`. */
export const letteringMm = (trimH: number, scale: number, s: BookSettings) => trimH * scale * s.captionFraction * 25.4;

interface Unit {
  pages: PageSlot[]; // 1 page, or [left, right] of a spread
  building?: BookAsset;
  spread: boolean;
}

export class Planner {
  readonly s: BookSettings;
  readonly liveW: number;
  readonly liveH: number;
  readonly gw: number;
  readonly gh: number;
  readonly gapCells: number;
  /** Runners may overlap each other (crowd pages). */
  readonly crowd: boolean;
  private readonly overlap: Overlap | undefined;
  /** While sizing the book, runners are packed as if they could not overlap, so toggling overlap keeps their size. */
  private sizing = false;
  private runnersById = new Map<string, BookAsset>();
  private buildingsById = new Map<string, BookAsset>();
  private runnerCache = new Map<string, PackRunner>();
  private medianTrimH: number;

  constructor(private input: PlanInput) {
    this.s = input.settings;
    this.liveW = this.s.pageW - 2 * this.s.margin;
    this.liveH = this.s.pageH - 2 * this.s.margin;
    this.gw = Math.floor(this.liveW * G);
    this.gh = Math.floor(this.liveH * G);
    this.gapCells = Math.max(0, Math.round(this.s.gap * G));
    this.crowd = crowdMode(this.s);
    this.overlap = this.crowd ? { x: clamp01(this.s.runnerOverlapX), y: clamp01(this.s.runnerOverlapY) } : undefined;
    for (const r of input.runners) this.runnersById.set(r.id, r);
    for (const b of input.buildings) this.buildingsById.set(b.id, b);
    this.medianTrimH = median(input.runners.map((r) => r.trim.h)) || 1;
  }

  private runner(id: string, scale: number): PackRunner {
    const crowd = this.crowd && !this.sizing;
    const key = id + '@' + scale.toFixed(7) + (crowd ? '+' : '');
    let r = this.runnerCache.get(key);
    if (!r) {
      const a = this.runnersById.get(id)!;
      // Crowd runners touch freely: the gap only applies while they keep apart.
      r = crowd ? makeRunner(id, rasterize(a, scale), 0, this.overlap) : makeRunner(id, rasterize(a, scale), this.gapCells);
      if (this.runnerCache.size > 4000) this.runnerCache.clear();
      this.runnerCache.set(key, r);
    }
    return r;
  }

  /** Building frame for a unit at height fraction f. Spread frames are in left-page coordinates. */
  buildingFrame(unit: Unit, f: number): Placement | null {
    const b = unit.building;
    if (!b) return null;
    const { pageW, margin } = this.s;
    if (unit.spread) {
      const maxW = 2 * pageW - 2 * margin;
      const maxH = this.liveH * f;
      const k = Math.min(maxW / b.trim.w, maxH / b.trim.h);
      const w = b.trim.w * k;
      const h = b.trim.h * k;
      return { id: b.id, kind: 'building', x: Math.max(margin, pageW - w / 2), y: margin, w, h, spread: true };
    }
    const maxW = this.liveW * this.s.buildingMaxW;
    const maxH = this.liveH * f;
    const k = Math.min(maxW / b.trim.w, maxH / b.trim.h);
    const w = b.trim.w * k;
    const h = b.trim.h * k;
    const page = unit.pages[0];
    const edit = this.input.buildingEdits?.[b.id]?.side;
    const mode = this.s.buildingSide;
    const onLeft =
      edit === 'left' ||
      (edit !== 'right' &&
        (mode === 'left' || (mode === 'outer' && page.side === 'left') || (mode === 'inner' && page.side === 'right')));
    return { id: b.id, kind: 'building', x: onLeft ? margin : pageW - margin - w, y: margin, w, h };
  }

  /** Occupancy grids for one page given the building frame. */
  private pageGrids(frame: Placement | null, pageOffsetX: number): { blocked: Grid; raw: Grid } {
    const blocked = new Grid(this.gw, this.gh);
    const raw = new Grid(this.gw, this.gh);
    if (!frame) return { blocked, raw };
    const b = this.buildingsById.get(frame.id)!;
    const mask = rasterize(b, frame.w / b.trim.w);
    const x = Math.round((frame.x - this.s.margin - pageOffsetX) * G);
    const y = Math.round((frame.y - this.s.margin) * G);
    raw.stamp(mask, x, y);
    const overlap = Math.round(this.s.buildingOverlap * G);
    if (overlap > 0) blocked.stamp(erode(mask, overlap), x, y);
    else if (this.gapCells > 0) blocked.stamp(dilate(mask, this.gapCells), x - this.gapCells, y - this.gapCells);
    else blocked.stamp(mask, x, y);
    return { blocked, raw };
  }

  private packInput(page: PageSlot, frame: Placement | null, scale: number): PackInput {
    const offset = page.kind === 'spread-right' ? this.s.pageW : 0;
    const { blocked, raw } = this.pageGrids(frame, offset);
    return { w: this.gw, h: this.gh, blocked, building: raw, runners: page.runners.map((id) => this.runner(id, scale)) };
  }

  /** Positions for every page of the unit, or null if any page doesn't fit. */
  private tryUnit(unit: Unit, frame: Placement | null, scale: number, seed: number): { input: PackInput; pos: Positions }[] | null {
    const out: { input: PackInput; pos: Positions }[] = [];
    for (const page of unit.pages) {
      const input = this.packInput(page, frame, scale);
      if (!input.runners.length) {
        out.push({ input, pos: [] });
        continue;
      }
      const pos = pack(input, seed);
      if (!pos) return null;
      out.push({ input, pos });
    }
    return out;
  }

  private minF(unit: Unit) {
    return unit.spread ? this.s.spreadMinH : this.s.buildingMinH;
  }
  private maxF(unit: Unit) {
    return unit.spread ? this.s.spreadMaxH : this.s.buildingMaxH;
  }

  /** Largest runner scale at which the unit packs with its building at minimum size. */
  maxScale(unit: Unit, lo: number, hi: number, iters = 11): number {
    const frame = this.buildingFrame(unit, this.minF(unit));
    if (!this.tryUnit(unit, frame, lo, 0)) return lo;
    for (let i = 0; i < iters; i++) {
      const mid = Math.sqrt(lo * hi);
      if (this.tryUnit(unit, frame, mid, 0)) lo = mid;
      else hi = mid;
    }
    return lo;
  }

  units(pages: PageSlot[]): Unit[] {
    const out: Unit[] = [];
    for (let i = 0; i < pages.length; i++) {
      const p = pages[i];
      const building = p.building ? this.buildingsById.get(p.building) : undefined;
      if (p.kind === 'spread-left' && pages[i + 1]?.kind === 'spread-right') {
        out.push({ pages: [p, pages[i + 1]], building, spread: true });
        i++;
      } else out.push({ pages: [p], building, spread: false });
    }
    return out;
  }

  /** Scale bounds: from "lettering 1 mm" up to "a runner as tall as the live area". */
  scaleBounds(): [number, number] {
    const lo = 1 / 25.4 / (this.medianTrimH * this.s.captionFraction); // 1 mm lettering
    const hi = this.liveH / this.medianTrimH;
    return [lo, hi];
  }

  /** Automatic book-wide scale: what (nearly) every page can hold. */
  autoScale(units: Unit[], progress?: Progress): number {
    const withRunners = units.filter((u) => u.pages.some((p) => p.runners.length));
    if (!withRunners.length) return this.scaleBounds()[1] / 3;
    // Sample the book; the crowded pages decide.
    const sampleN = Math.min(withRunners.length, 40);
    const sample: Unit[] = [];
    for (let i = 0; i < sampleN; i++) sample.push(withRunners[Math.floor(((i + 0.5) * withRunners.length) / sampleN)]);
    const [lo, hi] = this.scaleBounds();
    const maxes: number[] = [];
    this.sizing = true;
    try {
      sample.forEach((u, i) => {
        maxes.push(this.maxScale(u, lo, hi));
        progress?.(i + 1, sample.length, 'Sizing runners');
      });
    } finally {
      this.sizing = false;
    }
    maxes.sort((a, b) => a - b);
    // 5th percentile, with a little breathing room so pages aren't wall-to-wall.
    return maxes[Math.floor(maxes.length * 0.05)] * 0.93;
  }

  /** Lay out one unit at the book scale: biggest building that still leaves room, then spread runners out. */
  layoutUnit(unit: Unit, scale: number, edits: Record<number, PageEdit>): PlannedPage[] {
    const seed = edits[unit.pages[0].number]?.seed ?? 0;
    const lo = this.minF(unit);
    const hi = this.maxF(unit);
    const breathe = 1.08;
    let f = lo;
    let pageScale = scale;
    let shrunk = false;
    let failed = false;
    const hasRunners = unit.pages.some((p) => p.runners.length);
    if (!unit.building) f = 0;
    else if (!hasRunners) f = hi;
    else if (this.tryUnit(unit, this.buildingFrame(unit, hi), scale * breathe, seed)) f = hi;
    else if (this.tryUnit(unit, this.buildingFrame(unit, lo), scale * breathe, seed)) {
      let a = lo;
      let b = hi;
      for (let i = 0; i < 6; i++) {
        const mid = (a + b) / 2;
        if (this.tryUnit(unit, this.buildingFrame(unit, mid), scale * breathe, seed)) a = mid;
        else b = mid;
      }
      f = a;
    } else f = lo;
    const frame = this.buildingFrame(unit, f);
    let result = this.tryUnit(unit, frame, pageScale, seed);
    if (!result) {
      // This page can't hold its runners at the book size: shrink just this page.
      shrunk = true;
      let a = this.scaleBounds()[0];
      let b = scale;
      let best = this.tryUnit(unit, frame, a, seed);
      if (best) {
        for (let i = 0; i < 9; i++) {
          const mid = Math.sqrt(a * b);
          const r = this.tryUnit(unit, frame, mid, seed);
          if (r) {
            a = mid;
            best = r;
          } else b = mid;
        }
        pageScale = a;
        result = best;
      } else failed = true;
    }
    const out: PlannedPage[] = [];
    unit.pages.forEach((page, idx) => {
      const placements: Placement[] = [];
      if (frame && idx === 0) placements.push(frame);
      let pos: Positions | null = null;
      if (result) {
        const { input, pos: p0 } = result[idx];
        if (!input.runners.length) pos = [];
        else if (this.crowd) pos = gather(input, seed) ?? relax(input, p0, { seed: seed * 7919 + page.number });
        else pos = relax(input, p0, { seed: seed * 7919 + page.number });
      }
      page.runners.forEach((id, i) => {
        const a = this.runnersById.get(id)!;
        const w = a.trim.w * pageScale;
        const h = a.trim.h * pageScale;
        // A failed page still gets every runner (stacked down the page) so nothing goes missing.
        const [cx, cy] = pos ? pos[i] : [0, Math.round(((this.gh - h * G) * i) / Math.max(1, page.runners.length - 1))];
        placements.push({ id, kind: 'runner', x: this.s.margin + cx / G, y: this.s.margin + Math.max(0, cy) / G, w, h });
      });
      // In a crowd, runners lower on the page stand in front: draw (and export) them last.
      const lettering = page.runners.length
        ? Math.min(...page.runners.map((id) => letteringMm(this.runnersById.get(id)!.trim.h, pageScale, this.s)))
        : Infinity;
      out.push({
        ...page,
        placements: this.crowd ? stackRunners(placements) : placements,
        scale: pageScale,
        shrunk: shrunk || undefined,
        failed: failed || undefined,
        tooSmall: lettering < this.s.minLetteringMm || undefined,
        seed,
      });
    });
    return out;
  }

  /** Re-use a frozen page if it still holds exactly the same building and runners. */
  frozenPage(page: PageSlot, edit: PageEdit | undefined): PlannedPage | null {
    const fz = edit?.frozen;
    if (!fz) return null;
    if ((fz.building ?? '') !== (page.building ?? '')) return null;
    if (fz.runners.length !== page.runners.length || fz.runners.some((r, i) => r !== page.runners[i])) return null;
    // Spread-right pages never carry the building frame themselves.
    const placements = fz.placements.map((p) => ({ ...p }));
    return { ...page, placements: this.crowd ? stackRunners(placements) : placements, scale: fz.scale, manual: true, seed: edit?.seed ?? 0 };
  }

  /**
   * Is this arrangement legal (no runners touching each other — beyond the
   * allowed overlap on crowd pages — or the building)? Used while Luke drags a runner. `buildingFrame` is the unit's
   * building (for a spread-right page, the frame stored on its left page).
   */
  checkPage(page: PlannedPage, buildingFrame: Placement | null): boolean {
    const runners = page.placements.filter((p) => p.kind === 'runner');
    const input = this.packInput({ ...page, runners: runners.map((r) => r.id) }, buildingFrame, page.scale);
    const pos: Positions = runners.map((r) => [Math.round((r.x - this.s.margin) * G), Math.round((r.y - this.s.margin) * G)]);
    return isLegal(input, pos);
  }

  /** Snap a page coordinate (inches) to the packer grid. */
  snap(v: number): number {
    return this.s.margin + Math.round((v - this.s.margin) * G) / G;
  }

  plan(progress?: Progress): BookPlan {
    const t0 = Date.now();
    const s = this.s;
    const slots = buildingSlots(this.input.buildings, this.input.buildingEdits);
    const pages = paginate(
      this.input.runners.map((r) => r.id),
      slots,
      { firstPage: s.firstPage, perBuildingPage: s.perBuildingPage, perPlainPage: s.perPlainPage },
    );
    const units = this.units(pages);
    const autoScale = s.runnerScale == null;
    const scale = autoScale ? this.autoScale(units, progress) : s.runnerScale!;
    const edits = this.input.pageEdits ?? {};
    const planned: PlannedPage[] = [];
    units.forEach((u, i) => {
      const frozen = u.pages.map((p) => this.frozenPage(p, edits[p.number]));
      if (frozen.every(Boolean)) planned.push(...(frozen as PlannedPage[]));
      else planned.push(...this.layoutUnit(u, scale, edits));
      if (i % 4 === 0 || i === units.length - 1) progress?.(i + 1, units.length, 'Arranging pages');
    });
    const runnerHeightIn = this.medianTrimH * scale;
    return {
      pages: planned,
      scale,
      autoScale,
      runnerHeightIn,
      letteringMm: letteringMm(this.medianTrimH, scale, s),
      spreads: slots.filter((b) => b.spread),
      stats: {
        pages: planned.length,
        buildingPages: planned.filter((p) => p.kind !== 'plain').length,
        plainPages: planned.filter((p) => p.kind === 'plain').length,
        alignmentPages: planned.filter((p) => p.plainReason === 'spread-alignment').length,
        spreads: slots.filter((b) => b.spread).length,
        shrunk: planned.filter((p) => p.shrunk).length,
        tooSmall: planned.filter((p) => p.tooSmall).length,
        failed: planned.filter((p) => p.failed).length,
        frozen: planned.filter((p) => p.manual).length,
        ms: Date.now() - t0,
      },
    };
  }
}

export function planBook(input: PlanInput, progress?: Progress): BookPlan {
  return new Planner(input).plan(progress);
}

/** Re-plan a single unit (re-roll) without touching the rest of the book. */
export function replanPages(input: PlanInput, plan: BookPlan, pageNumbers: number[]): PlannedPage[] {
  const p = new Planner(input);
  const slots = plan.pages.filter((pg) => pageNumbers.includes(pg.number)).map((pg) => ({ ...pg, placements: undefined }));
  const units = p.units(slots as PageSlot[]);
  const out: PlannedPage[] = [];
  for (const u of units) out.push(...p.layoutUnit(u, plan.scale, input.pageEdits ?? {}));
  return out;
}
