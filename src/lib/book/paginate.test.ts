import { describe, expect, it } from 'vitest';
import { documentPageCount, paginate, sideOf, type PaginateOptions } from './paginate';
import type { BuildingSlot, PageSlot } from './types';

const options: PaginateOptions = { firstPage: 6, perBuildingPage: 5, perPlainPage: 6 };
const runners = (n: number) => Array.from({ length: n }, (_, i) => `Runner ${String(i).padStart(4, '0')}.png`);
const singles = (n: number): BuildingSlot[] => Array.from({ length: n }, (_, i) => ({ id: `Building ${i}`, spread: false }));
const capacity = (p: PageSlot, o: PaginateOptions) => p.kind === 'plain' ? o.perPlainPage : o.perBuildingPage;

function checkPages(pages: PageSlot[], ids: string[], buildings: BuildingSlot[], o = options) {
  const placed = pages.flatMap(p => p.runners);
  expect(placed).toEqual(ids);
  expect(new Set(placed).size).toBe(ids.length);
  expect(pages.reduce((sum, p) => sum + capacity(p, o), 0)).toBeGreaterThanOrEqual(ids.length);
  expect(pages.filter(p => p.kind === 'building' || p.kind === 'spread-left').map(p => p.building))
    .toEqual(buildings.map(b => b.id));
  pages.forEach((p, i) => {
    expect(p.number).toBe(o.firstPage + i);
    expect(p.side).toBe(p.number % 2 === 0 ? 'left' : 'right');
    expect(p.runners.length).toBeLessThanOrEqual(capacity(p, o));
    if (p.kind === 'plain') {
      expect(p.building).toBeUndefined();
      expect(['extra-runners', 'spread-alignment']).toContain(p.plainReason);
    } else expect(p.plainReason).toBeUndefined();
    if (p.kind === 'spread-left') {
      expect(p.number % 2).toBe(0);
      expect(p.side).toBe('left');
      expect(pages[i + 1]).toMatchObject({ kind: 'spread-right', building: p.building, number: p.number + 1, side: 'right' });
    }
    if (p.kind === 'spread-right') expect(pages[i - 1]).toMatchObject({ kind: 'spread-left', building: p.building });
    if (p.plainReason === 'spread-alignment') {
      expect(p.side).toBe('right');
      expect(pages[i + 1]?.kind).toBe('spread-left');
    }
  });
  for (const kind of ['plain', 'building', 'spread-left', 'spread-right'] as const) {
    const counts = pages.filter(p => p.kind === kind).map(p => p.runners.length);
    // Cumulative proportional allocation can differ by two after rounding.
    if (counts.length) expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(2);
  }
}

describe('paginate', () => {
  it('distributes a 1,100-runner / 200-building book in order, with extra pages along the course', () => {
    const ids = runners(1100);
    const buildings = singles(200);
    const pages = paginate(ids, buildings, options);
    checkPages(pages, ids, buildings);
    const extraIndices = pages.flatMap((p, i) => p.plainReason === 'extra-runners' ? [i] : []);
    expect(extraIndices).toHaveLength(Math.ceil((1100 - 200 * 5) / 6));
    expect(pages).toHaveLength(217);
    expect(extraIndices[0]).toBeLessThan(pages.length * 0.9);
    expect(extraIndices[extraIndices.length - 1]).toBeGreaterThan(pages.length * 0.8);
    extraIndices.slice(1).forEach((index, i) => expect(index - extraIndices[i]).toBeGreaterThan(1));
    const intervals = [extraIndices[0] + 1, ...extraIndices.slice(1).map((x, i) => x - extraIndices[i]), pages.length - 1 - extraIndices[extraIndices.length - 1]];
    expect(Math.max(...intervals) - Math.min(...intervals)).toBeLessThanOrEqual(2);
  });

  it('needs no plain pages when single-building capacity is sufficient', () => {
    const ids = runners(1000);
    const buildings = singles(200);
    const pages = paginate(ids, buildings, options);
    checkPages(pages, ids, buildings);
    expect(pages.every(p => p.kind === 'building' && p.runners.length === 5)).toBe(true);
  });

  it.each([
    { firstPage: 6, prefix: 0, aligned: true },
    { firstPage: 6, prefix: 1, aligned: false },
    { firstPage: 7, prefix: 0, aligned: false },
    { firstPage: 7, prefix: 1, aligned: true },
  ])('inserts exactly the needed spread alignment page: $firstPage, prefix $prefix', ({ firstPage, prefix, aligned }) => {
    const buildings = [...singles(prefix), { id: 'Bridge', spread: true }, { id: 'Next spread', spread: true }];
    const o = { ...options, firstPage };
    const pages = paginate([], buildings, o);
    checkPages(pages, [], buildings, o);
    expect(pages.filter(p => p.plainReason === 'spread-alignment')).toHaveLength(aligned ? 0 : 1);
    expect(pages.map(p => p.kind)).toEqual([
      ...Array.from({ length: prefix }, () => 'building'),
      ...(aligned ? [] : ['plain']), 'spread-left', 'spread-right', 'spread-left', 'spread-right',
    ]);
  });

  it('balances a sparse book while retaining every building', () => {
    const ids = runners(17);
    const buildings = singles(20);
    const pages = paginate(ids, buildings, options);
    checkPages(pages, ids, buildings);
    expect(pages).toHaveLength(20);
    expect(pages.every(p => p.runners.length <= 1)).toBe(true);
  });

  it.each([0, 1, 6, 12, 13, 37])('handles %i runners and no buildings without losing runners', n => {
    const ids = runners(n);
    const pages = paginate(ids, [], options);
    checkPages(pages, ids, []);
    expect(pages).toHaveLength(Math.ceil(n / 6));
    expect(pages.every(p => p.plainReason === 'extra-runners')).toBe(true);
  });

  // By design: spare room is shared out evenly, so 13 runners on three plain
  // pages read as 4/5/4 rather than leaving a lonely single runner at the end.
  it('balances plain-only pages instead of leaving a short last page', () => {
    const counts = paginate(runners(13), [], options).map(p => p.runners.length);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(13);
    expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
  });

  it('retains empty single and spread building pages when there are no runners', () => {
    const buildings = [...singles(1), { id: 'Bridge', spread: true }, ...singles(1).map(b => ({ ...b, id: 'Last' }))];
    const pages = paginate([], buildings, options);
    checkPages(pages, [], buildings);
    expect(pages.every(p => p.runners.length === 0)).toBe(true);
    expect(pages.filter(p => p.plainReason === 'extra-runners')).toHaveLength(0);
  });

  it('preserves pagination invariants over 200 seeded configurations', () => {
    let seed = 0x2135;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    for (let trial = 0; trial < 200; trial++) {
      const buildings = singles(Math.floor(random() * 35)).map(b => ({ ...b, spread: random() < 0.35 }));
      const ids = runners(Math.floor(random() * 400));
      const o = { firstPage: 1 + Math.floor(random() * 12), perBuildingPage: 1 + Math.floor(random() * 7), perPlainPage: 1 + Math.floor(random() * 8) };
      const pages = paginate(ids, buildings, o);
      checkPages(pages, ids, buildings, o);
      expect(paginate(ids, buildings, o)).toEqual(pages);
    }
  });
});

it('counts front matter and treats page one as a right page', () => {
  expect(sideOf(1)).toBe('right');
  expect(sideOf(6)).toBe('left');
  expect(documentPageCount([], 6)).toBe(5);
  expect(documentPageCount(paginate(runners(7), [], options), 6)).toBe(7);
});
