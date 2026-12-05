import { beforeAll, describe, expect, it } from 'vitest';
import { Planner, buildingSlots, planBook, type BookPlan, type PlanInput } from './plan';
import { G, rasterize, type Mask } from './pack';
import { DEFAULT_SETTINGS, type BookAsset, type PageEdit, type Placement } from './types';
import { toLayoutFile } from './exportLayout';

function asset(id: string, kind: BookAsset['kind'], w: number, h: number, variant = 0): BookAsset {
  const covW = 64;
  const covH = 64;
  const cov = new Uint8Array(covW * covH);
  for (let y = 0; y < covH; y++) for (let x = 0; x < covW; x++) {
    const ink = kind === 'runner'
      ? ((x - 32) / (8 + variant % 3)) ** 2 + ((y - 9) / 9) ** 2 <= 1
        || (x >= 25 && x <= 38 && y >= 19 && y <= 42)
        || (x >= 2 && x <= 61 && y >= 24 + variant % 3 && y <= 28 + variant % 3)
        || (y >= 40 && Math.abs(x - (29 - (y - 40) / 3)) <= 4)
        || (y >= 40 && Math.abs(x - (35 + (y - 40) / 3)) <= 4)
      : y >= 12 + variant % 5 || (x >= 10 && x <= 48);
    if (ink) cov[y * covW + x] = 255;
  }
  return { id, file: id, kind, srcW: w + 20, srcH: h + 30, trim: { x: 8, y: 12, w, h }, covW, covH, cov };
}

function fixture(): PlanInput {
  return {
    runners: Array.from({ length: 60 }, (_, i) => asset(`Runner ${String(i).padStart(3, '0')}.png`, 'runner', 40 + i % 4 * 3, 100 + i % 3 * 5, i)),
    buildings: Array.from({ length: 10 }, (_, i) => i === 3
      ? asset('Bridge spread.png', 'building', 400, 100)
      : asset(`${String(i).padStart(3, '0')} Building.png`, 'building', 110 + i % 3 * 10, 90, i)),
    settings: { ...DEFAULT_SETTINGS, runnerScale: 0.022 },
  };
}

function cells(mask: Mask, x: number, y: number): [number, number][] {
  const result: [number, number][] = [];
  for (let my = 0; my < mask.h; my++) for (let mx = 0; mx < mask.w; mx++) {
    if (mask.m[my * mask.w + mx]) result.push([x + mx, y + my]);
  }
  return result;
}

// Byte-array occupancy oracle deliberately independent of Grid/Sprite/isLegal.
function checkMasks(input: PlanInput, plan: BookPlan) {
  const { pageW, pageH, margin, gap } = input.settings;
  const gw = Math.floor((pageW - 2 * margin) * G);
  const gh = Math.floor((pageH - 2 * margin) * G);
  const gapCells = Math.round(gap * G);
  const assets = new Map([...input.runners, ...input.buildings].map(a => [a.id, a]));
  for (let i = 0; i < plan.pages.length; i++) {
    const page = plan.pages[i];
    const occupied = new Uint8Array(gw * gh);
    const building = (page.kind === 'spread-right' ? plan.pages[i - 1] : page).placements.find(p => p.kind === 'building');
    if (building) {
      const a = assets.get(building.id)!;
      const bx = Math.round((building.x - margin - (page.kind === 'spread-right' ? pageW : 0)) * G);
      const by = Math.round((building.y - margin) * G);
      for (const [x, y] of cells(rasterize(a, building.w / a.trim.w), bx, by)) {
        if (x >= 0 && y >= 0 && x < gw && y < gh) occupied[y * gw + x] = 1;
      }
    }
    for (const p of page.placements.filter(p => p.kind === 'runner')) {
      const a = assets.get(p.id)!;
      const x = Math.round((p.x - margin) * G);
      const y = Math.round((p.y - margin) * G);
      expect(p.x).toBeCloseTo(margin + x / G, 9);
      expect(p.y).toBeCloseTo(margin + y / G, 9);
      const mask = rasterize(a, page.scale);
      expect(p.w).toBeCloseTo(a.trim.w * page.scale, 9);
      expect(p.h).toBeCloseTo(a.trim.h * page.scale, 9);
      expect(x >= 0 && y >= 0 && x + mask.w <= gw && y + mask.h <= gh).toBe(true);
      const ink = cells(mask, x, y);
      // Check a scalar disc against earlier raw masks and the visible building.
      // This checks the gap as well as overlap, without comparing rectangles.
      for (const [cx, cy] of ink) for (let dy = -gapCells; dy <= gapCells; dy++) for (let dx = -gapCells; dx <= gapCells; dx++) {
        if (dx * dx + dy * dy > gapCells * gapCells + gapCells) continue;
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx >= 0 && ny >= 0 && nx < gw && ny < gh && occupied[ny * gw + nx]) {
          throw new Error(`Mask collision on page ${page.number}: ${p.id} at cell ${cx},${cy}`);
        }
      }
      for (const [cx, cy] of ink) occupied[cy * gw + cx] = 1;
    }
  }
}

