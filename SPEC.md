# Artboy — technical spec

## The problem

My brother is an illustrator producing **hundreds of ink portraits** (mostly runners, e.g. for a
"2014 London Marathon" series). Each portrait is a black ink drawing on white paper, usually with a
label bubble containing the runner's name and a fact. He needs to turn each scan into a **flat-orange
filled figure with the black linework preserved, on a transparent background**, which he then drops
onto his own backgrounds with his signature.

He currently does this by hand in an image editor:

1. **Contrast** the scan hard so it's pure black-and-white (0s and 1s).
2. **Segment** the figure + label out (magic-wand style). Drawings are made to be easy to segment,
   but this step is lossy: borders can be wrong.
3. **Fill** the selected figure and label bubble with orange, behind the linework.

Two things go wrong repeatedly, and both need either perfection or fast course-correction:

- **Missing border** — a gap in the ink outline lets the fill "leak," so part of the figure is left
  unfilled (or the whole selection blows out).
- **Interior background wrongly filled** — an enclosed pocket that should stay background (a gap
  between an arm and the torso, the counter of a letter) gets filled orange.

He wants to **batch-upload scans, rip through them in a purpose-built review UI** — accept the good
ones, and use exactly two tools for the two problems above — then **download the finished PNGs**.

## Core idea

Run an **automatic first pass** on every scan, then give a tight human-in-the-loop review UI with
**two correction tools** that map one-to-one onto the two failure modes.

The automatic pass makes the two problems fall out *symmetrically*, which is what makes the tooling
clean:

1. Threshold the grayscale scan → binary ink mask (ink = 1, paper = 0). Otsu default + manual slider.
2. Optionally **auto-bridge hairline gaps** with a small morphological close (radius slider).
3. **Flood-fill the background inward from the image edges**, through paper only. Everything the flood
   reaches is true background.
4. **Everything the flood cannot reach** — the ink itself and every pocket enclosed by ink — is the
   fill region.
5. Render: transparent everywhere; **orange** where the fill region is paper; **black** where it's ink
   (linework drawn on top of the fill). Output is RGBA at the scan's native resolution.

Given that pass:

- **Missing border** ⇒ the "outside" leaks *into* the figure, so a chunk is left un-filled.
  **Fix:** the *Border* tool — draw a short black stroke to close the gap, and the fill recomputes.
- **Interior background wrongly filled** ⇒ an enclosed pocket is orange when it should be transparent.
  **Fix:** the *Reopen* tool — click the pocket and it becomes background again.

Letter counters inside the orange label bubble read fine (orange counter behind a black letter on an
orange bubble), so they don't need per-letter fixing. The real correction load is a handful of clicks
per image, which is what makes "ripping through" hundreds feasible.

## Output

- **RGBA PNG**, native scan resolution.
- Black linework preserved, orange fill behind it, everything else fully transparent.
- Fill color is configurable (default a warm orange, `#F26B21`); his process handles background,
  signature, and resizing afterward.
- Bulk export = a ZIP of all **accepted** images, named from the source files.

## Architecture (v1 — client-only)

Because we stop at transparent PNGs and there's no login, **v1 has no backend**:

- **Single-page app** (React + TypeScript + Vite). All image processing runs in the browser on typed
  arrays (`Uint8Array` masks), so edits are instant and the art never leaves the machine.
- **Persistence:** IndexedDB. We store, per image, only the original blob + a tiny **edit record**
  (threshold, close radius, border strokes as polylines, reopen points, fill color, status). Derived
  masks are recomputed on load, so state is compact and fully reconstructable. Nothing is stored as
  giant bitmaps.
- **Deploy:** Vite emits a static site served by nginx.

### Why not a backend now
"Upload a ton, review over time, download PNGs" is satisfied by IndexedDB for a single user on one
machine, and it's simpler, cheaper, and more private. A server-backed mode (durable cross-device
batches, shared review) is a clean phase-2 addition under `backend/` (FastAPI + SQLite + `/data`
volume, matching house style) if he ever wants it.

## Data model (client)

