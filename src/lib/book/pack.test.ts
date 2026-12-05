import { describe, expect, it } from 'vitest';
import { G, Grid, Sprite, dilate, erode, firstFit, gather, isLegal, makeRunner, rasterize, relax, squeeze, type Mask, type PackInput, type Positions } from './pack';

function mask(w: number, h: number, ink: (x: number, y: number) => boolean = () => true): Mask {
  return { w, h, m: Uint8Array.from({ length: w * h }, (_, i) => Number(ink(i % w, Math.floor(i / w)))) };
}

function cells(m: Mask, [x, y]: [number, number] = [0, 0]): Positions {
  const result: Positions = [];
  for (let my = 0; my < m.h; my++) for (let mx = 0; mx < m.w; mx++) {
    if (m.m[my * m.w + mx]) result.push([x + mx, y + my]);
  }
  return result;
}

// Independent scalar oracle: no Sprite.hits, isLegal, or dilate is used.
function naiveLegal(input: PackInput, positions: Positions): boolean {
  if (positions.length !== input.runners.length) return false;
  const allCells = input.runners.map((r, i) => cells(r.sprite.mask, positions[i]));
  for (let i = 0; i < positions.length; i++) {
    const [x, y] = positions[i];
    const { w, h } = input.runners[i].sprite.mask;
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x + w > input.w || y + h > input.h) return false;
    if (allCells[i].some(([cx, cy]) => input.blocked.get(cx, cy))) return false;
    for (let j = 0; j < i; j++) {
      const radius = Math.max(input.runners[i].haloR, input.runners[j].haloR);
      for (const [ax, ay] of allCells[i]) for (const [bx, by] of allCells[j]) {
        if ((ax - bx) ** 2 + (ay - by) ** 2 <= radius ** 2 + radius) return false;
      }
    }
  }
  return true;
}

function minimumClearance(input: PackInput, positions: Positions): number {
  const allCells = input.runners.map((r, i) => cells(r.sprite.mask, positions[i]));
  let best = Infinity;
  for (let i = 0; i < allCells.length; i++) for (let j = 0; j < i; j++) {
    for (const [ax, ay] of allCells[i]) for (const [bx, by] of allCells[j]) {
      best = Math.min(best, Math.hypot(ax - bx, ay - by));
    }
  }
  return best;
}

function page(gap = 2, variant = 0): PackInput {
  const w = 90;
  const h = 35;
  const blocked = new Grid(w, h);
  blocked.stamp(mask(18, 10, (x, y) => x < 8 || y < 4), variant * 13, 0);
  const shapes = [mask(7, 9), mask(10, 8, (x, y) => x < 4 || y > 4), mask(8, 9, (x, y) => x === 0 || x === 7 || y === 4), mask(5, 7)];
  return { w, h, blocked, building: blocked, runners: shapes.map((m, i) => makeRunner(`runner-${i}`, m, gap)) };
}

describe('rasterize', () => {
  it.each([0.013, 0.0625, 0.1, 0.25])('fully covers ceil(trim * scale * G) cells at scale %f', scale => {
    const a = { trim: { x: 10, y: 20, w: 73, h: 101 }, covW: 8, covH: 7, cov: new Uint8Array(56).fill(255) };
    const m = rasterize(a, scale);
    expect(m.w).toBe(Math.ceil(a.trim.w * scale * G));
    expect(m.h).toBe(Math.ceil(a.trim.h * scale * G));
    expect(m.m).toEqual(new Uint8Array(m.w * m.h).fill(1));
  });

  it('returns an empty mask for empty coverage, with at least a one-cell frame', () => {
    const a = { trim: { x: 0, y: 0, w: 10, h: 20 }, covW: 4, covH: 4, cov: new Uint8Array(16) };
    expect(rasterize(a, 0.1).m.every(v => v === 0)).toBe(true);
    expect(rasterize(a, 0)).toEqual({ w: 1, h: 1, m: new Uint8Array(1) });
  });

  it('conservatively retains every individual coverage cell when downsampling', () => {
    for (let i = 0; i < 64; i++) {
      const cov = new Uint8Array(64);
      cov[i] = 255;
      const m = rasterize({ trim: { x: 0, y: 0, w: 8, h: 8 }, covW: 8, covH: 8, cov }, 0.01);
      expect(m.m.some(v => v === 1)).toBe(true);
    }
  });

  it('pools ink across destination cells and obeys the coverage threshold', () => {
    const a = { trim: { x: 0, y: 0, w: 3, h: 1 }, covW: 2, covH: 1, cov: Uint8Array.of(255, 40) };
    expect([...rasterize(a, 1 / G).m]).toEqual([1, 1, 0]);
    expect([...rasterize(a, 1 / G, 39).m]).toEqual([1, 1, 1]);
  });
});