function freezeAll(plan: BookPlan): Record<number, PageEdit> {
  return Object.fromEntries(plan.pages.map(p => [p.number, {
    seed: p.seed,
    frozen: { building: p.building, runners: [...p.runners], placements: p.placements.map(item => ({ ...item })), scale: p.scale },
  }]));
}

describe('planBook', () => {
  const input = fixture();
  let plan: BookPlan;
  beforeAll(() => { plan = planBook(input); });

  it('places all 60 runners exactly once and keeps their frames in the live area', () => {
    const ids = plan.pages.flatMap(p => p.placements.filter(item => item.kind === 'runner').map(item => item.id));
    expect(ids).toEqual(input.runners.map(a => a.id));
    expect(new Set(ids).size).toBe(60);
    expect(plan.stats.failed).toBe(0);
    const { margin, pageW, pageH } = input.settings;
    for (const page of plan.pages) {
      expect(page.placements.filter(p => p.kind === 'runner').map(p => p.id)).toEqual(page.runners);
      for (const p of page.placements.filter(p => p.kind === 'runner')) {
        expect(p.x).toBeGreaterThanOrEqual(margin - 1e-6);
        expect(p.y).toBeGreaterThanOrEqual(margin - 1e-6);
        expect(p.x + p.w).toBeLessThanOrEqual(pageW - margin + 1e-6);
        expect(p.y + p.h).toBeLessThanOrEqual(pageH - margin + 1e-6);
      }
    }
  });

  it('anchors single buildings at the top on the outer side and places the bridge only on spread-left', () => {
    const { margin, pageW, pageH } = input.settings;
    const buildings = plan.pages.flatMap(p => p.placements.filter(item => item.kind === 'building'));
    expect(buildings.map(p => p.id)).toEqual(input.buildings.map(b => b.id));
    const sides = new Set<string>();
    for (const page of plan.pages) {
      const frame = page.placements.find(p => p.kind === 'building');
      if (page.kind === 'building') {
        expect(frame).toBeDefined();
        expect(frame!.y).toBe(margin);
        expect(frame!.spread).toBeUndefined();
        expect(frame!.y + frame!.h).toBeLessThanOrEqual(pageH - margin);
        sides.add(page.side);
        if (page.side === 'left') expect(frame!.x).toBeCloseTo(margin, 9);
        else expect(frame!.x + frame!.w).toBeCloseTo(pageW - margin, 9);
      } else if (page.kind === 'spread-left') {
        expect(page.side).toBe('left');
        expect(frame).toMatchObject({ id: 'Bridge spread.png', spread: true, y: margin });
        expect(frame!.x + frame!.w).toBeGreaterThan(pageW);
        expect(frame!.x + frame!.w).toBeLessThanOrEqual(2 * pageW - margin);
      } else expect(frame).toBeUndefined();
    }
    expect([...sides].sort()).toEqual(['left', 'right']);
    expect(plan.stats.spreads).toBe(1);
    expect(plan.stats.buildingPages).toBe(11);
  });

  it('keeps re-rasterized runner masks clear of each other and buildings on both spread halves', () => {
    checkMasks(input, plan);
  });

  it('returns matching frozen placements and scale verbatim with manual: true', () => {
    const pageEdits = freezeAll(plan);
    const pageNumber = plan.pages[0].number;
    const frozen = pageEdits[pageNumber].frozen!;
    const manual: Placement = { ...frozen.placements.find(p => p.kind === 'runner')!, x: 1.123456, y: 2.345678 };
    frozen.placements = [manual, ...frozen.placements.filter(p => p.id !== manual.id)];
    frozen.scale = 0.019876;
    pageEdits[pageNumber].seed = 42;
    const snapshot = JSON.stringify(pageEdits);
    const result = planBook({ ...input, pageEdits });
    expect(result.stats.frozen).toBe(plan.pages.length);
    for (const page of result.pages) {
      expect(page.manual).toBe(true);
      expect(page.placements).toEqual(pageEdits[page.number].frozen!.placements);
      expect(page.scale).toBe(pageEdits[page.number].frozen!.scale);
      expect(page.placements).not.toBe(pageEdits[page.number].frozen!.placements);
    }
    expect(result.pages[0].seed).toBe(42);
    expect(JSON.stringify(pageEdits)).toBe(snapshot);
  });

  it.each(['runners', 'building'] as const)('ignores a frozen page when its %s no longer match', mismatch => {
    const pageEdits = freezeAll(plan);
    const target = plan.pages[0];
    const frozen = pageEdits[target.number].frozen!;
    if (mismatch === 'runners') frozen.runners.reverse();
    else frozen.building = 'A different building.png';
    frozen.placements = [];
    const result = planBook({ ...input, pageEdits });
    expect(result.pages[0].manual).toBeUndefined();
    expect(result.pages[0]).toEqual(target);
    expect(result.stats.frozen).toBe(plan.pages.length - 1);
  });

  // By design: a spread is one unit (its building frame lives on the left
  // page), so the UI always freezes both halves; a lone frozen half is
  // re-arranged together with its partner.
  it('re-arranges a spread when only one half is frozen', () => {
    const pageEdits = freezeAll(plan);
    const left = plan.pages.find(p => p.kind === 'spread-left')!;
    delete pageEdits[left.number + 1];
    const result = planBook({ ...input, pageEdits });
    const frozenLeft = result.pages.find(p => p.number === left.number)!;
    expect(frozenLeft.manual).toBeUndefined();
  });

  it('honors an explicit runnerScale on every page when it fits', () => {
    expect(plan.autoScale).toBe(false);
    expect(plan.scale).toBe(input.settings.runnerScale);
    expect(plan.pages.every(p => p.scale === input.settings.runnerScale && !p.shrunk)).toBe(true);
    expect(plan.runnerHeightIn).toBeCloseTo(105 * input.settings.runnerScale!, 9);
    expect(plan.letteringMm).toBeCloseTo(plan.runnerHeightIn * input.settings.captionFraction * 25.4, 9);
  });

  it('automatically sizes figure-like runners between one and eight inches', () => {
    const autoInput: PlanInput = { ...input, runners: input.runners.slice(0, 6), buildings: [], settings: { ...input.settings, runnerScale: null } };
    const automatic = planBook(autoInput);
    expect(automatic.autoScale).toBe(true);
    expect(automatic.runnerHeightIn).toBeGreaterThanOrEqual(1);
    expect(automatic.runnerHeightIn).toBeLessThanOrEqual(8);
    expect(automatic.stats.failed).toBe(0);
    expect(automatic.pages.flatMap(p => p.runners)).toEqual(autoInput.runners.map(r => r.id));
    checkMasks(autoInput, automatic);
  });

  it('is deterministic for the same input, excluding elapsed timing', () => {
    const snapshot = JSON.stringify(input);
    const again = planBook(input);
    // Wall-clock measurement is the only intentionally nondeterministic field.
    expect({ ...again, stats: { ...again.stats, ms: 0 } }).toEqual({ ...plan, stats: { ...plan.stats, ms: 0 } });
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  it('derives spread slots from filenames/aspect ratio and honors explicit edits', () => {
    const normal = asset('001 Normal.png', 'building', 100, 90);
    const named = asset('Bridge spread.png', 'building', 100, 90);
    const wide = asset('003 Wide.png', 'building', 300, 100);
    expect(buildingSlots([normal, named, wide])).toEqual([
      { id: normal.id, spread: false }, { id: named.id, spread: true }, { id: wide.id, spread: true },
    ]);
    expect(buildingSlots([normal, named, wide], { [normal.id]: { spread: true }, [named.id]: { spread: false }, [wide.id]: { spread: false } }))
      .toEqual([{ id: normal.id, spread: true }, { id: named.id, spread: false }, { id: wide.id, spread: false }]);
  });
});

describe('planBook crowds', () => {
  const base = fixture();
  const auto = { ...base, settings: { ...base.settings, runnerScale: null } };
  const crowd = (x: number, y: number, input = base): PlanInput => ({ ...input, settings: { ...input.settings, runnerOverlapX: x, runnerOverlapY: y } });
  const assets = new Map([...base.runners, ...base.buildings].map(a => [a.id, a]));

  // Pairwise ink overlap between runners on a page, as a share of the smaller drawing.
  function inkOverlap(plan: BookPlan): number {
    let worst = 0;
    for (const page of plan.pages) {
      const rs = page.placements.filter(p => p.kind === 'runner');
      const ink = rs.map(p => new Set(cells(rasterize(assets.get(p.id)!, page.scale), Math.round(p.x * G), Math.round(p.y * G)).map(([x, y]) => x * 10000 + y)));
      for (let i = 0; i < ink.length; i++) for (let j = 0; j < i; j++) {
        let shared = 0;
        for (const c of ink[i]) if (ink[j].has(c)) shared++;
        worst = Math.max(worst, shared / Math.min(ink[i].size, ink[j].size));
      }
    }
    return worst;
  }

  it('lets runners overlap more as the overlap goes up, and not at all when off', () => {
    const none = inkOverlap(planBook(base));
    const slight = inkOverlap(planBook(crowd(0.2, 0.2)));
    const lots = inkOverlap(planBook(crowd(0.5, 0.5)));
    const full = inkOverlap(planBook(crowd(1, 1)));
    expect(none).toBe(0);
    expect(slight).toBeGreaterThan(0);
    expect(lots).toBeGreaterThan(slight);
    expect(full).toBeGreaterThan(lots);
  });

  it('keeps every runner, the building clear, and the page edges in a crowd', () => {
    const input = crowd(0.5, 0.5);
    const plan = planBook(input);
    expect(plan.stats.failed).toBe(0);
    expect(plan.pages.flatMap(p => p.placements.filter(i => i.kind === 'runner').map(i => i.id)).sort()).toEqual(input.runners.map(a => a.id).sort());
    const { margin, pageW, pageH, gap } = input.settings;
    const gapCells = Math.round(gap * G);
    for (let i = 0; i < plan.pages.length; i++) {
      const page = plan.pages[i];
      const building = (page.kind === 'spread-right' ? plan.pages[i - 1] : page).placements.find(p => p.kind === 'building');
      const off = page.kind === 'spread-right' ? pageW : 0;
      const bCells = new Set<number>();
      if (building) {
        const a = assets.get(building.id)!;
        const bx = Math.round((building.x - margin - off) * G);
        const by = Math.round((building.y - margin) * G);
        for (const [x, y] of cells(rasterize(a, building.w / a.trim.w), bx, by)) bCells.add(x * 10000 + y);
      }
      for (const p of page.placements.filter(p => p.kind === 'runner')) {
        expect(p.x).toBeGreaterThanOrEqual(margin - 1e-6);
        expect(p.y).toBeGreaterThanOrEqual(margin - 1e-6);
        expect(p.x + p.w).toBeLessThanOrEqual(pageW - margin + 1e-6);
        expect(p.y + p.h).toBeLessThanOrEqual(pageH - margin + 1e-6);
        const x0 = Math.round((p.x - margin) * G);
        const y0 = Math.round((p.y - margin) * G);
        for (const [cx, cy] of cells(rasterize(assets.get(p.id)!, page.scale), x0, y0))
          for (let dy = -gapCells; dy <= gapCells; dy++) for (let dx = -gapCells; dx <= gapCells; dx++) {
            if (dx * dx + dy * dy > gapCells * gapCells + gapCells) continue;
            expect(bCells.has((cx + dx) * 10000 + cy + dy)).toBe(false);
          }
      }
    }
  });

  it('draws lower runners in front (later) on crowd pages', () => {
    const plan = planBook(crowd(0.5, 0.5));
    for (const page of plan.pages) {
      const bottoms = page.placements.filter(p => p.kind === 'runner').map(p => p.y + p.h);
      expect(bottoms).toEqual([...bottoms].sort((a, b) => a - b));
    }
  });

  it('restacks frozen hand placements and preserves that order in the InDesign layout', () => {
    const input = crowd(0.5, 0.5);
    const plan = planBook(input);
    const pageEdits = freezeAll(plan);
    for (const edit of Object.values(pageEdits)) edit.frozen!.placements.reverse();
    const restored = planBook({ ...input, pageEdits });
    const exportAssets = new Map([...input.runners, ...input.buildings].map(a => [`${a.kind}:${a.id}`, a]));
    const layout = toLayoutFile(restored, exportAssets, input.settings, { runners: 'runners', buildings: 'buildings' });
    for (let i = 0; i < restored.pages.length; i++) {
      const page = restored.pages[i];
      const bottoms = page.placements.filter(p => p.kind === 'runner').map(p => p.y + p.h);
      expect(bottoms).toEqual([...bottoms].sort((a, b) => a - b));
      expect(layout.pages[i].items.map(p => p.file)).toEqual(page.placements.map(p => p.id));
    }
  });

  it('keeps the automatic runner size when the overlap changes', () => {
    const plain = planBook(auto);
    expect(planBook(crowd(0.5, 0, auto)).scale).toBe(plain.scale);
    expect(planBook(crowd(0.85, 0.85, auto)).scale).toBe(plain.scale);
  });

  it('accepts its own crowd pages as legal while dragging', () => {
    const input = crowd(0.5, 0.5);
    const planner = new Planner(input);
    const plan = planner.plan();
    const byNo = new Map(plan.pages.map(p => [p.number, p]));
    for (const page of plan.pages) {
      const frame = (page.kind === 'spread-right' ? byNo.get(page.number - 1)! : page).placements.find(p => p.kind === 'building') ?? null;
      expect(planner.checkPage(page, frame)).toBe(true);
    }
    // The same crowd is illegal once overlap is switched off.
    const strict = new Planner(base);
    const crowded = plan.pages.find(p => p.placements.filter(i => i.kind === 'runner').length > 1)!;
    const frame = crowded.placements.find(p => p.kind === 'building') ?? null;
    expect(strict.checkPage(crowded, frame)).toBe(false);
  });
});
