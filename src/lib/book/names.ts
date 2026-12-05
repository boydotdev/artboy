// File-name rules for Book mode.
//
// Runners: Luke's file names start with the runner's first name, so plain
// A–Z by file name is "A–Z by first name". Buildings: their file names carry
// their order along the course (e.g. "012 4th Ave and 59th St.png"), so a
// natural sort (2 before 10) puts them in course order.

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

export const naturalCompare = (a: string, b: string): number => collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);

export const IMAGE_RE = /\.(png|jpe?g|webp|tiff?|psd)$/i;
export const PLACEABLE_RE = /\.(png|webp)$/i;

/** Display name: file name without extension, underscores/dashes as spaces. */
export function displayName(file: string): string {
  return file.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim();
}

/** Luke can mark a two-page building by putting "spread" in its file name. */
export function isSpreadName(file: string): boolean {
  return /(^|[^a-z])spread([^a-z]|$)/i.test(file.replace(/\.[^.]+$/, ''));
}

/** Wider than this (trimmed width / height) and a building is suggested as a spread. */
export const WIDE_ASPECT = 2.4;

export function looksLikeSpread(trimW: number, trimH: number): boolean {
  return trimH > 0 && trimW / trimH >= WIDE_ASPECT;
}

/** Sort file names and report exact duplicates (same name, different folders). */
export function sortFiles(names: string[]): { sorted: string[]; duplicates: string[] } {
  const seen = new Set<string>();
  const duplicates: string[] = [];
  const unique: string[] = [];
  for (const n of names) {
    const key = n.toLowerCase();
    if (seen.has(key)) duplicates.push(n);
    else {
      seen.add(key);
      unique.push(n);
    }
  }
  return { sorted: unique.sort(naturalCompare), duplicates };
}