```ts
type Point  = { x: number; y: number };
type Stroke = { points: Point[]; size: number };

type Graft  = { src: Point[]; dx: number; dy: number };

interface Edits {
  threshold: number;    // 0–255; ink where gray < threshold
  closeRadius: number;  // morphological close radius (auto-bridge gaps), 0 = off
  strokes: Stroke[];    // Border-tool strokes that close gaps
  reopens: Point[];     // points reopened back to background
  grafts?: Graft[];     // Graft-tool moves (see "Graft / Move part" below)
  color: string;        // fill hex
}

interface StoredImage {
  id: string; name: string; blob: Blob;
  edits: Edits; status: 'pending' | 'accepted'; order: number;
}
```

## Image pipeline (`src/lib/pipeline.ts`)

- `decode(blob)` → `ImageData`; `toGray(imageData)` → `Uint8ClampedArray`.
- `otsu(gray)` → default threshold. `binarize(gray, t)` → ink mask.
- `rasterizeStrokes(w, h, strokes)` → stroke mask (thick lines).
- `close(mask, w, h, r)` → separable binary morphological close (auto-bridge).
- `computeBackground(ink, w, h)` → flood-fill from borders through paper.
- `computeFill(ink, bg, reopens, w, h)` → fill region minus reopened pockets.
- `renderToImageData(w, h, ink, fill, rgb)` → RGBA (black ink / orange fill / transparent).
- `exportPNG(imageData)` → `Blob`.

Everything is deterministic given `Edits`, so undo is just popping the last edit and recomputing.

## Review UX

- **Filmstrip** of all images with status (pending / accepted).
- **Editor** canvas with zoom (wheel) + pan, showing the live result on white (toggle: original scan /
  transparency checker).
- **Tools:** Border (draw to close gaps), Reopen (click a pocket to make it background). Plus a
  threshold slider, close-radius slider, brush size, fill color, and undo.
- **Keyboard-first:** accept + next, prev/next, tool switch, undo — so it's fast to rip through.
- **Export:** current image as PNG, or all accepted as a ZIP.

## Graft / Move part tool

The artist sometimes draws a **replacement body part** (a foot, hand, or face) off
to the side of the figure, meaning it to replace the corresponding part on the
main drawing. The **Graft** tool (`G`) makes that fiddly manual move a
tap-drag-drop, staying fully manual (nothing is auto-detected):

1. **Press** a detached ink component → it lifts as a translucent ghost.
2. **Drag** it over the target region on the figure (the ghost follows the
   pointer, with a dashed drop box).
3. **Release** → the component's ink is removed from its origin, stamped at the
   drop, the new seam is sealed, and the fill recomputes so the grafted part
   fills orange like the rest.

**Edit shape.** `Graft = { src: Point[]; dx: number; dy: number }`, an optional
`grafts?: Graft[]` on `Edits` (legacy IndexedDB records without it still load;
`defaultEdits` seeds `[]`). `src` is the lifted component's **member pixel
coordinates** in image space at pick time; `dx,dy` is the translation from pick
origin to drop point. Storing the full pixel list keeps an arbitrary-shaped part
faithful and fully reconstructable from `Edits` alone.

**Pipeline (`computeMasks`).** After edge/despeckle cleanup and before the
flood: `applyGrafts` clears each graft's `src` ink (like a cutout — the origin
heals as if never drawn) and stamps the same pixels at `src + (dx,dy)`;
`graftSealStrokes` then probes paper pixels adjacent to the stamped part with the
existing `localSealStrokes` and ORs any closing strokes into the ink, so the seam
against the figure closes and the region fills. `computeBackground` + `computeFill`
run normally afterwards.

**Picking (`liftComponentAt`).** A sibling of `eraseComponentAt`: same scale-aware
snap-to-nearest-ink, 8-connected flood-grow, and guards (refuses the figure —
some other component must be ≥2× bigger — and refuses components sitting on the
orange fill), but it returns the component's **member pixel coords** (+ rep point
+ bbox) for the ghost and the committed `src`.

## Build milestones

1. **Core pipeline** (threshold → fill → render → export) — the crux. ✅ first
2. **Working client editor**: import many, auto-pass, two tools, threshold/close/brush, undo, accept,
   prev/next, export current + ZIP, IndexedDB persistence. ✅ first cut
3. Zoom/pan polish, keyboard shortcuts, per-image processed thumbnails.
4. Nice-to-haves: manual orange brush/eraser escape hatch, despeckle, "reopen all small pockets",
   batch export naming options.
5. (Optional) phase-2 backend for durable/shared batches.

## Crossout detector (suggest-only marker)

