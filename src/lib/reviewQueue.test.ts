import { describe, expect, it } from 'vitest';
import { nextPendingIndex } from './reviewQueue';

describe('nextPendingIndex', () => {
  it('moves forward to the next pending scan', () => {
    expect(nextPendingIndex(['accepted', 'pending', 'accepted'], 0)).toBe(1);
  });

  it('wraps to pending work at the start of the batch', () => {
    expect(nextPendingIndex(['pending', 'accepted', 'accepted'], 2)).toBe(0);
  });

  it('returns the current scan when it is the only pending item', () => {
    expect(nextPendingIndex(['accepted', 'pending', 'accepted'], 1)).toBe(1);
  });

  it('returns -1 when the batch is complete or empty', () => {
    expect(nextPendingIndex(['accepted', 'accepted'], 0)).toBe(-1);
    expect(nextPendingIndex([], -1)).toBe(-1);
  });
});
