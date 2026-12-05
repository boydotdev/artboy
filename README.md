# Artboy

A browser tool for turning black-ink portrait scans into **orange-filled figures with the linework
preserved, on a transparent background** — built for batch work: upload a pile of scans, rip through
them with two purpose-built correction tools, download the finished PNGs.

[Open Artboy](https://art.boy.dev). Built with React, TypeScript, Vite, Canvas, IndexedDB, and Tesseract.js.

See [SPEC.md](./SPEC.md) for the full design and rationale.

## What it does

1. Auto-processes each scan: hard threshold → flood-fill the background from the edges → everything
   enclosed by ink becomes the orange fill, with the black linework on top, background transparent.
2. **Triages every import in the background** (`src/lib/suggest.ts`): scans with no detected issues
   are auto-accepted (blue ✓); the rest get an issue-count badge so review time goes only where it's
   needed. The filmstrip footer tracks the remaining review queue, and **Review next** jumps directly
   to pending work even when grouped sessions are folded.
3. **Fix** (`F`) is the default context-aware tap: orange reopens, white seals and fills, and detached
   ink is erased only when the component safety guard approves. **Border**, **Reopen**, and **Erase**
   remain explicit `B`/`R`/`E` overrides. A one-at-a-time stray queue is available for deliberate
   erase/keep/graft decisions; it never auto-deletes detached semantic parts.
4. Edit the output name inline, accept (`A` or a quick `Space` tap), and export accepted images as a
   ZIP. Artboy stores a successful handoff receipt with exact source/edit/asset fingerprints; only
   unchanged receipt members are eligible for **Delete exported**. Interrupted exports persist and
   resume from cached final renders.

Scan processing and project storage run in the browser with IndexedDB. Optional AI-assisted tools use the configured external provider.

## Develop

```bash
npm ci
npm run dev        # http://localhost:5173
npm run build      # static build to dist/
npm run typecheck  # tsc --noEmit
```

## Book layout (`#book`)

Lay out a marathon illustration book: drop in the runners folder and the buildings folder,
review every spread, export an InDesign script. Open it from **Book layout** in the sidebar
or at [Artboy Book](https://art.boy.dev/#book). Code: `src/BookMode.tsx` (UI) and `src/lib/book/` (engine).

- **Pagination** (`paginate.ts`): runners A–Z by file name (= first name), buildings in course
  order by file name. A building page defaults to 5 runners and a plain page to 6. Both counts
  can be set to any positive whole number, with no upper limit, for crowded cover pages.
  Every building gets a page. A building with "spread" in its name, or one wider than 2.4:1,
  takes a facing left+right pair. If it would start on a right page, a plain page goes in first.
  Extra plain pages are spread evenly through the book. Page 1 is a right page, and runner pages
  start at page 6 (a left page) by default.
- **Packing** (`pack.ts`, `plan.ts`): drawings are rasterized to a 16-cells-per-inch grid using
  their real shape. Placement is first-fit in reading order, then a relaxation pass spreads
  runners out by soft clearance. Runners stay at least `gap` apart (1/8 in) and clear of the
  building. One book-wide runner size is used. Automatic size is the 5th-percentile page
  capacity × 0.93, and the flagged pages shrink individually. Each building grows until its
  runners stop fitting (between the min and max height settings), anchored top-outer.
  Lettering is estimated as runner height × 1/23, with a 2.2 mm
  floor.
- **Crowds** (`runnerOverlapX` / `runnerOverlapY`): runners may overlap side by side and/or top
  to bottom (Not touching 0 · Slightly 0.2 · A lot 0.5 · Completely 1 of their own
  width/height). Runners then collide with each other through a squeezed, centred copy of their
  shape (`squeeze`), still see the building and page edges with their whole drawing, and drop the
  runner gap. Completely removes the runner exclusion area so drawings can stack at the same
  position. `gather` places them nearest the middle of the page's free space (the re-roll seed
  shuffles the order). Lower runners are drawn and exported in front. Automatic size is
  computed as if they could not overlap, so changing the overlap does not resize them.
- **Export** (`exportLayout.ts`, `indesign.ts`): *Build Marathon Book.jsx* is one ExtendScript
  file with the layout embedded. It is ASCII-escaped so accented names survive. It asks for the
  two folders and builds an 8.5×11 facing-pages document with margins and bleed. Pages before
  the first runner page are left blank. Images are linked and sized by their trim box, on
  Runners/Buildings layers. Missing files become red named frames, and one Undo reverts the
  whole build. The exporter has automated coverage against a mocked InDesign DOM.
- **Persistence**: settings, building edits (spread on/off, side) and page edits (re-roll seed,
  frozen hand placements) live in `localStorage` (`artboy:book:v1`). Per-file analysis
  (trim, coverage grid, preview) is cached in IndexedDB (`artboy-book`), so re-choosing the
  same folders is fast.
## Release notes

User-facing changes live in [`src/releaseNotes.ts`](./src/releaseNotes.ts), newest first. Before a
feature release, prepend one stable, unique release ID plus a short plain-language summary. Artboy
shows the newest entry once per browser, remembers dismissal in local storage, and keeps every entry
available from **✦ What's new** in the header. Changing an existing ID will intentionally show that
release again, so edit copy in place without changing its ID unless another notification is wanted.

## Optional analytics

Set `VITE_UMAMI_ORIGIN` and `VITE_UMAMI_WEBSITE_ID` before starting Vite or building. Book feedback stays available as a copyable report when analytics is disabled.
