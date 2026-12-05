// The exported layout: everything the InDesign build script needs, in inches.
// Coordinates are relative to the TRIM top-left of the page the item belongs
// to (y grows downward). A spread building lives on its LEFT page and simply
// extends past x = page.width onto the facing right page.

export interface LayoutSourceInfo {
  /** Full pixel size of the source PNG. */
  w: number;
  h: number;
  /** Trimmed (visible drawing) box inside the source, in source pixels. */
  trim: { x: number; y: number; w: number; h: number };
}

export interface LayoutItem {
  /** File name only (no folder), exactly as on Luke's disk, e.g. "Ajani Lumley.png". */
  file: string;
  kind: 'runner' | 'building';
  /** Frame = the trimmed drawing's box, in inches, page-relative. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** True for a building that crosses the gutter onto the facing right page. */
  spread?: boolean;
  src: LayoutSourceInfo;
}

export interface LayoutPage {
  /** 1-based page number in the InDesign document (page 1 = front cover, a right page). */
  number: number;
  side: 'left' | 'right';
  kind: 'building' | 'plain' | 'spread-left' | 'spread-right';
  items: LayoutItem[];
}

export interface BookLayoutFile {
  version: 1;
  generator: 'artboy-book';
  createdAt: string;
  page: { width: number; height: number; margin: number; bleed: number };
  /** Document page number of the first runner page; pages before it are left blank for front matter. */
  firstPage: number;
  /** Total pages the document must have (front blanks + planned pages, rounded up to keep facing pairs). */
  totalPages: number;
  /** Folder names Luke picked in the browser, shown as hints in the script's prompts. */
  folders: { runners: string; buildings: string };
  pages: LayoutPage[];
}
