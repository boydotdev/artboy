// Turn a planned book into the layout file the InDesign script consumes.
import type { BookLayoutFile, LayoutPage } from './layoutFile';
import { documentPageCount } from './paginate';
import type { BookPlan } from './plan';
import type { BookAsset, BookSettings } from './types';

export function toLayoutFile(
  plan: BookPlan,
  assets: Map<string, BookAsset>,
  s: BookSettings,
  folders: { runners: string; buildings: string },
): BookLayoutFile {
  const round = (v: number) => Math.round(v * 10000) / 10000;
  const pages: LayoutPage[] = plan.pages.map((p) => ({
    number: p.number,
    side: p.side,
    kind: p.kind,
    items: p.placements.map((pl) => {
      const a = assets.get(`${pl.kind}:${pl.id}`);
      if (!a) throw new Error(`Missing drawing ${pl.id}`);
      return {
        file: a.file,
        kind: pl.kind,
        x: round(pl.x),
        y: round(pl.y),
        w: round(pl.w),
        h: round(pl.h),
        ...(pl.spread ? { spread: true } : {}),
        src: { w: a.srcW, h: a.srcH, trim: { ...a.trim } },
      };
    }),
  }));
  return {
    version: 1,
    generator: 'artboy-book',
    createdAt: new Date().toISOString(),
    page: { width: s.pageW, height: s.pageH, margin: s.margin, bleed: s.bleed },
    firstPage: s.firstPage,
    totalPages: Math.max(s.firstPage - 1, documentPageCount(plan.pages, s.firstPage)),
    folders,
    pages,
  };
}
