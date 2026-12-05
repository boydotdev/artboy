# Artboy

**Batch-convert black-ink portrait scans into vivid orange-filled transparent PNGs — plus an automated marathon book layout engine with InDesign export.**

[![Live App](https://img.shields.io/badge/Live-art.boy.dev-f26b21?style=flat-square&logoColor=fff)](https://art.boy.dev)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)
[![Stack](https://img.shields.io/badge/Stack-React%20%C2%B7%20TypeScript%20%C2%B7%20Canvas%20%C2%B7%20IndexedDB%20%C2%B7%20Tesseract.js-18181b?style=flat-square)](#architecture--tech-highlights)

<p align="center">
  <img src="docs/screenshots/hero-editor.png" alt="Artboy batch editor converting a black-ink runner scan into an orange-filled transparent PNG" width="100%" />
</p>

## Showcase

<table>
  <tr>
    <td width="68%" align="center">
      <img src="docs/screenshots/book-mode.png" alt="Artboy Book Layout mode arranging orange runner illustrations alongside buildings and two-page bridge spreads" width="100%" />
      <br />
      <sub><b>Book Layout (<code>#book</code>)</b> — Automatic A–Z pagination, two-page landmark spreads, crowd packing, and InDesign ExtendScript export</sub>
    </td>
    <td width="32%" align="center">
      <img src="docs/screenshots/mobile-editor.png" alt="Artboy mobile touch editor showing full-figure portrait preview and one-tap Fix/Accept controls" width="100%" />
      <br />
      <sub><b>Mobile Review</b> — Touch-friendly Fix, Reopen, Border, Erase, and one-tap Accept workflow</sub>
    </td>
  </tr>
</table>

## Key Features

- **Automatic Ink-to-Orange Pipeline** — Hard-thresholds each scan, flood-fills the exterior background to transparent, and fills every ink-enclosed region with customizable brand orange (`#F26B21`) while keeping crisp black linework on top.
- **Multi-Up Scan Splitting** — Optionally splits 2-per-page or 4-per-page scanned sheets along the whitest gap between figures, with auto-cut top rule line removal and optional **Tesseract.js** OCR file naming.
- **Background Triage Queue** — Analyzes every import in the background (`src/lib/suggest.ts`), auto-accepting clean scans and surfacing issue badges on tricky drawings so review focuses only where needed.
- **Context-Aware `Fix` (`F`) + Precision Tools** — Tap orange to reopen, tap white to seal and fill, or tap detached specks to erase under a component safety guard — alongside explicit **Reopen** (`R`), **Border** (`B`), **Erase** (`E`), **Cut** (`X`), **Graft** (`G`), **Crop** (`C`), and a stray-candidate review queue.
- **Verified ZIP Handoff** — Exports accepted transparent PNGs as a ZIP with source/edit fingerprints and resumable cached renders, allowing safe **Delete exported** cleanup only for unchanged items.
- **Marathon Book Layout (`#book`)** — Drop in folders of runner PNGs and landmark buildings to auto-paginate facing spreads (including two-page wide/bridge spreads), tune crowd overlap and runner sizing, manually tweak pages, and download a standalone `Build Marathon Book.jsx` Adobe InDesign ExtendScript.

## Architecture & Tech Highlights

| Layer | Details |
| --- | --- |
| **Image Engine** | Pure browser HTML5 Canvas 2D pixel pipeline for Otsu thresholding, edge flood-fill, gap sealing, stray-component safety guards, and PNG rendering |
| **Local Persistence** | IndexedDB (`idb-keyval`) stores raw scans, edit layers, cached final renders, export receipts, and book-mode trim/coverage analyses |
| **Book Packing** | `src/lib/book/` (`paginate.ts`, `pack.ts`, `plan.ts`, `indesign.ts`) rasterizes figures to a 16 cells/in grid, runs soft-clearance relaxation, and emits ASCII-safe InDesign scripts |
| **Specification** | Full algorithm design, triage heuristics, and UX rationale are documented in [`SPEC.md`](SPEC.md) |

## Local Development

```sh
npm ci
npm run dev        # Start Vite dev server at http://localhost:5173
```

### Build & Verification

```sh
npm run typecheck  # TypeScript check (tsc --noEmit)
npm run test       # Run Vitest suite
npm run build      # Production static bundle in dist/
npm run preview    # Preview the built app locally
```

Optional analytics can be configured at build time with `VITE_UMAMI_ORIGIN` and `VITE_UMAMI_WEBSITE_ID`.

## License

Released under the [MIT License](LICENSE).
