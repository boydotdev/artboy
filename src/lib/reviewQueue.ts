import type { Status } from '../types';

/**
 * Find the next scan that still needs a human, wrapping around the batch.
 * The current scan is considered last so repeated clicks move through the
 * queue instead of getting stuck on the item already on screen.
 */
export function nextPendingIndex(statuses: Status[], currentIndex: number): number {
  if (!statuses.length) return -1;

  const start = currentIndex >= 0 && currentIndex < statuses.length ? currentIndex : -1;
  for (let offset = 1; offset <= statuses.length; offset += 1) {
    const index = (start + offset) % statuses.length;
    if (statuses[index] === 'pending') return index;
  }

  return -1;
}
