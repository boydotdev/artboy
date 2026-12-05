// Pagination: decide which building and which runners go on every page.
//
// Rules (from Luke):
// - Runners run A–Z through the book; buildings follow the course order.
// - A page with a building holds `perBuildingPage` runners (5); a page with no
//   building holds `perPlainPage` (6).
// - Every building gets its page. A spread building takes a facing left+right
//   pair; if it would start on a right page, one plain (no-building) page is
//   inserted first so the spread lands correctly.
// - When the building pages can't hold every runner, extra plain pages are
//   spread evenly along the course (never bunched at the end).
// - Page 1 is a right page, so even page numbers are left pages.
import type { BuildingSlot, PageSlot } from './types';

export interface PaginateOptions {
  firstPage: number;
  perBuildingPage: number;
  perPlainPage: number;
}

export const sideOf = (page: number): 'left' | 'right' => (page % 2 === 0 ? 'left' : 'right');

/** Lay out the page sequence (no runners yet) for a given number of extra plain pages. */
function sequence(buildings: BuildingSlot[], extra: number, firstPage: number): PageSlot[] {
  const pages: PageSlot[] = [];
  let n = firstPage;
  const plain = (reason: PageSlot['plainReason']) => {
    pages.push({ number: n, side: sideOf(n), kind: 'plain', plainReason: reason, runners: [] });
    n++;
  };
  // Extra plain page j goes after building index floor((j + 1) * B / (extra + 1)) - 1,
  // i.e. evenly between buildings. With no buildings they are simply all the pages.
  const B = buildings.length;
  const extrasAfter = new Array<number>(B + 1).fill(0);
  for (let j = 0; j < extra; j++) {
    const at = B === 0 ? 0 : Math.min(B, Math.max(1, Math.floor(((j + 1) * B) / (extra + 1))));
    extrasAfter[at]++;
  }
  for (let k = 0; k < extrasAfter[0]; k++) plain('extra-runners');
  buildings.forEach((b, i) => {
    if (b.spread) {
      if (sideOf(n) === 'right') plain('spread-alignment');
      pages.push({ number: n, side: 'left', kind: 'spread-left', building: b.id, runners: [] });
      pages.push({ number: n + 1, side: 'right', kind: 'spread-right', building: b.id, runners: [] });
      n += 2;
    } else {
      pages.push({ number: n, side: sideOf(n), kind: 'building', building: b.id, runners: [] });
      n++;
    }
    for (let k = 0; k < extrasAfter[i + 1]; k++) plain('extra-runners');
  });
  return pages;
}

const capOf = (p: PageSlot, o: PaginateOptions) => (p.kind === 'plain' ? o.perPlainPage : o.perBuildingPage);

export function paginate(runners: string[], buildings: BuildingSlot[], o: PaginateOptions): PageSlot[] {
  const R = runners.length;
  let extra = 0;
  let pages = sequence(buildings, extra, o.firstPage);
  // Add plain pages until everyone fits. Alignment pages also add capacity, so
  // converge with a loop rather than a closed form.
  for (let guard = 0; guard < 10000; guard++) {
    const cap = pages.reduce((s, p) => s + capOf(p, o), 0);
    if (cap >= R || o.perPlainPage <= 0) break;
    extra += Math.max(1, Math.ceil((R - cap) / Math.max(1, o.perPlainPage)));
    pages = sequence(buildings, extra, o.firstPage);
  }
  // Spread the runners as evenly as the page capacities allow: each page gets
  // its share of cumulative capacity, so a little spare room is shared out
  // instead of leaving one sparse page at the end.
  const caps = pages.map((p) => capOf(p, o));
  const total = caps.reduce((a, b) => a + b, 0);
  let given = 0;
  let acc = 0;
  pages.forEach((p, i) => {
    acc += caps[i];
    const upto = total > 0 ? Math.min(R, Math.round((acc * R) / total)) : 0;
    const take = Math.max(0, Math.min(caps[i], upto - given));
    p.runners = runners.slice(given, given + take);
    given += take;
  });
  // Rounding can strand a runner or two; top up pages with spare room.
  for (let i = pages.length - 1; given < R && i >= 0; i--) {
    while (given < R && pages[i].runners.length < caps[i]) {
      // Insert keeping A–Z order: recompute this page's slice later.
      pages[i].runners.push('');
      given++;
    }
  }
  // Re-slice so the order stays strictly A–Z across pages after any top-up.
  let cursor = 0;
  for (const p of pages) {
    const len = p.runners.length;
    p.runners = runners.slice(cursor, cursor + len);
    cursor += len;
  }
  return pages;
}

/** Document page count: front matter + planned pages (Luke adds his outro/back pages after). */
export function documentPageCount(pages: PageSlot[], firstPage: number): number {
  return pages.length ? pages[pages.length - 1].number : firstPage - 1;
}