describe('mask morphology and Grid', () => {
  it('dilates a point, grows the frame, and preserves empty masks', () => {
    const point = mask(1, 1);
    expect(dilate(point, 1)).toEqual(mask(3, 3));
    const grown = dilate(point, 2);
    expect(grown).toEqual(mask(5, 5, (x, y) => (x - 2) ** 2 + (y - 2) ** 2 <= 6));
    expect(dilate(mask(2, 3, () => false), 2)).toEqual(mask(6, 7, () => false));
    expect(dilate(point, 0)).toBe(point);
  });

  it('erodes a solid rectangle and clears thin/empty shapes without changing its frame', () => {
    expect(erode(mask(5, 5), 1)).toEqual(mask(5, 5, (x, y) => x >= 1 && x <= 3 && y >= 1 && y <= 3));
    expect(erode(mask(5, 5), 2)).toEqual(mask(5, 5, (x, y) => x === 2 && y === 2));
    expect(erode(mask(1, 5), 1).m.every(v => v === 0)).toBe(true);
    expect(erode(mask(4, 3, () => false), 1)).toEqual(mask(4, 3, () => false));
    const original = mask(2, 2);
    expect(erode(original, 0)).toBe(original);
  });

  it('clips stamps at every edge and clones without sharing occupancy', () => {
    const g = new Grid(65, 4);
    g.stamp(mask(4, 4), -2, -2);
    g.stamp(mask(4, 4), 63, 2);
    for (let y = 0; y < g.h; y++) for (let x = 0; x < g.w; x++) {
      expect(g.get(x, y)).toBe((x < 2 && y < 2) || (x >= 63 && y >= 2));
    }
    expect(g.get(-1, 0)).toBe(false);
    expect(g.get(65, 0)).toBe(false);
    expect(g.get(0, 4)).toBe(false);
    const clone = g.clone();
    clone.stamp(mask(1, 1), 32, 1);
    expect(clone.get(32, 1)).toBe(true);
    expect(g.get(32, 1)).toBe(false);
  });
});

describe('Sprite.hits', () => {
  it('agrees with scalar overlap on seeded sparse masks at every bit shift and word boundary', () => {
    let seed = 0x12342135;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    let hits = 0;
    let misses = 0;
    for (const width of [1, 2, 17, 31, 32, 33, 63, 64, 65]) {
      const g = new Grid(160, 12);
      const occupancy = mask(g.w, g.h, () => random() < 0.025);
      g.stamp(occupancy, 0, 0);
      const m = mask(width, 3, () => random() < 0.2);
      // Force at least one bit, including the highest bit of a long mask.
      m.m[width - 1] = 1;
      const sprite = new Sprite(m);
      const offsets = [
        ...Array.from({ length: 32 }, (_, i) => i), 32, 33, 62, 63, 64, 65, 94, 95, g.w - width,
        ...Array.from({ length: 24 }, () => Math.floor(random() * (g.w - width + 1))),
      ];
      const ys = [0, 1, 5, 9, ...Array.from({ length: 6 }, () => Math.floor(random() * (g.h - m.h + 1)))];
      for (const x of offsets) for (const y of ys) {
        const expected = cells(m, [x, y]).some(([cx, cy]) => occupancy.m[cy * g.w + cx] !== 0);
        expect(sprite.hits(g, x, y), `width=${width}, x=${x}, y=${y}`).toBe(expected);
        if (expected) hits++; else misses++;
      }
    }
    expect(hits).toBeGreaterThan(0);
    expect(misses).toBeGreaterThan(0);
  });

  it('detects isolated leading and trailing bits across 32/64-bit boundaries', () => {
    for (const width of [1, 31, 32, 33, 63, 64, 65]) for (const x of [0, 30, 31, 32, 33, 63, 64, 65]) {
      for (const bit of [0, width - 1]) {
        const m = mask(width, 2, (mx, my) => mx === bit && my === 1);
        const sprite = new Sprite(m);
        const g = new Grid(160, 4);
        g.stamp(mask(1, 1), x + bit, 2);
        expect(sprite.hits(g, x, 1)).toBe(true);
        expect(sprite.hits(g, x, 0)).toBe(false);
        expect(new Sprite(mask(width, 2, () => false)).hits(g, x, 1)).toBe(false);
      }
    }
  });
});

