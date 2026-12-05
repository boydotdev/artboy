// Book mode: shared types for the marathon-book planner.
//
// Units: everything the planner exposes is in INCHES on the page trim, with the
// origin at the trim's top-left corner and y growing downward. Source drawings
// keep their own pixel units; a placement's scale converts between the two.

/** What the planner needs to know about one drawing (runner or building). */
export interface BookAsset {
  /** Stable id: the file name (unique within its folder). */
  id: string;
  /** File name exactly as on disk, e.g. "Ajani Lumley.png". */
  file: string;
  kind: 'runner' | 'building';
  /** Full source size in pixels. */
  srcW: number;
  srcH: number;
  /** Visible drawing inside the source (stray specks ignored), in source px. */
  trim: { x: number; y: number; w: number; h: number };
  /**
   * Coverage grid of the trimmed drawing: covW × covH cells, row-major,
   * 0 (empty) … 255 (fully inked/filled). Each cell spans trim.w / covW source
   * px horizontally and trim.h / covH vertically.
   */
  cov: Uint8Array;
  covW: number;
  covH: number;
}

export type BuildingSide = 'outer' | 'inner' | 'left' | 'right';

export interface BookSettings {
  pageW: number; // 8.5
  pageH: number; // 11
  margin: number; // 0.25
  bleed: number; // 0.25 (InDesign document bleed; the planner never draws into it)
  /** Document page number of the first runner page (pages before it are front matter). */
  firstPage: number; // 6
  /** Runners on a page that has a building. */
  perBuildingPage: number; // 5
  /** Runners on a page with no building. */
  perPlainPage: number; // 6
  /** Book-wide runner scale in inches per source pixel; null = automatic. */
  runnerScale: number | null;
  /** Clear space kept between runners (inches). */
  gap: number; // 0.125
  /**
   * Crowds: how much a runner may overlap its neighbours side by side (x) and
   * one above the other (y), as a fraction of its own width / height.
   * 0 = never touching (the gap applies); anything above gathers the page's
   * runners into an overlapping crowd.
   */
  runnerOverlapX: number; // 0
  runnerOverlapY: number; // 0
  /** How far runners may cut into a building's drawing (inches; 0 = stay fully clear). */
  buildingOverlap: number; // 0
  /** Single-page building size limits, as fractions of the live area. */
  buildingMaxH: number; // 0.5
  buildingMinH: number; // 0.28
  buildingMaxW: number; // 0.8
  /** Spread (two-page) building height limits, as fractions of the live height. */
  spreadMaxH: number; // 0.55
  spreadMinH: number; // 0.22
  /** Where a single-page building sits: 'outer' = left on left pages, right on right pages. */
  buildingSide: BuildingSide;
  /** Smallest acceptable lettering (mm) for runner name signs; pages below are flagged. */
  minLetteringMm: number; // 2.2
  /** Sign capitals are about this fraction of a runner's drawn height (measured on Luke's art). */
  captionFraction: number; // 1 / 23
}

export const DEFAULT_SETTINGS: BookSettings = {
  pageW: 8.5,
  pageH: 11,
  margin: 0.25,
  bleed: 0.25,
  firstPage: 6,
  perBuildingPage: 5,
  perPlainPage: 6,
  runnerScale: null,
  gap: 0.125,
  runnerOverlapX: 0,
  runnerOverlapY: 0,
  buildingOverlap: 0,
  buildingMaxH: 0.5,
  buildingMinH: 0.28,
  buildingMaxW: 0.8,
  spreadMaxH: 0.55,
  spreadMinH: 0.22,
  buildingSide: 'outer',
  minLetteringMm: 2.2,
  captionFraction: 1 / 23,
};

/** Overlap steps offered for crowds (fraction of a runner's width or height). */
export const OVERLAP_LEVELS: { value: number; label: string }[] = [
  { value: 0, label: 'Not touching' },
  { value: 0.2, label: 'Slightly' },
  { value: 0.5, label: 'A lot' },
  { value: 1, label: 'Completely' },
];

/** True when the settings let runners overlap each other. */
export const crowdMode = (s: Pick<BookSettings, 'runnerOverlapX' | 'runnerOverlapY'>): boolean =>
  (s.runnerOverlapX ?? 0) > 0 || (s.runnerOverlapY ?? 0) > 0;

/** One building as the paginator sees it. */
export interface BuildingSlot {
  id: string;
  spread: boolean;
}

/** A page before layout: which building (if any) and which runners. */
export interface PageSlot {
  /** Document page number (1-based; page 1 is a right page). */
  number: number;
  side: 'left' | 'right';
  kind: 'building' | 'plain' | 'spread-left' | 'spread-right';
  /** Building id for 'building' and both spread halves. */
  building?: string;
  /** Why a plain page exists (for the UI). */
  plainReason?: 'extra-runners' | 'spread-alignment';
  runners: string[];
}

export interface Placement {
  id: string;
  kind: 'runner' | 'building';
  /** Frame of the trimmed drawing on its page, inches. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Spread building: placed on the left page, extends onto the right page. */
  spread?: boolean;
}

export interface PlannedPage extends PageSlot {
  placements: Placement[];
  /** Runner scale actually used on this page (inches per source px). */
  scale: number;
  /** Set when this page could not fit its runners at the book-wide size. */
  shrunk?: boolean;
  /** Set when lettering on this page falls under the legibility floor. */
  tooSmall?: boolean;
  /** Set when the runners simply cannot be placed without touching. */
  failed?: boolean;
  /** Layout came from Luke's manual edits rather than the engine. */
  manual?: boolean;
  seed: number;
}

export interface PageEdit {
  /** Re-roll counter; changes the engine's arrangement for this page. */
  seed?: number;
  /**
   * A frozen page (Luke dragged something, or locked it): its exact placements
   * are kept verbatim while the page still holds the same building and runners.
   */
  frozen?: { building?: string; runners: string[]; placements: Placement[]; scale: number };
}

export interface BuildingEdit {
  spread?: boolean;
  side?: 'left' | 'right';
}