When the artist writes the runner's name in a label box, rejects it, **crosses it
out**, and writes a second box, the struck box must be removed so the *surviving*
box is what auto-name/OCR reads. `crossoutCandidates` in `src/lib/suggest.ts`
detects this with **pure geometry — no model calls** (the project's hard lesson:
VLM marker triage loses to geometry here).

A crossed-out box is a horizontal cluster of small letter-blobs (found by
`textRowGroups`, adapted from the stray text-row logic) struck through by one
**long, thin, roughly-straight stroke**. Reusing the connected components from
`analyzeAll`'s `strays`, the longest cluster member is the strike candidate and
the rest are letters; it's flagged only when the strike is:

- **long** — length & horizontal coverage ≥ `CROSSOUT_LEN_FRAC` (0.7) of the letters' width;
- **thin** — avg thickness (`area / length`) ≤ `CROSSOUT_MAX_THICK_FRAC` (0.5) of letter height, so a pen line, not a filled bar;
- **overlaid / off-baseline** — its vertical center sits inside the letters' middle band (`CROSSOUT_STRIKE_LO..HI`, 0.15–0.85): a strike-*through*, not an under/overline;
- clearly longer than a single glyph (`CROSSOUT_MIN_LEN_VS_LETTER`).

A **survivor guard** drops any candidate whose erase box overlaps a *different*
text cluster, so erasing the struck box can never nuke the surviving one. All
thresholds are **conservative and trace-tunable** — there is no live crossout
trace yet, so the detector errs toward precision (better to miss than to falsely
erase a real box).

The candidate surfaces as a **cyan `X` marker** behind the `AUTO_SUGGEST` flag
(nothing auto-applied); tapping it erases the **whole struck box** (stroke +
lettering) via `strayErasePolygon` → `edits.erases`, then masks recompute. The
handoff to auto-name is automatic: OCR already ignores crossed-out text, and once
the struck box is erased the survivor is what remains to read (follow-up: nothing
extra to wire).

Evals (additive, in `experiments/agent-prompts/`): `crossout-eval.ts` replays the
8 real trace portraits — **0 flags, 0 false positives** (the trace holds no
slash-over-letters crossout; its erases are vertical-stroke clusters / speckle /
a divider band); `crossout-unit.ts` confirms the geometry fires on synthetic
diagonal & horizontal strikes and stays silent on plain rows, underlines, thick
bars, and too-few-letter clusters.

## Text-box remover (batch, finished PNGs)

Luke asked to strip the name boxes from ~1000 finished runner PNGs. **Remove text boxes**
(sidebar button, mobile Files sheet, or the `#remove-boxes` link) is a standalone batch panel
(`src/BoxRemover.tsx`). Drop PNGs or a whole folder, every box is removed automatically in Web
Workers (`lib/textBoxWorker.ts` → `lib/textBoxJob.ts`), review the grid, then download one ZIP.
Huge batches are split into ≤400 MB ZIP parts. Nothing is uploaded. It does not touch the scan
library or IndexedDB.

Detection (`lib/textBoxes.ts`, pure typed arrays) works on the finished image's classes:
transparent or border-connected white = background, dark = ink, everything else = fill. A
4-connected fill region is a **label box** when, together with everything it encloses (letters,
counters), it is box-shaped (≥0.87 of its convex hull and ≥0.76 of its min-area rectangle),
holds ≥4 letter-sized enclosed ink blobs, and covers 0.15–20% of the image. Fill slivers inside
a box's hull (strike-throughs, split halves) are merged in. On the 18 recorded exports, every
box scored ≥0.91 / ≥0.81 / ≥6 letters and the most box-like non-box scored 0.84 / 0.71 / 5.

Removal clears the box and its contents, then outline ink within `2.5 × stroke width` of it,
**except** ink about as close to other fill as to the box. That is a wall shared with the
runner, and at least its runner-side half always survives. Ink deep inside the box that still
joins the runner (a hand holding the sign) is kept, and box fill it encloses is restored.
Orphaned outline fragments and anti-aliased fringe are swept. Output goes transparent, or white
when the PNG sits on a white page. Evals: `scripts/textbox-eval.ts` (19/19 boxes on the 18
exports, 0 false positives re-running on its own output, same results at 2.5× scale);
unit tests in `lib/textBoxes.test.ts`.