describe('firstFit and relax', () => {
  it.each([false, true])('firstFit respects blocked cells, bounds, and independent halo checks (reverse=%s)', reverse => {
    for (const gap of [0, 1, 2, 3]) {
      const input = page(gap);
      const before = input.blocked.bits.slice();
      const positions = firstFit(input, reverse);
      expect(positions).not.toBeNull();
      expect(naiveLegal(input, positions!)).toBe(true);
      expect(input.blocked.bits).toEqual(before);
    }
  });

  it('honors reading direction and indexes reverse placements by runner', () => {
    const input: PackInput = { w: 12, h: 4, blocked: new Grid(12, 4), runners: [makeRunner('A', mask(2, 2), 1), makeRunner('B', mask(2, 2), 1)] };
    expect(firstFit(input)).toEqual([[0, 0], [3, 0]]);
    expect(firstFit(input, true)).toEqual([[7, 2], [10, 2]]);
  });

  it.each([false, true])('returns null for oversized, fully blocked, and halo-constrained pages (reverse=%s)', reverse => {
    const input: PackInput = { w: 4, h: 4, blocked: new Grid(4, 4), runners: [makeRunner('A', mask(5, 1), 0)] };
    expect(firstFit(input, reverse)).toBeNull();
    expect(firstFit({ ...input, runners: [makeRunner('A', mask(1, 5), 0)] }, reverse)).toBeNull();
    input.blocked.stamp(mask(4, 4), 0, 0);
    expect(firstFit({ ...input, runners: [makeRunner('A', mask(1, 1), 0)] }, reverse)).toBeNull();
    const tight: PackInput = { w: 4, h: 2, blocked: new Grid(4, 2), runners: ['A', 'B'].map(id => makeRunner(id, mask(2, 2), 1)) };
    expect(firstFit(tight, reverse)).toBeNull();
    expect(firstFit({ ...tight, runners: [] }, reverse)).toEqual([]);
  });

  it.each([0, 1, 2])('relax preserves legality and improves minimum pairwise clearance on synthetic page %i', variant => {
    const input = page(2, variant);
    const start = firstFit(input)!;
    expect(start).not.toBeNull();
    expect(naiveLegal(input, start)).toBe(true);
    const snapshot = start.map(p => [...p]);
    const opts = { rounds: 5, radius: 5, seed: 2135 + variant };
    const relaxed = relax(input, start, opts);
    expect(naiveLegal(input, relaxed)).toBe(true);
    expect(minimumClearance(input, relaxed)).toBeGreaterThanOrEqual(minimumClearance(input, start));
    expect(relax(input, start, opts)).toEqual(relaxed);
    expect(start).toEqual(snapshot);
  });

  it('leaves pinned runners and zero-round layouts untouched', () => {
    const input = page();
    const start = firstFit(input)!;
    expect(relax(input, start, { rounds: 0 })).toEqual(start);
    const result = relax(input, start, { rounds: 3, pinned: [true, false, true, false], seed: 1 });
    expect(result[0]).toEqual(start[0]);
    expect(result[2]).toEqual(start[2]);
    expect(naiveLegal(input, result)).toBe(true);
  });
});

