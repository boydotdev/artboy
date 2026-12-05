export type ReleaseHighlight = {
  title: string;
  detail: string;
};

export type ReleaseNote = {
  id: string;
  date: string;
  title: string;
  summary: string;
  highlights: ReleaseHighlight[];
};

// Keep newest first. A new first item is the only change needed to show the
// What's New card once on every browser that has not seen that release yet.
export const RELEASE_NOTES: ReleaseNote[] = [
  {
    id: '2026-10-22-book-crowds',
    date: 'October 22, 2026',
    title: 'Make crowds',
    summary: 'Book layout can now let runners overlap, from not touching up to completely piled together.',
    highlights: [
      {
        title: 'Overlap side by side and top to bottom',
        detail: 'In Book layout settings, choose how much runners overlap side by side and top to bottom: Not touching, Slightly, A lot, or Completely. Set either one, or both.',
      },
      {
        title: 'Crowds stand the right way round',
        detail: 'Overlapping runners gather into a crowd in the middle of the page, and runners lower on the page stand in front, in Artboy and in the InDesign script. They keep their size when you change the overlap.',
      },
    ],
  },
  {
    id: '2026-10-12-book-runner-count',
    date: 'October 12, 2026',
    title: 'Pack a cover with runners',
    summary: 'Book layout now lets you choose any runner count per page for sticker-bomb covers.',
    highlights: [
      {
        title: 'As many runners as you want',
        detail: 'In Book layout settings, enter any positive whole number of runners per page, with or without a building. The old limit of 12 is gone.',
      },
    ],
  },
  {
    id: '2026-10-07-book-layout',
    date: 'October 7, 2026',
    title: 'Lay out the marathon book',
    summary: 'Book layout puts every runner and building on its page, then builds the whole book in InDesign for you.',
    highlights: [
      {
        title: 'Two folders in, a whole book out',
        detail: 'Open Book layout in the sidebar and choose your runners folder and your buildings folder. Runners go A–Z, buildings follow the course, and bridges marked "spread" span two facing pages.',
      },
      {
        title: 'A parade, not a grid',
        detail: 'Runners interlock around each other and the building without touching, as big as the page allows, and the name lettering stays legible. Drag any runner, shuffle a page, or lock one you like.',
      },
      {
        title: 'Straight into InDesign',
        detail: 'Download the InDesign script and run it from the Scripts panel. It builds the document with linked images, with runners and buildings on their own layers. Use Send feedback any time to tell us what to change.',
      },
    ],
  },
  {
    id: '2026-10-05-remove-text-boxes',
    date: 'October 5, 2026',
    title: 'Remove the text boxes in bulk',
    summary: 'A new tool takes finished runner PNGs and removes the name box from each one automatically.',
    highlights: [
      {
        title: 'Drop a whole folder',
        detail: 'Open Remove text boxes in the sidebar and drop in PNGs or a folder. Hundreds at once is fine, and nothing is uploaded.',
      },
      {
        title: 'The runner stays as it was',
        detail: 'The box fill, lettering and outline are cleared to transparent. Outline shared with the runner, and hands drawn over the sign, are kept.',
      },
      {
        title: 'Check, then download',
        detail: 'Filter to images with no box found, click any image to compare it with the original, keep the original where needed, then download everything as one ZIP.',
      },
    ],
  },
  {
    id: '2026-07-17-review-queue',
    date: 'July 17, 2026',
    title: 'A straight line through every batch',
    summary: 'Artboy now keeps the remaining human review work visible and one tap away.',
    highlights: [
      {
        title: 'See what is left',
        detail: 'The filmstrip footer separates accepted scans from the ones that still need a human and shows batch progress at a glance.',
      },
      {
        title: 'Jump to the next review',
        detail: 'Review next moves through pending scans and wraps around the batch, even when Date or Session groups are folded.',
      },
      {
        title: 'The same queue on mobile',
        detail: 'The top bar shows the remaining review count and opens the next pending scan without a trip through the Files sheet.',
      },
    ],
  },
  {
    id: '2026-07-14-artist-workflow',
    date: 'July 14, 2026',
    title: 'Per-scan rotation and framing',
    summary: 'Rotation, side framing, and keyboard shortcuts were updated.',
    highlights: [
      {
        title: 'Per-scan 90° rotation',
        detail: 'Rotate scan 90° turns only the current image and saves it. Any angle left by the old shared tool stays visibly flagged until you choose to clear it.',
      },
      {
        title: 'Side framing from orange content',
        detail: 'Fit orange +60px sides ignores paper-edge scan lines while keeping the existing 30px top and bottom spacing.',
      },
      {
        title: 'Keyboard shortcut fixes',
        detail: 'Letter shortcuts now work with Shift or Caps Lock and after using sliders or buttons; background checks no longer race acceptance.',
      },
    ],
  },
  {
    id: '2026-07-13-safer-finishing',
    date: 'July 13, 2026',
    title: 'Safer exports, smoother finishing',
    summary: 'The latest tools make the last few steps of a batch quicker — and much harder to lose track of.',
    highlights: [
      {
        title: 'Export without second-guessing',
        detail: 'Interrupted ZIPs can resume, and Delete exported only removes unchanged images proven to be in your latest download.',
      },
      {
        title: 'Place layers while you work',
        detail: 'Move and resize the artwork, backgrounds, and shared layers with a live preview before you let go.',
      },
      {
        title: 'Strays stay under your control',
        detail: 'Review one candidate at a time, then choose Erase safely, Graft this, or Keep. Artboy never silently deletes them.',
      },
    ],
  },
  {
    id: '2026-07-12-faster-batches',
    date: 'July 12, 2026',
    title: 'A faster way through a batch',
    summary: 'A handful of small workflow upgrades add up when you are processing a stack of scans.',
    highlights: [
      {
        title: 'Keep imports organized',
        detail: 'Switch the filmstrip between All, Date, and Session views, then fold finished groups away.',
      },
      {
        title: 'Fit the figure in one click',
        detail: 'The Crop tool can snap around the processed artwork with a print-friendly 30px buffer.',
      },
      {
        title: 'Drop scans anywhere',
        detail: 'Drag image files straight onto Artboy to start an import without hunting for the button.',
      },
    ],
  },
];

export const LATEST_RELEASE = RELEASE_NOTES[0];
export const RELEASE_NOTES_STORAGE_KEY = 'artboy:last-seen-release';

type ReleaseStorage = Pick<Storage, 'getItem' | 'setItem'>;

export function hasUnseenRelease(seenReleaseId: string | null, latestReleaseId = LATEST_RELEASE.id): boolean {
  return seenReleaseId !== latestReleaseId;
}

export function readSeenRelease(storage: ReleaseStorage = localStorage): string | null {
  try {
    return storage.getItem(RELEASE_NOTES_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function markReleaseSeen(releaseId = LATEST_RELEASE.id, storage: ReleaseStorage = localStorage): void {
  try {
    storage.setItem(RELEASE_NOTES_STORAGE_KEY, releaseId);
  } catch {
    // Storage can be unavailable in private or locked-down browsing modes. The
    // card can still be dismissed for this visit; it may appear again later.
  }
}