describe('crowd footprints', () => {
  it('squeezes a shape toward its middle without changing its frame', () => {
    const full = mask(10, 20);
    const s = squeeze(full, 0.5, 0.25);
    expect([s.w, s.h]).toEqual([10, 20]);
    const ink = cells(s);
    expect(ink.length).toBe(5 * 15);
    expect(Math.min(...ink.map(([x]) => x))).toBe(2);
    expect(Math.max(...ink.map(([x]) => x))).toBe(6);
    expect(Math.min(...ink.map(([, y]) => y))).toBe(2);
    expect(squeeze(full, 0, 0)).toBe(full);
    // Thin details survive the squeeze (conservative resampling).
    const stick = mask(9, 9, (x) => x === 8);
    expect(cells(squeeze(stick, 0.5, 0)).length).toBeGreaterThan(0);
  });

  it('gathers overlapping runners toward the middle, legally, while plain runners never overlap', () => {
    const w = 60;
    const h = 40;
    const blocked = new Grid(w, h);
    const shapes = [mask(8, 12), mask(8, 12), mask(8, 12), mask(8, 12)];
    const input: PackInput = { w, h, blocked, building: blocked, runners: shapes.map((m, i) => makeRunner(`r${i}`, m, 0, { x: 0.5, y: 0 })) };
    const pos = gather(input)!;
    expect(pos).not.toBeNull();
    expect(isLegal(input, pos)).toBe(true);
    // Side by side, 8 wide with half overlap: the four fit within 4 * 4 + 4 columns of the middle.
    const xs = pos.map(([x]) => x);
    expect(Math.max(...xs) + 8 - Math.min(...xs)).toBeLessThanOrEqual(20);
    const plain: PackInput = { ...input, runners: shapes.map((m, i) => makeRunner(`r${i}`, m, 0)) };
    expect(isLegal(plain, pos)).toBe(false);
  });

  it('still keeps the whole drawing off the building in a crowd', () => {
    const w = 40;
    const h = 20;
    const blocked = new Grid(w, h);
    blocked.stamp(mask(20, 20), 0, 0);
    const input: PackInput = { w, h, blocked, building: blocked, runners: [makeRunner('a', mask(6, 6), 0, { x: 0.85, y: 0.85 })] };
    const [[x]] = gather(input)!;
    expect(x).toBeGreaterThanOrEqual(20);
    expect(isLegal(input, [[17, 5]])).toBe(false);
  });

  it.each([{ x: 1, y: 0 }, { x: 0, y: 1 }, { x: 1, y: 1 }])('allows complete overlap at %o without crossing buildings or page edges', overlap => {
    const blocked = new Grid(40, 30);
    blocked.stamp(mask(10, 30), 0, 0);
    const input: PackInput = { w: 40, h: 30, blocked, runners: ['a', 'b', 'c'].map(id => makeRunner(id, mask(8, 12), 0, overlap)) };
    const pos = gather(input)!;
    expect(pos[0]).toEqual(pos[1]);
    expect(pos[1]).toEqual(pos[2]);
    expect(isLegal(input, pos)).toBe(true);
    expect(isLegal(input, [[0, 0], ...pos.slice(1)])).toBe(false);
    expect(isLegal(input, [[35, 20], ...pos.slice(1)])).toBe(false);
  });

  it.each([{ x: 0.5, y: 0 }, { x: 0, y: 0.5 }])('squeezes only the selected axis at %o', overlap => {
    const input: PackInput = { w: 60, h: 60, blocked: new Grid(60, 60), runners: ['a', 'b'].map(id => makeRunner(id, mask(10, 10), 0, overlap)) };
    const alongX: [number, number][] = [[20, 20], [25, 20]];
    const alongY: [number, number][] = [[20, 20], [20, 25]];
    expect(isLegal(input, alongX)).toBe(overlap.x > 0);
    expect(isLegal(input, alongY)).toBe(overlap.y > 0);
  });
});
